import {
  snapshotPlainDataStrict, VALID_BUDGET_ADMISSION_KINDS, VALID_BUDGET_RELEASE_REASONS,
  VALID_NON_BRIDGE_ADMISSION_KINDS, type BudgetAdmissionKind, type BudgetEventRecord,
  type BudgetOverrideGrant, type BudgetReleaseReason, type BridgeBudgetAdmissionCapability,
  type HostAuthContext, type NonBridgeBudgetAdmissionKind, type PortableReservationAttribution,
  type PortableTokenReceipt, type TaskBudgetPort, type TaskBudgetReadonlyView, type TrustedBudgetGrantRecord,
} from "./portable/contracts-v2.js";
import { replayTaskBudgetEvents, validateAttribution } from "./portable/verification-08.js";

import {
  isValidDeliveryReceiptUnionStruct, verifyDispatchQueuePolicy, verifyRequestedToSelectedAuth,
  verifyStepAuthorization7Checks, sameSessionRef, serializeCanonicalAcceptancePlanDigestInput, sha256Utf8Hex,
  type DispatchOperationStorePort, type VerifiedDispatchDecisionPacketV2 as Packet, type VerifiedDeliveryReceiptV2 as DeliveryReceiptV2,
  type TrustedPlanRecordV2, type PendingQueueTicketEntry, type TrustedStepGrantRecord,
  type VerifiedOperationLookupResult, type SessionRef,
} from "./portable/contracts-v2.js";

import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import type { HandoffBudgetEventRecord, HandoffPortableTokenReceipt, HandoffTaskBudgetPort } from "./portable/contracts-v2.js";
import { LIMITS, tokens } from "./scheduler/kernel.js";
import type { Ledger } from "./scheduler/ledger.js";
import { validAccountScope, validBalances } from "./scheduler/tide.js";
import type { QuotaSnapshot, QuotaSource, QuotaWindow, SchedulerEngineId, Usage } from "./scheduler/types.js";

export type TokenCategory = "execution" | "scheduler" | "verification";
export type TokenReceiptInput = {
  receiptId: string; taskId: string; category?: TokenCategory; usage?: Usage | null;
  tokens?: number; engine?: SchedulerEngineId; stepId?: string; at?: number;
  /** Native session (Claude Code session id, Codex thread id) that produced this usage; enables vendor reconciliation. */
  nativeSessionId?: string;
  usageIncomplete?: true;
};

export type TaskLedgerView = {
  taskId: string; maxTokens: number; executionTokens: number; schedulerTokens: number;
  verificationTokens: number; totalTokens: number; remainingTokens: number;
  halted: boolean; haltReason: "budget_exceeded" | null; receiptCount: number;
  /** The totals reflect only known usage when at least one attempt is missing some token counts. */
  usageIncomplete?: true;
};

export type BudgetCheckResult =
  | { allowed: true; remainingTokens: number; maxTokens: number; usedTokens: number }
  | { allowed: false; reason: "budget_exceeded"; remainingTokens: number; maxTokens: number; usedTokens: number };

/**
 * fresh: last read succeeded. stale: a later read failed or the engine went offline; the last valid value is kept.
 * unknown: nothing observed yet. unsupported: the vendor exposes no quota data to this harness (never shown as 0).
 */
export type QuotaStatus = "fresh" | "stale" | "unknown" | "unsupported";
export type ProviderQuotaState = {
  engine: SchedulerEngineId; lastValidQuota: QuotaSnapshot | null; capturedAt: number | null; stale: boolean; staleReason: string | null;
  status?: QuotaStatus; observedAt?: number | null;
};

/** Engines whose quota this harness can read from vendor-written data without extra requests:
 * Claude Code stream `rate_limit_event`, Codex rollout `rate_limits`, Kimi Code membership windows. */
export const QUOTA_REPORTING_ENGINES: readonly SchedulerEngineId[] = ["cc", "codex", "kimi"];

/** Default utilization threshold (%) above which an engine is treated as nearly out of quota for fallback routing. */
export const DEFAULT_QUOTA_PRESSURE_PERCENT = 90;

export type BudgetStopInput = { usedTokens: number; maxTokens: number; estimatedTokens?: number };
/** User-facing sentence explaining why a task stopped on its token ceiling. */
export function budgetStopMessage(input: BudgetStopInput): string {
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
  if (input.estimatedTokens !== undefined && input.usedTokens < input.maxTokens) {
    const left = Math.max(0, input.maxTokens - input.usedTokens);
    return `这件任务已用 ${fmt(input.usedTokens)} Token，下一步预计还要 ${fmt(input.estimatedTokens)}，超过剩余的 ${fmt(left)}（上限 ${fmt(input.maxTokens)}），已停下，没有派出。`;
  }
  const verb = input.usedTokens > input.maxTokens ? "超过" : "达到";
  return `这件任务已用 ${fmt(input.usedTokens)} Token，${verb}上限 ${fmt(input.maxTokens)}，已停下。`;
}

export interface TaskTokenLedger {
  configureTask(taskId: string, maxTokens: number): TaskLedgerView;
  recordReceipt(input: TokenReceiptInput): { duplicate: boolean; ledger: TaskLedgerView };
  canDispatch(taskId: string, estimatedTokens?: number): BudgetCheckResult;
  taskView(taskId: string): TaskLedgerView;
}

const sha256 = (id: string) => createHash("sha256").update(id).digest("hex");
type RestoreQueueBinding = (dispatchId: string, ticket: string, seq: number) => false | (() => void);
type Successor = Readonly<{ previousDispatchId: string; queueTicket: string; dispatchId: string }>;
type BudgetEvent = HandoffBudgetEventRecord & { successor?: Successor };
type HandoffReservation = { awaitingClaim?: boolean; dispatchId?: string; boundAdmission?: boolean; pendingPreWrite?: boolean; executorDigest?: string; operationId: string; tokens: number; generation: number; confirmed: boolean; admitted: number | null };
type TaskBucket = {
  configured?: boolean; generation: number; events: BudgetEvent[]; haltSeq: number | null;
  reservations: Map<string, HandoffReservation>;
 maxTokens: number; executionTokens: number; schedulerTokens: number; verificationTokens: number; halted: boolean; haltMessage?: string; receiptIds: Set<string>; legacyReceipts: Map<string, { tokens: number; category: unknown }>; usageIncomplete?: true };

function requireNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return Math.round(val);
}

function requirePosFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) throw new RangeError(`${name} must be a finite positive number`);
  return Math.round(val);
}

export function validateUsageTokens(usage: Usage | null | undefined): number {
  if (usage === undefined || usage === null) return 0;
  requireNonNegFinite(usage.input, "usage.input"); requireNonNegFinite(usage.cacheRead, "usage.cacheRead");
  requireNonNegFinite(usage.cacheWrite, "usage.cacheWrite"); requireNonNegFinite(usage.output, "usage.output");
  return tokens(usage);
}

function isValidWindow(win: unknown): win is QuotaWindow {
  if (!win || typeof win !== "object" || Array.isArray(win)) return false;
  const w = win as QuotaWindow;
  const pctOk = w.usedPercent === null || (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0);
  const resetOk = w.resetsAt === null || (typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt >= 0);
  return typeof w.id === "string" && typeof w.label === "string" && pctOk && resetOk && typeof w.lengthMinutes === "number" && Number.isFinite(w.lengthMinutes) && w.lengthMinutes > 0;
}

const cloneQuota = (snap: QuotaSnapshot): QuotaSnapshot => ({
  ...snap, windows: snap.windows.map(w => ({ ...w })),
  ...(snap.balances !== undefined ? { balances: validBalances(snap.balances) } : {}),
});

// Runtime authority is tied to the ledger instance, never its serialized contents.
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, idx) => sameJsonValue(v, b[idx]));
  }
  if (typeof a === "object") {
    const oa = a as Record<string, unknown>, ob = b as Record<string, unknown>;
    const ka = Object.keys(oa).filter(k => oa[k] !== undefined);
    const kb = Object.keys(ob).filter(k => ob[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(ob, k) && sameJsonValue(oa[k], ob[k]));
  }
  return false;
}

const CONTROLLER_COMMITTED_EVENTS = new WeakMap<Ledger, WeakSet<object>>();
type LedgerQuotaCoord = {
  nextQuotaReqSeq: number;
  appliedSeqByEngine: Map<SchedulerEngineId, number>;
  quotaSeqByLedgerEntry: WeakMap<object, number>;
  pendingQuotaAppends: Set<{ lenBefore: number; match: (entry: Record<string, unknown>) => boolean; seq: number }>;
};
const LEDGER_QUOTA_COORDS = new WeakMap<Ledger, LedgerQuotaCoord>();

const authorities = new WeakMap<Ledger, object>();
const initialDispatches = new WeakMap<object, Map<string, string>>();

function consumesOperation(e: HandoffBudgetEventRecord, id: string) {
  return (e.type === "budget.reserved" || e.type === "budget.queue_enqueued" ||
    e.type === "budget.receipt" || e.type === "budget.operation_cancelled") && e.operationId === id;
}

export { RoutingBudgetController } from "./routing-budget.js";

export class TaskBudgetController implements TaskTokenLedger, HandoffTaskBudgetPort {
  // Standalone callers may omit an executor, but a second controller must
  // never inherit that authority by reading the same ledger.
  private readonly localExecutor = randomUUID();
  private readonly authorizedSettlementDigests = new Set<string>();
  private readonly grants = new Set<string>();
  private readonly buckets = new Map<string, TaskBucket>();
  private replayed = 0;
  private syncing = false;

  private get tasks() {
    this.syncFromLedger();
    return this.buckets;
  }

  private readonly appliedOwnLedgerEvents = new WeakSet<object>();
  private readonly pendingOwnAppends = new Set<{ lenBefore: number; match: (entry: Record<string, unknown>) => boolean }>();
  private epoch = 0;
  stateEpoch(): number {
    this.syncFromLedger(true);
    return this.epoch;
  }
  private bumpEpoch(): void { this.epoch += 1; }

  private quotaCoord(): LedgerQuotaCoord | null {
    if (!this.ledger) return null;
    let coord = LEDGER_QUOTA_COORDS.get(this.ledger);
    if (!coord) {
      coord = { nextQuotaReqSeq: 0, appliedSeqByEngine: new Map(), quotaSeqByLedgerEntry: new WeakMap(), pendingQuotaAppends: new Set() };
      LEDGER_QUOTA_COORDS.set(this.ledger, coord);
    }
    return coord;
  }

  private resolveReplayQuotaSeq(entry: Record<string, unknown>, idx: number): number | undefined {
    const coord = this.quotaCoord();
    if (!coord) return undefined;
    const existing = coord.quotaSeqByLedgerEntry.get(entry);
    if (existing !== undefined) return existing;
    for (const pending of coord.pendingQuotaAppends) {
      if (idx >= pending.lenBefore && pending.match(entry)) {
        coord.quotaSeqByLedgerEntry.set(entry, pending.seq);
        return pending.seq;
      }
    }
    const allocated = ++coord.nextQuotaReqSeq;
    coord.quotaSeqByLedgerEntry.set(entry, allocated);
    return allocated;
  }

  private allocQuotaSeq(): number {
    const coord = this.quotaCoord();
    if (coord) return ++coord.nextQuotaReqSeq;
    return ++this.quotaReqSeq;
  }

  private latestAppliedQuotaSeq(engine: SchedulerEngineId): number {
    return Math.max(
      this.appliedQuotaSeq.get(engine) ?? 0,
      this.quotaCoord()?.appliedSeqByEngine.get(engine) ?? 0,
    );
  }

  private setAppliedQuotaSeq(engine: SchedulerEngineId, seq: number | undefined): void {
    if (seq === undefined) this.appliedQuotaSeq.delete(engine);
    else this.appliedQuotaSeq.set(engine, seq);
    const coord = this.quotaCoord();
    if (coord && seq !== undefined) {
      coord.appliedSeqByEngine.set(engine, Math.max(coord.appliedSeqByEngine.get(engine) ?? 0, seq));
    }
  }

  private rollbackAppliedQuotaSeq(
    engine: SchedulerEngineId,
    expectedSeq: number,
    prevSeq: number | undefined,
    prevCoordSeq: number | undefined,
  ): void {
    if (prevSeq === undefined) this.appliedQuotaSeq.delete(engine);
    else this.appliedQuotaSeq.set(engine, prevSeq);
    const coord = this.quotaCoord();
    if (coord && coord.appliedSeqByEngine.get(engine) === expectedSeq) {
      if (prevCoordSeq === undefined) coord.appliedSeqByEngine.delete(engine);
      else coord.appliedSeqByEngine.set(engine, prevCoordSeq);
    }
  }

  private markControllerCommitted(entry: object): void {
    if (!this.ledger) return;
    let set = CONTROLLER_COMMITTED_EVENTS.get(this.ledger);
    if (!set) {
      set = new WeakSet<object>();
      CONTROLLER_COMMITTED_EVENTS.set(this.ledger, set);
    }
    set.add(entry);
  }

  private findPersistedSince(
    lenBefore: number,
    predicate: (entry: Record<string, unknown>) => boolean,
  ): Record<string, unknown> | undefined {
    if (!this.ledger) return undefined;
    const recs = this.ledger.all() as readonly Record<string, unknown>[];
    for (let i = lenBefore; i < recs.length; i++) {
      const rec = recs[i];
      if (rec && predicate(rec)) return rec;
    }
    return undefined;
  }

  private isPendingOwnEvent(idx: number, entry: Record<string, unknown>): boolean {
    for (const pending of this.pendingOwnAppends) {
      if (idx >= pending.lenBefore && pending.match(entry)) return true;
    }
    return false;
  }

  private appendToLedger(
    type: string,
    payload: Record<string, unknown>,
    stamp: number,
    match: (entry: Record<string, unknown>) => boolean,
    onUnpersistedError?: () => void,
    attachedQuotaSeq?: number,
  ): number | undefined {
    if (!this.ledger) return undefined;
    const lenBefore = this.ledger.all().length;
    const pending = { lenBefore, match };
    this.pendingOwnAppends.add(pending);
    const coord = this.quotaCoord();
    const pendingQuota = attachedQuotaSeq !== undefined && coord ? { lenBefore, match, seq: attachedQuotaSeq } : null;
    if (pendingQuota && coord) coord.pendingQuotaAppends.add(pendingQuota);
    try {
      const appended = this.ledger.append(type, payload, stamp);
      const obj = appended as unknown as object;
      this.appliedOwnLedgerEvents.add(obj);
      this.markControllerCommitted(obj);
      if (attachedQuotaSeq !== undefined) {
        coord?.quotaSeqByLedgerEntry.set(obj, attachedQuotaSeq);
      }
      return typeof appended.seq === "number" && Number.isFinite(appended.seq) ? appended.seq : undefined;
    } catch (err) {
      const persisted = this.findPersistedSince(lenBefore, match);
      if (persisted) {
        this.appliedOwnLedgerEvents.add(persisted);
        this.markControllerCommitted(persisted);
        if (attachedQuotaSeq !== undefined) {
          coord?.quotaSeqByLedgerEntry.set(persisted, attachedQuotaSeq);
        }
      } else {
        // Ignore raw uncoordinated entries injected only inside a failed write mock before disk rollback.
        const siblingSet = CONTROLLER_COMMITTED_EVENTS.get(this.ledger);
        const recs = this.ledger.all() as readonly Record<string, unknown>[];
        for (let i = lenBefore; i < recs.length; i++) {
          const rec = recs[i];
          if (rec && !siblingSet?.has(rec)) this.appliedOwnLedgerEvents.add(rec);
        }
        onUnpersistedError?.();
      }
      throw err;
    } finally {
      this.pendingOwnAppends.delete(pending);
      if (pendingQuota && coord) coord.pendingQuotaAppends.delete(pendingQuota);
    }
  }

  private syncFromLedger(bump = true) {
    if (!this.ledger || this.syncing) return;
    const entries = this.ledger.all();
    this.syncing = true;
    try {
      while (this.replayed < entries.length) {
        const i = this.replayed++;
        const entry = entries[i] as Record<string, unknown>;
        if (this.appliedOwnLedgerEvents.has(entry) || this.isPendingOwnEvent(i, entry)) continue;
        this.replay(entry, bump, i);
        if (bump) this.bumpEpoch();
      }
    } finally { this.syncing = false; }
  }
  private readonly quotas = new Map<SchedulerEngineId, ProviderQuotaState>();
  private readonly quotaScopes = new Map<SchedulerEngineId, string | null>();
  private readonly appliedQuotaSeq = new Map<SchedulerEngineId, number>();
  private quotaReqSeq = 0;
  private readonly defaultMaxTokens: number;
  private readonly ledger: Ledger | null;
  readonly budgetAuthority: object;
  private readonly now: () => number;
  private readonly quotaReporting: ReadonlySet<SchedulerEngineId>;

  constructor(options: { defaultMaxTokens?: number; ledger?: Ledger | null; now?: () => number; quotaReportingEngines?: readonly SchedulerEngineId[] } = {}) {
    this.quotaReporting = new Set(options.quotaReportingEngines ?? QUOTA_REPORTING_ENGINES);
    this.defaultMaxTokens = options.defaultMaxTokens === undefined ? LIMITS.budget : requirePosFinite(options.defaultMaxTokens, "defaultMaxTokens");
    this.ledger = options.ledger ?? null;
    this.budgetAuthority = (this.ledger && authorities.get(this.ledger)) ?? Object.freeze({});
    if (this.ledger) authorities.set(this.ledger, this.budgetAuthority);
    this.now = options.now ?? Date.now;
    this.syncFromLedger();
  }

  // Replay once under the writer lock. A nested read must not advance the
  // revision of an in-progress check. Notifications run after unlock.
  private atomic<T>(work: () => T, deferFlush = false): T {
    if (!this.ledger) return work();
    let result!: T;
    this.ledger.withDeferredNotifications(() => {
      this.syncFromLedger();
      const syncing = this.syncing;
      this.syncing = true;
      try { result = work(); }
      finally { this.syncing = syncing; }
    }, deferFlush, deferFlush);
    return result;
  }

  private appendEvent(event: BudgetEvent, extra: Record<string, unknown> = {}) {
    // The shared ledger has its own global sequence. Preserve the task sequence across replay.
    const ledger = this.ledger;
    const events = this.buckets.get(event.taskId)?.events ?? [];
    if ((ledger && this.replayed !== ledger.all().length) || event.seq !== events.length + 1 ||
        (event.type === "budget.reserved" && !event.successor && events.some(e => consumesOperation(e, event.operationId))))
      throw new Error("budget_revision_conflict");
    if (!ledger) return this.applyEvent(event);
    ledger.withDeferredNotifications(() => {
      ledger.append(event.type, { ...event, ...extra, budgetSeq: event.seq }, event.at);
      this.replayed++;
      this.applyEvent(event);
    }, event.type === "budget.send_finalized", event.type === "budget.send_finalized");
  }

  private applyEvent(event: BudgetEvent) {
    const b = this.ensureBucket(event.taskId);
    this.bumpEpoch();
    b.events.push(event);
    switch (event.type) {
      case "budget.configured": b.configured = true; b.maxTokens = event.maxTokens; break;
      case "budget.reserved":
        b.reservations.set(event.reservationId, { operationId: event.operationId, tokens: event.reservedTokens,
          dispatchId: event.dispatchId ?? event.successor?.dispatchId, executorDigest: event.executorDigest,
          awaitingClaim: !!event.successor,
          generation: event.budgetGeneration, confirmed: false, admitted: null });
        break;
      case "budget.execution_claimed": {
        const r = b.reservations.get(event.reservationId);
        if (r && r.operationId === event.operationId && r.admitted === null &&
            (!r.executorDigest || r.awaitingClaim) && r.executorDigest === event.previousExecutorDigest) {
          r.executorDigest = event.executorDigest;
          r.awaitingClaim = false;
        }
        break;
      }
      case "budget.send_admitted": {
        const r = b.reservations.get(event.reservationId);
        if (r && !r.awaitingClaim && r.admitted === null && r.operationId === event.operationId && r.generation === event.budgetGeneration &&
            (!r.dispatchId || r.dispatchId === event.dispatchId) &&
            (!r.executorDigest || (!r.dispatchId && !event.executorDigest) || r.executorDigest === event.executorDigest)) {
          r.boundAdmission = !!event.executorDigest;
          r.executorDigest ??= event.executorDigest;
          r.admitted = event.dispatchAdmittedSeq;
          r.confirmed = !event.pendingBridgeConfirmation;
        }
        break;
      }
      case "budget.send_confirmed": {
        const r = b.reservations.get(event.reservationId);
        if (!b.halted && r?.generation === b.generation && !r.confirmed && r.operationId === event.operationId &&
            (!r.executorDigest || r.executorDigest === event.executorDigest) && r.admitted === event.dispatchAdmittedSeq && event.seq > event.dispatchAdmittedSeq) {
          r.confirmed = true;
          r.pendingPreWrite = event.pendingPreWrite;
          r.executorDigest ??= event.executorDigest;
        }
        break;
      }
      case "budget.send_finalized": {
        const r = b.reservations.get(event.reservationId);
        if (r?.confirmed && r.operationId === event.operationId && r.admitted === event.dispatchAdmittedSeq &&
            ((!r.boundAdmission && !event.executorDigest) || r.executorDigest === event.executorDigest))
          r.pendingPreWrite = false;
        break;
      }
      case "budget.released": {
        const r = b.reservations.get(event.reservationId);
        if (r?.operationId !== event.operationId ||
            ((r.boundAdmission || r.dispatchId || event.executorDigest) && event.executorDigest !== r.executorDigest)) break;
        b.reservations.delete(event.reservationId);
        // JSONL cannot roll back two appends. Project the issuance from the
        // single durable release, identically on live apply and replay.
        if (event.reissue && r.awaitingClaim && r.admitted === null && event.reason === "refused") {
          const prior = b.events.slice(0, -1).reverse().find(e => "operationId" in e && e.operationId === event.operationId);
          if (prior?.type === "budget.reserved" && prior.reservationId === event.reservationId &&
              prior.successor?.previousDispatchId === event.reissue.previousDispatchId &&
              sha256(prior.successor.queueTicket) === event.reissue.queueTicketDigest)
            b.events.push({ type: "budget.queue_enqueued", taskId: event.taskId, operationId: event.operationId,
              previousDispatchId: event.reissue.previousDispatchId, queueTicketDigest: event.reissue.queueTicketDigest,
              seq: event.seq + 1, at: event.at });
        }
        break;
      }
      case "budget.receipt":
        if (b.receiptIds.has(event.receiptId)) {
          // A controlled binding for a legacy charge consumes only the hold.
          const charge = b.legacyReceipts.get(event.receiptId);
          if (event.reservationId && charge && charge.tokens === event.tokens && charge.category === event.category &&
              b.reservations.get(event.reservationId)?.operationId === event.operationId) {
            if (event.usageIncomplete) b.usageIncomplete = true;
            b.legacyReceipts.delete(event.receiptId);
            b.reservations.delete(event.reservationId);
          }
          break;
        }
        b.receiptIds.add(event.receiptId);
        if (event.usageIncomplete || event.tokens === null) b.usageIncomplete = true;
        this.addCategoryTokens(b, event.category, event.tokens ?? 0);
        if (event.reservationId) b.reservations.delete(event.reservationId);
        break;
      case "budget.halted": b.halted = true; b.haltSeq = event.haltSeq; break;
      case "budget.resumed_approved":
        this.grants.add(event.overrideGrantId);
        b.generation = event.budgetGeneration;
        b.maxTokens = event.newMaxTokens;
        b.halted = false; b.haltSeq = null; b.haltMessage = undefined;
        for (const [id, r] of b.reservations) if (!r.confirmed || r.pendingPreWrite) b.reservations.delete(id);
        break;
    }
  }

  configureTask(taskId: string, maxTokens: number): TaskLedgerView & TaskBudgetReadonlyView {
    const at = this.now();
    return this.atomic(() => {
      if (!taskId?.trim()) throw new RangeError("taskId must be non-empty");
      const ceiling = requirePosFinite(maxTokens, "maxTokens");
      const existing = this.tasks.get(taskId);
      const initialized = existing && (existing.configured || existing.halted || existing.events.length || existing.receiptIds.size);
      if (!ceiling || (initialized && existing.maxTokens !== ceiling)) throw new RangeError("invalid or conflicting maxTokens");
      if (!initialized) this.appendEvent({ type: "budget.configured", taskId, seq: 1, at, maxTokens: ceiling, budgetGeneration: 1 });
      return { ...this.taskView(taskId), ...this.readonlyView(taskId) };
    });
  }

  readonlyView(taskId: string): TaskBudgetReadonlyView {
    const b = this.ensureBucket(taskId);
    const usedTokens = this.sumBucket(b);
    const reservedTokens = Array.from(b.reservations.values()).reduce((n, r) => n + r.tokens, 0);
    return { taskId, maxTokens: b.maxTokens, usedTokens, reservedTokens, hasUnresolvedRiskHold: reservedTokens > 0, budgetGeneration: b.generation,
      halted: b.halted || usedTokens >= b.maxTokens, remainingTokens: Math.max(0, b.maxTokens - usedTokens - reservedTokens) };
  }

  listEvents(taskId: string) { return structuredClone(this.tasks.get(taskId)?.events ?? []); }

  private halt(taskId: string, at: number, estimatedTokens?: number, operationId?: string) {
    const b = this.ensureBucket(taskId);
    if (b.halted) return;
    const seq = b.events.length + 1, usedTokens = this.sumBucket(b), maxTokens = b.maxTokens;
    const message = budgetStopMessage({ usedTokens, maxTokens, estimatedTokens });
    this.appendEvent({ type: "budget.halted", ...(operationId ? { operationId } : {}), seq, haltSeq: seq, at, taskId, budgetGeneration: b.generation,
      reason: "budget_exceeded", usedTokens, maxTokens },
      { trigger: estimatedTokens === undefined ? "receipt" : "admission", message, estimatedTokens });
    if (b.halted && b.haltSeq === seq) b.haltMessage = message;
  }

  reserveBudget(taskId: string, operationId: string, estimatedTokens: number,
    owner?: Parameters<HandoffTaskBudgetPort["reserveBudget"]>[3]): ReturnType<HandoffTaskBudgetPort["reserveBudget"]> {
    return this.reserveInitial(taskId, operationId, estimatedTokens, owner);
  }

  beginInitialDispatch(taskId: string, operationId: string, dispatchId: string, executorId: string) {
    if (!dispatchId?.trim() || !executorId?.trim()) return null;
    const owners = initialDispatches.get(this.budgetAuthority) ?? new Map<string, string>();
    initialDispatches.set(this.budgetAuthority, owners);
    const key = JSON.stringify([taskId, operationId]);
    const digest = sha256(JSON.stringify([dispatchId, executorId]));
    if (owners.has(key)) return null;
    owners.set(key, digest);
    return () => { if (owners.get(key) === digest) owners.delete(key); };
  }

  reserveControlledBudget(request: Parameters<HandoffTaskBudgetPort["reserveControlledBudget"]>[0]) {
    const { taskId, operationId, estimatedTokens, dispatchId, executorId } = request;
    if (!dispatchId?.trim() || !executorId?.trim()) throw new Error("missing_reservation_owner");
    return this.reserveInitial(taskId, operationId, estimatedTokens, { dispatchId, executorId });
  }

  private reserveInitial(taskId: string, operationId: string, estimatedTokens: number,
    owner?: Parameters<HandoffTaskBudgetPort["reserveBudget"]>[3]): ReturnType<HandoffTaskBudgetPort["reserveBudget"]> {
    if (owner && (!owner.dispatchId.trim() || !owner.executorId.trim())) throw new Error("invalid_reservation_owner");
    const binding = owner && { dispatchId: owner.dispatchId, executorDigest: sha256(owner.executorId) };
    const at = this.now();
    return this.atomic(() => {
      // A queue transition must use its ticket even after the initial hold
      // has been released. Settlement also consumes the operation permanently.
      const pending = initialDispatches.get(this.budgetAuthority)?.get(JSON.stringify([taskId, operationId]));
      if ((pending && (!owner || pending !== sha256(JSON.stringify([owner.dispatchId, owner.executorId])))) ||
          this.ensureBucket(taskId).events.some(e => consumesOperation(e, operationId))) {
        const { usedTokens, reservedTokens, maxTokens } = this.readonlyView(taskId);
        return { allowed: false, reason: "operation_already_reserved", usedTokens, reservedTokens, maxTokens };
      }
      return this.reserveLocked(taskId, operationId, estimatedTokens, at, undefined, binding);
    });
  }

  acceptDelivered(request: Parameters<HandoffTaskBudgetPort["acceptDelivered"]>[0], stillPending?: () => boolean) {
    return this.resolveDelivery(request, "budget.handoff_accepted", stillPending);
  }

  rejectDelivered(request: Parameters<HandoffTaskBudgetPort["acceptDelivered"]>[0]) {
    return this.resolveDelivery(request, "budget.handoff_rejected");
  }

  cancelDelivered(request: Parameters<HandoffTaskBudgetPort["cancelDelivered"]>[0]) {
    return this.resolveDelivery(request, "budget.operation_cancelled");
  }

  // Only the first terminal transition wins. A finalized write still incurs
  // usage, independently of whether its handoff was accepted, rejected or cancelled.
  private resolveDelivery(request: Parameters<HandoffTaskBudgetPort["cancelDelivered"]>[0],
    type: "budget.handoff_accepted" | "budget.handoff_rejected" | "budget.operation_cancelled", stillPending?: () => boolean) {
    const { taskId, operationId, dispatchId, reservationId, executorId } = request;
    const at = this.now();
    // The injected clock may itself resolve or invalidate this handoff.
    if (stillPending && !stillPending()) return false;
    return this.atomic(() => {
      const { events } = this.ensureBucket(taskId);
      if (!executorId) return false;
      const digest = sha256(executorId);
      const admission = events.find(e => e.type === "budget.send_admitted" && e.operationId === operationId &&
        e.dispatchId === dispatchId && e.reservationId === reservationId && e.executorDigest === digest);
      if (!admission || !events.some(e => e.type === "budget.send_finalized" && e.operationId === operationId &&
          e.reservationId === reservationId && e.dispatchAdmittedSeq === admission.seq && e.executorDigest === digest) ||
          events.some(e => e.type === "budget.released" && e.reservationId === reservationId)) return false;
      if (events.some(e => (e.type === "budget.operation_cancelled" || e.type === "budget.handoff_accepted" || e.type === "budget.handoff_rejected") &&
          e.operationId === operationId)) return false;
      this.appendEvent({ type, taskId, operationId, dispatchId, seq: events.length + 1, at });
      return true;
    }, true);
  }

  cancelBeforeReserve(taskId: string, operationId: string, dispatchId: string, executorId: string) {
    const at = this.now();
    this.atomic(() => {
      const b = this.ensureBucket(taskId);
      // Never cancel a competing reservation or a ticket that already has an owner.
      const owner = initialDispatches.get(this.budgetAuthority)?.get(JSON.stringify([taskId, operationId]));
      if (!executorId || owner !== sha256(JSON.stringify([dispatchId, executorId])) ||
          b.events.some(e => consumesOperation(e, operationId))) return;
      this.ensureConfigured(taskId, at);
      this.appendEvent({ type: "budget.operation_cancelled", taskId, operationId, dispatchId,
        seq: b.events.length + 1, at });
    }, true);
  }

  recordQueueEnqueue(taskId: string, operationId: string, previousDispatchId: string, queueTicket: string, executorId?: string) {
    const at = this.now();
    if (!operationId?.trim() || !previousDispatchId?.trim() || !queueTicket?.trim()) return false;
    const queueTicketDigest = sha256(queueTicket);
    return this.atomic(() => {
      const b = this.ensureBucket(taskId);
      const last = [...b.events].reverse().find(e => "operationId" in e && e.operationId === operationId);
      if (!last) {
        const pending = initialDispatches.get(this.budgetAuthority)?.get(JSON.stringify([taskId, operationId]));
        if (pending && (!executorId || pending !== sha256(JSON.stringify([previousDispatchId, executorId])))) return false;
      }
      if (last?.type === "budget.queue_enqueued")
        return last.previousDispatchId === previousDispatchId && last.queueTicketDigest === queueTicketDigest;
      // Only the original executor can turn a refused write into a queue transition.
      // Cancellation, expiry and settlement are terminal even for that executor.
      if (last && (last.type !== "budget.released" || last.reason !== "refused" ||
          !executorId || last.executorDigest !== sha256(executorId) || b.reservations.has(last.reservationId) ||
          !b.events.some(e => e.type === "budget.reserved" && e.reservationId === last.reservationId &&
            e.dispatchId === previousDispatchId && e.operationId === operationId))) return false;
      this.ensureConfigured(taskId, at);
      this.appendEvent({ type: "budget.queue_enqueued", taskId, operationId, previousDispatchId,
        queueTicketDigest, seq: b.events.length + 1, at });
      return true;
    }, true); // Publish only after the store has saved the plaintext ticket.
  }

  revokeQueueTicket(taskId: string, operationId: string, previousDispatchId: string, queueTicket: string, reason?: "cancelled" | "stale_revision") {
    const at = this.now();
    const queueTicketDigest = sha256(queueTicket);
    return this.atomic(() => {
      const b = this.ensureBucket(taskId);
      const last = [...b.events].reverse().find(e => "operationId" in e && e.operationId === operationId);
      if (last?.type !== "budget.queue_enqueued" || last.previousDispatchId !== previousDispatchId ||
          last.queueTicketDigest !== queueTicketDigest) return false;
      this.appendEvent({ type: "budget.queue_revoked", taskId, operationId, previousDispatchId,
        ...(reason ? { reason } : {}), queueTicketDigest, seq: b.events.length + 1, at });
      return true;
    }, true);
  }

  reserveSuccessor(taskId: string, operationId: string, estimatedTokens: number, successor: Successor & { executorId: string },
    transferOwnership?: (rollback: (restore: RestoreQueueBinding) => boolean) => boolean, contentCurrent?: () => boolean) {
    const { previousDispatchId, queueTicket, dispatchId, executorId } = successor;
    const binding = { previousDispatchId, queueTicket, dispatchId };
    const at = this.now();
    return this.atomic(() => {
      if (contentCurrent && !contentCurrent())
        return { allowed: false as const, reason: "handoff_content_mismatch" as const };
      const events = this.ensureBucket(taskId).events;
      const issuance = [...events].reverse().find(e => e.type === "budget.queue_enqueued" &&
        e.operationId === operationId && e.previousDispatchId === previousDispatchId && queueTicket &&
        e.queueTicketDigest === sha256(queueTicket));
      if (events.some(e => e.seq > (issuance?.seq ?? 0) && e.type === "budget.reserved" && e.operationId === operationId &&
          e.successor?.previousDispatchId === binding.previousDispatchId && e.successor.queueTicket === binding.queueTicket))
        return { allowed: false as const, reason: "queue_ticket_already_consumed" as const };
      // The successor reservation itself consumes the issuance under this lock.
      const issued = [...events].reverse().find(e => "operationId" in e && e.operationId === operationId);
      if (issued?.type === "budget.queue_revoked")
        return { allowed: false as const, reason: "operation_cancelled" as const };
      if (!executorId?.trim() || !dispatchId?.trim() || !queueTicket?.trim() || dispatchId === previousDispatchId ||
          issued?.type !== "budget.queue_enqueued" || issued.previousDispatchId !== previousDispatchId ||
          issued.queueTicketDigest !== sha256(queueTicket) ||
          [...this.ensureBucket(taskId).reservations.values()].some(r => r.operationId === operationId))
        return { allowed: false as const, reason: "invalid_queue_proof" as const };
      const hold = this.reserveLocked(taskId, operationId, estimatedTokens, at, binding,
        { dispatchId, executorDigest: sha256(executorId) });
      // Publish the successor binding before reservation subscribers can cancel or checkpoint.
      if (!hold.allowed) return hold;
      const rollback = (restore: RestoreQueueBinding) =>
        this.#restoreQueuedSuccessor(taskId, operationId, hold.reservationId, executorId, restore);
      if (transferOwnership && !transferOwnership(rollback)) {
        this.releaseOwned(taskId, operationId, hold.reservationId, "cancelled", executorId, at);
        return { allowed: false as const, reason: "target_unavailable" as const };
      }
      return hold;
    });
  }

  // Only an untouched successor may roll back its own ticket consumption.
  #restoreQueuedSuccessor(taskId: string, operationId: string, reservationId: string, executorId: string,
    restoreBinding: RestoreQueueBinding) {
    const at = this.now();
    return this.atomic(() => {
      const b = this.ensureBucket(taskId), r = b.reservations.get(reservationId);
      const last = [...b.events].reverse().find(e => "operationId" in e && e.operationId === operationId);
      if (last?.type !== "budget.reserved" || !last.successor || last.reservationId !== reservationId ||
          !r?.awaitingClaim || r.operationId !== operationId || r.generation !== b.generation || b.halted ||
          r.admitted !== null || r.executorDigest !== sha256(executorId)) return false;
      const { previousDispatchId, queueTicket } = last.successor;
      const seq = b.events.length + 2;
      const commit = restoreBinding(previousDispatchId, queueTicket, seq);
      if (!commit || seq !== b.events.length + 2 ||
          (this.ledger && this.replayed !== this.ledger.all().length)) return false;
      this.appendEvent({ type: "budget.released", taskId, operationId, reservationId, reason: "refused",
        executorDigest: r.executorDigest, reissue: { previousDispatchId, queueTicketDigest: sha256(queueTicket) },
        seq: seq - 1, at });
      commit();
      return true;
    }, true);
  }

  private ensureConfigured(taskId: string, at: number) {
    if (!taskId?.trim()) throw new RangeError("taskId must be non-empty");
    if (!this.tasks.get(taskId)?.configured && !this.tasks.get(taskId)?.events.length) this.appendEvent({
      type: "budget.configured", taskId, seq: 1, at, maxTokens: this.defaultMaxTokens, budgetGeneration: 1 });
  }

  private reserveLocked(taskId: string, operationId: string, estimatedTokens: number, at: number, successor?: Successor,
    binding?: { dispatchId: string; executorDigest: string }):
    ReturnType<HandoffTaskBudgetPort["reserveBudget"]> {
    const tokens = requireNonNegFinite(estimatedTokens, "estimatedTokens");
    this.ensureConfigured(taskId, at);
    const v = this.readonlyView(taskId);
    if (v.halted || tokens > v.remainingTokens) {
      this.halt(taskId, at, tokens);
      return { allowed: false, reason: v.halted ? "task_halted" : "budget_exceeded",
        usedTokens: v.usedTokens, reservedTokens: v.reservedTokens, maxTokens: v.maxTokens };
    }
    const reservationId = randomUUID(), seq = this.ensureBucket(taskId).events.length + 1;
    this.appendEvent({ type: "budget.reserved", taskId, operationId, reservationId, seq, reservedSeq: seq,
      at, budgetGeneration: v.budgetGeneration, reservedTokens: tokens, ...binding, ...(successor ? { successor } : {}) });
    if (binding) this.authorizedSettlementDigests.add(binding.executorDigest);
    return { allowed: true, reservationId, reservedSeq: seq, budgetGeneration: v.budgetGeneration, remainingAfterReserve: v.remainingTokens - tokens };
  }

  verifyReservationActive(taskId: string, operationId: string, reservationId: string) {
    const b = this.tasks.get(taskId), r = b?.reservations.get(reservationId);
    return !!b && !b.halted && r?.operationId === operationId && r.generation === b.generation;
  }

  claimReadyReservation(taskId: string, operationId: string, reservationId: string, executorId: string, successorOwner?: string) {
    const at = this.now();
    return this.atomic(() => {
      const b = this.ensureBucket(taskId), r = b.reservations.get(reservationId);
      if (!executorId?.trim() || !r || r.operationId !== operationId || r.admitted !== null ||
          (r.awaitingClaim ? !successorOwner || r.executorDigest !== sha256(successorOwner) ||
            successorOwner === executorId : !!r.executorDigest) ||
          r.generation !== b.generation || b.halted) return false;
      try {
        this.appendEvent({ type: "budget.execution_claimed", taskId, operationId, reservationId,
          previousExecutorDigest: r.executorDigest, executorDigest: sha256(executorId),
          seq: b.events.length + 1, at });
        this.authorizedSettlementDigests.add(sha256(executorId));
      } catch (error) {
        if (error instanceof Error && error.message === "budget_revision_conflict") return false;
        throw error;
      }
      return true;
    });
  }

  releaseReservation(taskId: string, operationId: string, reservationId: string, reason: "cancelled" | "refused" | "queue_expired", executorId?: string) {
    return this.releaseOwned(taskId, operationId, reservationId, reason, executorId ?? this.localExecutor);
  }

  releaseControlledReservation(request: Parameters<HandoffTaskBudgetPort["releaseControlledReservation"]>[0]) {
    const { taskId, operationId, reservationId, reason, executorId } = request;
    if (!executorId?.trim()) throw new Error("missing_reservation_owner");
    return this.releaseOwned(taskId, operationId, reservationId, reason, executorId);
  }

  private releaseOwned(taskId: string, operationId: string, reservationId: string,
    reason: "cancelled" | "refused" | "queue_expired", owner: string, at = this.now()) {
    return this.atomic(() => {
      const b = this.tasks.get(taskId);
      const r = b?.reservations.get(reservationId);
      if (!b || !r || r.operationId !== operationId) return;
      if (r.executorDigest && sha256(owner) !== r.executorDigest) return;
      if (r.confirmed && (!r.executorDigest || (!r.pendingPreWrite && reason !== "refused"))) return;
      this.appendEvent({ type: "budget.released", taskId, operationId, reservationId, reason, executorDigest: r.executorDigest, seq: b.events.length + 1, at });
    });
  }

  admitBridgeSend(taskId: string, operationId: string, dispatchId: string, reservationId: string, expected: number, executorId?: string): ReturnType<HandoffTaskBudgetPort["admitBridgeSend"]> {
    const at = this.now();
    const owner = executorId ?? this.localExecutor;
    return this.atomic(() => {
      const b = this.ensureBucket(taskId), r = b.reservations.get(reservationId);
      const view = this.readonlyView(taskId);
      if (view.halted) return { admitted: false, reason: "task_halted" };
      if (view.usedTokens + view.reservedTokens > view.maxTokens) {
        this.halt(taskId, at, view.reservedTokens);
        return { admitted: false, reason: "budget_exceeded" };
      }
      if (expected !== b.generation) return { admitted: false, reason: "generation_mismatch" };
      if (!owner.trim() || !r || r.awaitingClaim || r.admitted !== null || (r.dispatchId && r.dispatchId !== dispatchId) ||
          (r.executorDigest && r.executorDigest !== sha256(owner)) ||
          !this.verifyReservationActive(taskId, operationId, reservationId))
        return { admitted: false, reason: "reservation_missing_or_released" };
      const seq = b.events.length + 1;
      this.appendEvent({ type: "budget.send_admitted", seq, dispatchAdmittedSeq: seq, at, taskId,
        operationId, dispatchId, reservationId, executorDigest: sha256(owner), budgetGeneration: expected, pendingBridgeConfirmation: true });
      this.authorizedSettlementDigests.add(sha256(owner));
      return { admitted: true, dispatchAdmittedSeq: seq, budgetGeneration: expected };
    });
  }

  confirmBridgeSend(taskId: string, operationId: string, reservationId: string, seq: number, executorId?: string, _pendingPreWrite?: boolean) {
    const at = this.now();
    // A nested confirmation would return before its observers could veto the write.
    if (this.ledger?.notificationsPending) return false;
    const owner = executorId ?? this.localExecutor;
    const confirmed = this.atomic(() => {
      const b = this.ensureBucket(taskId), r = b.reservations.get(reservationId);
      if (!r || r.operationId !== operationId || r.admitted !== seq || r.confirmed ||
          r.executorDigest !== sha256(owner) ||
          b.halted || b.generation !== r.generation || this.sumBucket(b) >= b.maxTokens ||
          this.sumBucket(b) + this.readonlyView(taskId).reservedTokens > b.maxTokens ||
          !this.verifyReservationActive(taskId, operationId, reservationId)) return false;
      this.appendEvent({ type: "budget.send_confirmed", taskId, operationId, reservationId,
        pendingPreWrite: true, executorDigest: sha256(owner),
        dispatchAdmittedSeq: seq, seq: b.events.length + 1, at });
      return true;
    });
    if (!confirmed) return false;
    const view = this.readonlyView(taskId);
    if (view.usedTokens + view.reservedTokens > view.maxTokens) this.halt(taskId, at, view.reservedTokens);
    if (this.readonlyView(taskId).halted || !this.verifyReservationActive(taskId, operationId, reservationId)) {
      this.releaseOwned(taskId, operationId, reservationId, "refused", owner, at);
      return false;
    }
    return true;
  }

  finalizeBridgeSend(taskId: string, operationId: string, reservationId: string, seq: number, executorId: string = this.localExecutor) {
    if (this.ledger?.notificationsPending) return false;
    return this.atomic(() => {
      const b = this.ensureBucket(taskId), r = b.reservations.get(reservationId);
      if (!r?.pendingPreWrite || !r.confirmed || r.operationId !== operationId ||
          r.admitted !== seq || r.executorDigest !== sha256(executorId) ||
          r.generation !== b.generation || b.halted || this.sumBucket(b) >= b.maxTokens ||
          this.sumBucket(b) + this.readonlyView(taskId).reservedTokens > b.maxTokens) return false;
      // Do not invoke an injected clock or synchronous observers after the final live check.
      this.appendEvent({ type: "budget.send_finalized", taskId, operationId, reservationId, executorDigest: r.executorDigest,
        dispatchAdmittedSeq: seq, seq: b.events.length + 1, at: b.events[b.events.length - 1].at });
      this.authorizedSettlementDigests.add(r.executorDigest);
      return true;
    }, true);
  }

  haltExceeded(taskId: string, operationId?: string) {
    const at = this.now();
    return this.atomic(() => {
      const b = this.ensureBucket(taskId);
      if (operationId && b.events.some(e => (e.type === "budget.halted" || e.type === "budget.refused") &&
          e.operationId === operationId)) return;
      if (b.halted && operationId) {
        this.appendEvent({ type: "budget.refused", taskId, operationId, seq: b.events.length + 1,
          at, budgetGeneration: b.generation });
      } else this.halt(taskId, at, undefined, operationId);
    });
  }

  // Persist and project both events before exposing the receipt to observers.
  private commitReceipt(taskId: string, at: number, apply: () => void) {
    const bucket = this.ensureBucket(taskId);
    const wasHalted = bucket.halted;
    const commit = () => {
      apply();
      const view = this.readonlyView(taskId);
      if (view.usedTokens + view.reservedTokens >= view.maxTokens) this.halt(taskId, at);
    };
    if (this.ledger) this.ledger.withDeferredNotifications(commit, true);
    else commit();
    return !wasHalted && bucket.halted;
  }

  recoverSettlementOwner(taskId: string, operationId: string, reservationId: string, executorId: string) {
    return this.atomic(() => {
      const r = this.ensureBucket(taskId).reservations.get(reservationId);
      if (!r?.confirmed || r.pendingPreWrite || r.operationId !== operationId ||
          r.executorDigest !== sha256(executorId)) return false;
      this.authorizedSettlementDigests.add(r.executorDigest);
      return true;
    });
  }

  settleBudget(receipt: HandoffPortableTokenReceipt, settlementOwner?: string): ReturnType<HandoffTaskBudgetPort["settleBudget"]> {
    return this.atomic(() => {
      const { taskId, receiptId, operationId, reservationId } = receipt;
      const b = this.ensureBucket(taskId);
      const legacy = b.legacyReceipts.get(receiptId);
      if (b.receiptIds.has(receiptId) && !legacy) {
        const prior = b.events.find(e => e.type === "budget.receipt" && e.receiptId === receiptId);
        if (prior?.type !== "budget.receipt" || prior.operationId !== operationId || prior.reservationId !== reservationId ||
            prior.dispatchAdmittedSeq !== receipt.dispatchAdmittedSeq || prior.budgetGeneration !== receipt.budgetGeneration ||
            prior.tokens !== receipt.tokens || prior.category !== receipt.category)
          return { duplicate: false, haltedNow: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt" };
        return { duplicate: true, haltedNow: false, settledAs: prior.admittedPostHaltLateSettlement ? "admitted_late_in_flight" : "active" };
      }
      const halted = this.readonlyView(taskId).halted;
      const r = reservationId ? b.reservations.get(reservationId) : undefined;
      // Queued, released and settled operations retain their settlement boundary.
      const controlled = b.events.some(e => consumesOperation(e, operationId) && e.type !== "budget.receipt");
      if ((legacy && (!r?.executorDigest || legacy.tokens !== receipt.tokens || legacy.category !== receipt.category)) ||
          (controlled && (!r || receipt.dispatchAdmittedSeq == null || receipt.dispatchAdmittedSeq !== r.admitted)) ||
          (r?.executorDigest && !this.authorizedSettlementDigests.has(r.executorDigest) &&
            (!settlementOwner || sha256(settlementOwner) !== r.executorDigest)) ||
          r?.pendingPreWrite || (receipt.dispatchAdmittedSeq !== null && receipt.dispatchAdmittedSeq !== r?.admitted) ||
          (reservationId !== null && (!r || r.operationId !== operationId || !r.confirmed || receipt.budgetGeneration !== r.generation)) ||
          (halted && (!r || !r.confirmed || r.admitted === null || b.haltSeq === null || r.admitted >= b.haltSeq ||
            receipt.budgetGeneration !== r.generation || r.generation > b.generation))) {
        return { duplicate: false, haltedNow: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt" };
      }
      const tokens = receipt.tokens === null ? null : requireNonNegFinite(receipt.tokens, "tokens");
      const haltedNow = this.commitReceipt(taskId, receipt.at, () => {
        this.appendEvent({ ...structuredClone(receipt), tokens,
          dispatchAdmittedSeq: receipt.dispatchAdmittedSeq ?? r?.admitted ?? null,
          type: "budget.receipt", seq: b.events.length + 1, admittedPostHaltLateSettlement: halted });
      });
      return { duplicate: false, haltedNow, settledAs: halted ? "admitted_late_in_flight" : "active" };
    });
  }

  private readonly assertions = new Map<string, BudgetOverrideGrant>();

  /** Called only by the authenticated host when issuing an approval. */
  registerHostAuthAssertion(grant: BudgetOverrideGrant) {
    const ref = grant.hostAuthAssertionRef;
    if (!ref?.trim() || this.assertions.has(ref)) throw new Error("invalid host assertion");
    this.assertions.set(ref, structuredClone(grant));
  }

  approveBudgetResume(taskId: string, grant: BudgetOverrideGrant, hostAuth: HostAuthContext, now: number) {
    return this.atomic(() => {
      const b = this.ensureBucket(taskId);
      if (!grant.hostAuthAssertionRef?.trim() || !isDeepStrictEqual(this.assertions.get(grant.hostAuthAssertionRef), grant) ||
          !b.halted || grant.taskId !== taskId || grant.grantKind !== "budget_override" || grant.grantedBy !== "user" ||
          grant.approvedByUserId !== hostAuth.userId || (grant.accountScope ?? null) !== (hostAuth.accountScope ?? null) ||
          !(grant.expiresAt === null || now < grant.expiresAt) || !grant.grantId?.trim() || this.grants.has(grant.grantId) ||
          grant.budgetGeneration !== b.generation || grant.oldMaxTokens !== b.maxTokens ||
          !Number.isSafeInteger(grant.newMaxTokens) || grant.newMaxTokens <= Math.max(b.maxTokens, this.sumBucket(b))) {
        return { resumed: false, maxTokens: b.maxTokens, budgetGeneration: b.generation, reason: "invalid_budget_override" };
      }
      this.appendEvent({ type: "budget.resumed_approved", taskId, at: now, seq: b.events.length + 1,
        overrideGrantId: grant.grantId, budgetGeneration: b.generation + 1, oldMaxTokens: b.maxTokens,
        newMaxTokens: grant.newMaxTokens, approvedByUserId: hostAuth.userId });
      return { resumed: true, maxTokens: b.maxTokens, budgetGeneration: b.generation };
    });
  }

  recordReceipt(input: TokenReceiptInput): { duplicate: boolean; ledger: TaskLedgerView } {
    const stamp = input.at ?? this.now();
    return this.atomic(() => {
      if (typeof input.taskId !== "string" || !input.taskId.trim() || typeof input.receiptId !== "string" || !input.receiptId.trim()) {
        throw new RangeError("taskId and receiptId must be non-empty");
      }
      // The legacy API cannot authenticate a controlled receipt. Reject it
      // before recording either usage or a deduplication key.
      if ("reservationId" in input || "dispatchAdmittedSeq" in input || "operationId" in input)
        throw new TypeError("Use settleBudget for operation receipts");
      const unknownUsage = input.usage === null && input.tokens === undefined && input.usageIncomplete;
      const delta = input.tokens !== undefined ? requireNonNegFinite(input.tokens, "tokens") : validateUsageTokens(input.usage);
      if (!Number.isFinite(stamp)) throw new RangeError("receipt timestamp must be finite");
      const existing = this.tasks.get(input.taskId);
      if (existing?.receiptIds.has(input.receiptId)) return { duplicate: true, ledger: this.projectTask(input.taskId, existing) };

      if (existing && (existing.halted || this.sumBucket(existing) >= existing.maxTokens))
        return { duplicate: false, ledger: this.projectTask(input.taskId, existing) };
      const category: TokenCategory = input.category ?? "execution";
      this.commitReceipt(input.taskId, stamp, () => {
        if (this.ledger && this.replayed !== this.ledger.all().length) throw new Error("budget_revision_conflict");
        this.ledger?.append("budget.receipt", {
          receiptId: input.receiptId, taskId: input.taskId, category, tokens: unknownUsage ? null : delta,
          ...(input.engine ? { engine: input.engine } : {}), ...(input.stepId ? { stepId: input.stepId } : {}),
          ...(input.usage && input.tokens === undefined ? { usage: { input: input.usage.input, cacheRead: input.usage.cacheRead, cacheWrite: input.usage.cacheWrite, output: input.usage.output } } : {}),
          ...(typeof input.nativeSessionId === "string" && input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
          ...(input.usageIncomplete ? { usageIncomplete: true } : {}),
        }, stamp);
        if (this.ledger) this.replayed++;
        const bucket = this.ensureBucket(input.taskId);
        this.bumpEpoch();
        bucket.receiptIds.add(input.receiptId);
        if (!unknownUsage) bucket.legacyReceipts.set(input.receiptId, { tokens: delta, category });
        if (input.usageIncomplete) bucket.usageIncomplete = true;
        this.addCategoryTokens(bucket, category, delta);
      });
      return { duplicate: false, ledger: this.taskView(input.taskId) };
    });
  }

  canDispatch(taskId: string, estimatedTokens = 0): BudgetCheckResult {
    const at = this.now();
    return this.atomic(() => {
      const est = requireNonNegFinite(estimatedTokens, "estimatedTokens");
      const bucket = this.ensureBucket(taskId), usedTokens = this.sumBucket(bucket);
      const remainingTokens = this.readonlyView(taskId).remainingTokens;
      if (bucket.halted || usedTokens >= bucket.maxTokens || est > remainingTokens) {
        this.halt(taskId, at, est);
        return { allowed: false, reason: "budget_exceeded", remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
      }
      return { allowed: true, remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
    });
  }

  taskView(taskId: string): TaskLedgerView { return this.projectTask(taskId, this.ensureBucket(taskId)); }

  /** User-facing stop sentence for a halted task, or null while it may continue. */
  stopMessage(taskId: string): string | null {
    const bucket = this.ensureBucket(taskId), view = this.projectTask(taskId, bucket);
    if (!view.halted) return null;
    return bucket.haltMessage ?? budgetStopMessage({ usedTokens: view.totalTokens, maxTokens: view.maxTokens });
  }

  async refreshQuota(engine: SchedulerEngineId, source: QuotaSource): Promise<ProviderQuotaState> {
    this.syncFromLedger(true);
    const seq = this.allocQuotaSeq();
    try {
      const snap = await source();
      this.syncFromLedger(true);
      return this.latestAppliedQuotaSeq(engine) > seq ? this.quotaState(engine) : this.applyObservedQuota(engine, snap, seq);
    } catch (err) {
      this.syncFromLedger(true);
      if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
      return this.applyQuotaFailure(engine, (err instanceof Error ? err.message : String(err)) || "quota_refresh_failed", this.now(), seq);
    }
  }

  observeQuota(engine: SchedulerEngineId, snapshot: QuotaSnapshot): ProviderQuotaState {
    this.syncFromLedger(true);
    return this.applyObservedQuota(engine, snapshot, this.allocQuotaSeq());
  }
  recordQuotaFailure(engine: SchedulerEngineId, reason: string, at = this.now()): ProviderQuotaState {
    this.syncFromLedger(true);
    return this.applyQuotaFailure(engine, reason, at, this.allocQuotaSeq());
  }

  quotaState(engine: SchedulerEngineId): ProviderQuotaState {
    this.syncFromLedger(true);
    const cur = this.quotas.get(engine);
    if (cur?.lastValidQuota) {
      return { ...cur, lastValidQuota: cloneQuota(cur.lastValidQuota), status: cur.stale ? "stale" : "fresh", observedAt: cur.lastValidQuota.observedAt };
    }
    if (cur?.staleReason === "vendor_reports_no_quota" || (!this.quotaReporting.has(engine) && !this.quotaScopes.has(engine))) {
      return { engine, lastValidQuota: null, capturedAt: null, stale: false, staleReason: "vendor_reports_no_quota", status: "unsupported", observedAt: null };
    }
    return cur ? { ...cur, lastValidQuota: null, status: "unknown", observedAt: null }
      : { engine, lastValidQuota: null, capturedAt: null, stale: false, staleReason: null, status: "unknown", observedAt: null };
  }

  hasAvailableQuota(engine: SchedulerEngineId): boolean {
    this.syncFromLedger(true);
    const snap = this.quotas.get(engine)?.lastValidQuota;
    if (!snap) return true;
    const nowTs = this.now();
    return snap.windows.every(w => (w.resetsAt !== null && w.resetsAt <= nowTs) || w.usedPercent === null || w.usedPercent < 100);
  }

  /** Highest active-window utilization percentage observed for `engine`, or null when unknown. */
  quotaUtilizationPercent(engine: SchedulerEngineId): number | null {
    this.syncFromLedger(true);
    const snap = this.quotas.get(engine)?.lastValidQuota;
    if (!snap) return null;
    const nowTs = this.now();
    let maxPct: number | null = null;
    for (const w of snap.windows) {
      if ((w.resetsAt !== null && w.resetsAt <= nowTs) || w.usedPercent === null) continue;
      maxPct = maxPct === null ? w.usedPercent : Math.max(maxPct, w.usedPercent);
    }
    return maxPct;
  }

  /** True when any active quota window is at or above `thresholdPercent` (default 90%). */
  isQuotaPressured(engine: SchedulerEngineId, thresholdPercent = DEFAULT_QUOTA_PRESSURE_PERCENT): boolean {
    const pct = this.quotaUtilizationPercent(engine);
    return pct !== null && pct >= thresholdPercent;
  }

  private applyObservedQuota(engine: SchedulerEngineId, snapshot: QuotaSnapshot, seq: number): ProviderQuotaState {
    if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
    const accountScope = validAccountScope(snapshot.accountScope) ? snapshot.accountScope : undefined;
    const validObs = typeof snapshot.observedAt === "number" && Number.isFinite(snapshot.observedAt) && snapshot.observedAt >= 0;
    const validSrc = snapshot.sourceAt === null || snapshot.sourceAt === undefined || (typeof snapshot.sourceAt === "number" && Number.isFinite(snapshot.sourceAt) && snapshot.sourceAt >= 0);
    if (!validObs || !validSrc) {
      return this.applyQuotaFailure(engine, "invalid_quota_timestamp", this.now(), seq, accountScope);
    }
    const scopeChanged = accountScope !== undefined && this.quotaScopes.get(engine) !== accountScope;
    const stamp = snapshot.observedAt, candidateAt = snapshot.sourceAt ?? stamp, prior = this.quotas.get(engine);
    if (!scopeChanged && prior?.capturedAt !== null && prior?.capturedAt !== undefined && candidateAt < prior.capturedAt) {
      return this.quotaState(engine);
    }
    const validWindows = Array.isArray(snapshot.windows) ? snapshot.windows.filter(isValidWindow) : [];
    const balances = validBalances(snapshot.balances);
    if (snapshot.error || (validWindows.length === 0 && balances.length === 0 && snapshot.sourceMode !== "byok")) {
      return this.applyQuotaFailure(engine, snapshot.error ?? "empty_quota_windows", stamp, seq, accountScope);
    }
    const clean: QuotaSnapshot = { ...snapshot, engine, windows: validWindows, accountScope,
      ...(snapshot.balances !== undefined ? { balances } : {}) };
    const prevHadScope = this.quotaScopes.has(engine);
    const prevScope = this.quotaScopes.get(engine);
    const prevQuota = prior;
    const prevSeq = this.appliedQuotaSeq.get(engine);
    const prevCoordSeq = this.quotaCoord()?.appliedSeqByEngine.get(engine);
    if (scopeChanged && accountScope !== undefined) this.quotaScopes.set(engine, accountScope);
    this.setAppliedQuotaSeq(engine, seq);
    this.quotas.set(engine, { engine, lastValidQuota: cloneQuota(clean), capturedAt: candidateAt, stale: false, staleReason: null });
    this.bumpEpoch();
    this.appendToLedger(
      "tide.observed",
      { engine, snapshot: clean },
      stamp,
      e => e.type === "tide.observed" && e.engine === engine && e.at === stamp && (e.snapshot === clean || sameJsonValue(e.snapshot, clean)),
      () => {
        if (this.appliedQuotaSeq.get(engine) === seq) {
          if (prevHadScope) this.quotaScopes.set(engine, prevScope!); else this.quotaScopes.delete(engine);
          if (prevQuota !== undefined) this.quotas.set(engine, prevQuota); else this.quotas.delete(engine);
          this.rollbackAppliedQuotaSeq(engine, seq, prevSeq, prevCoordSeq);
          this.bumpEpoch();
        }
      },
      seq,
    );
    return this.quotaState(engine);
  }

  private applyQuotaScope(engine: SchedulerEngineId, scope: unknown): void {
    if (!validAccountScope(scope) || this.quotaScopes.get(engine) === scope) return;
    this.quotaScopes.set(engine, scope);
    if (this.quotas.delete(engine)) this.bumpEpoch();
  }

  private applyQuotaFailure(
    engine: SchedulerEngineId, reason: string, at: number, seq: number, accountScope?: string | null,
  ): ProviderQuotaState {
    if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
    const rawAt = typeof at === "number" && Number.isFinite(at) && at >= 0 ? at : this.now();
    const safeAt = Number.isFinite(rawAt) && rawAt >= 0 ? rawAt : Date.now();
    const validScope = validAccountScope(accountScope) ? accountScope : undefined;
    const scopeChanged = validScope !== undefined && this.quotaScopes.get(engine) !== validScope;
    const prevHadScope = this.quotaScopes.has(engine);
    const prevScope = this.quotaScopes.get(engine);
    const prevQuota = this.quotas.get(engine);
    const prevSeq = this.appliedQuotaSeq.get(engine);
    const prevCoordSeq = this.quotaCoord()?.appliedSeqByEngine.get(engine);
    const effectivePrior = scopeChanged ? undefined : prevQuota;
    const staleReason = reason.trim() || "quota_refresh_failed";
    if (scopeChanged && validScope !== undefined) this.quotaScopes.set(engine, validScope);
    this.setAppliedQuotaSeq(engine, seq);
    this.quotas.set(engine, {
      engine, lastValidQuota: effectivePrior?.lastValidQuota ? cloneQuota(effectivePrior.lastValidQuota) : null,
      capturedAt: effectivePrior?.capturedAt ?? null, stale: true, staleReason,
    });
    this.bumpEpoch();
    this.appendToLedger(
      "tide.read_failed",
      { engine, error: staleReason, ...(accountScope !== undefined ? { accountScope } : {}) },
      safeAt,
      e => e.type === "tide.read_failed" && e.engine === engine && e.error === staleReason && e.at === safeAt && e.accountScope === accountScope,
      () => {
        if (this.appliedQuotaSeq.get(engine) === seq) {
          if (prevHadScope) this.quotaScopes.set(engine, prevScope!); else this.quotaScopes.delete(engine);
          if (prevQuota !== undefined) this.quotas.set(engine, prevQuota); else this.quotas.delete(engine);
          this.rollbackAppliedQuotaSeq(engine, seq, prevSeq, prevCoordSeq);
          this.bumpEpoch();
        }
      },
      seq,
    );
    return this.quotaState(engine);
  }

  private addCategoryTokens(b: TaskBucket, cat: unknown, n: number): void {
    if (cat === "scheduler") b.schedulerTokens += n;
    else if (cat === "verification") b.verificationTokens += n;
    else b.executionTokens += n;
  }

  private ensureBucket(taskId: string): TaskBucket {
    let b = this.tasks.get(taskId);
    if (!b) { b = { generation: 1, haltSeq: null, reservations: new Map(), events: [], maxTokens: this.defaultMaxTokens, executionTokens: 0, schedulerTokens: 0, verificationTokens: 0, halted: false, receiptIds: new Set(), legacyReceipts: new Map() }; this.tasks.set(taskId, b); }
    return b;
  }

  private sumBucket(b: TaskBucket): number { return b.executionTokens + b.schedulerTokens + b.verificationTokens; }

  private projectTask(taskId: string, b: TaskBucket): TaskLedgerView {
    const totalTokens = this.sumBucket(b), halted = b.halted || totalTokens >= b.maxTokens;
    return {
      taskId, maxTokens: b.maxTokens, executionTokens: b.executionTokens, schedulerTokens: b.schedulerTokens,
      verificationTokens: b.verificationTokens, totalTokens, remainingTokens: Math.max(0, b.maxTokens - totalTokens),
      halted, haltReason: halted ? "budget_exceeded" : null, receiptCount: b.receiptIds.size,
      ...(b.usageIncomplete ? { usageIncomplete: true } : {}),
    };
  }

  private replay(entry: Record<string, unknown>, markQuotaBump = false, idx = -1): void {
    if (typeof entry.budgetSeq === "number" && typeof entry.taskId === "string") {
      const { budgetSeq, message, trigger, estimatedTokens, ...data } = entry;
      this.applyEvent({ ...data, seq: budgetSeq } as HandoffBudgetEventRecord);
      if (typeof entry.message === "string") this.ensureBucket(entry.taskId).haltMessage = entry.message;
      return;
    }
    if (entry.type === "budget.configured" && typeof entry.taskId === "string" && typeof entry.maxTokens === "number" && Number.isFinite(entry.maxTokens) && entry.maxTokens > 0) {
      const b = this.ensureBucket(entry.taskId); b.configured = true; b.maxTokens = Math.round(entry.maxTokens); b.halted = this.sumBucket(b) >= b.maxTokens; b.haltMessage = undefined;
    } else if (entry.type === "budget.receipt" && typeof entry.taskId === "string" && typeof entry.receiptId === "string") {
      const b = this.ensureBucket(entry.taskId);
      if (b.receiptIds.has(entry.receiptId)) return;
      b.receiptIds.add(entry.receiptId);
      if (typeof entry.tokens === "number") b.legacyReceipts.set(entry.receiptId, { tokens: entry.tokens, category: entry.category });
      if (entry.usageIncomplete === true) b.usageIncomplete = true;
      this.addCategoryTokens(b, entry.category, typeof entry.tokens === "number" && Number.isFinite(entry.tokens) && entry.tokens >= 0 ? Math.round(entry.tokens) : 0);
      if (this.sumBucket(b) >= b.maxTokens) b.halted = true;
    } else if (entry.type === "budget.halted" && typeof entry.taskId === "string") {
      const b = this.ensureBucket(entry.taskId);
      b.halted = true;
      if (typeof entry.message === "string" && entry.message) b.haltMessage = entry.message;
    } else if (entry.type === "tide.observed" && typeof entry.engine === "string" && entry.snapshot && typeof entry.snapshot === "object") {
      const snap = entry.snapshot as QuotaSnapshot, wins = Array.isArray(snap.windows) ? snap.windows.filter(isValidWindow) : [];
      const eng = entry.engine as SchedulerEngineId;
      const entryQuotaSeq = this.resolveReplayQuotaSeq(entry, idx);
      if (markQuotaBump && entryQuotaSeq !== undefined) this.setAppliedQuotaSeq(eng, entryQuotaSeq);
      this.applyQuotaScope(eng, snap.accountScope);
      if (!snap.error && (wins.length > 0 || validBalances(snap.balances).length > 0 || snap.sourceMode === "byok")) {
        const candAt = snap.sourceAt ?? snap.observedAt ?? null, prev = this.quotas.get(eng);
        if (prev?.capturedAt !== null && prev?.capturedAt !== undefined && candAt !== null && candAt < prev.capturedAt) return;
        this.quotas.set(eng, { engine: eng, lastValidQuota: cloneQuota({ ...snap, windows: wins }), capturedAt: candAt, stale: false, staleReason: null });
      }
    } else if (entry.type === "tide.read_failed" && typeof entry.engine === "string") {
      const eng = entry.engine as SchedulerEngineId;
      const entryQuotaSeq = this.resolveReplayQuotaSeq(entry, idx);
      if (markQuotaBump && entryQuotaSeq !== undefined) this.setAppliedQuotaSeq(eng, entryQuotaSeq);
      this.applyQuotaScope(eng, entry.accountScope);
      const prev = this.quotas.get(eng);
      this.quotas.set(eng, { engine: eng, lastValidQuota: prev?.lastValidQuota ? cloneQuota(prev.lastValidQuota) : null, capturedAt: prev?.capturedAt ?? null, stale: true, staleReason: typeof entry.error === "string" && entry.error ? entry.error : "quota_refresh_failed" });
    }
  }
}

type Journal = ReturnType<typeof replayTaskBudgetEvents>;
type Reservation = NonNullable<ReturnType<Journal["reservations"]["get"]>>;
type Attribution = PortableReservationAttribution;
type ReserveResult = ReturnType<TaskBudgetPort["reserveBudget"]>;
type Admission = ReturnType<TaskBudgetPort["admitModelCall"]>;
type Settlement = ReturnType<TaskBudgetPort["settleBudget"]>;
type Risk = { operationId: string; dispatchId: string; reservationId: string | null; amount: number | null };
type Account = {
  events: readonly BudgetEventRecord[];
  state: Journal;
  revoked: Set<string>;
  risks: Map<string, Risk>;
  corrupt: boolean;
};

export type TaskBudgetOptionsV2 = {
  now?: () => number;
  getTrustedBudgetGrant?: (grantId: string) => TrustedBudgetGrantRecord | null;
};

const nonempty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const positiveInteger = (x: number) => Number.isSafeInteger(x) && x > 0;
const timeValid = (x: number) => Number.isSafeInteger(x) && x >= 0;
const riskKey = (op: string, dispatch: string) => JSON.stringify([op, dispatch]);
const rejectedSettlement: Settlement = Object.freeze({
  duplicate: false, haltedNow: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt",
});
const bridgeCapabilities = new WeakMap<TaskBudgetPort, BridgeBudgetAdmissionCapability>();

function validAttribution(callKind: BudgetAdmissionKind, a: Attribution) {
  try {
    validateAttribution({ callKind }, snapshotPlainDataStrict(a));
    return true;
  } catch { return false; }
}

function identityOf(r: Reservation): Attribution | undefined {
  const a = r.admission?.attribution ?? r.start.attribution;
  return a && r.bound ? { ...a, nativeSessionId: r.bound.nativeSessionId } : a;
}

function sameOwner(a: Attribution, b: Attribution | PortableTokenReceipt) {
  return a.engine === b.engine && a.stepId === b.stepId && a.category === b.category &&
    a.phaseTag === b.phaseTag && a.nativeSessionId === b.nativeSessionId && a.participantId === b.participantId;
}

function checkpoint(a: Account) {
  const s = a.state;
  return {
    taskId: s.taskId, maxTokens: s.ceiling, usedTokens: s.used, budgetGeneration: s.generation,
    seq: s.seq, halted: s.halted, events: a.events,
    reservations: Array.from(s.reservations.values(), r => ({
      ...r, initialReservedTokens: r.start.reservedTokens, reservedSeq: r.start.seq,
      ...(identityOf(r) ? { attribution: identityOf(r) } : {}),
    })),
    byCallKey: Array.from(s.reservations.values(), r => [r.start.callKind, r.start.invocationId, r.start.reservationId]),
    receiptOwners: Array.from(s.receipts, ([id, r]) => [id, r.reservationId]),
    nativeUsageRefOwners: [...s.refs], revoked: [...a.revoked], risks: [...a.risks.values()], corrupt: a.corrupt,
    unresolvedRiskHolds: a.corrupt ? ["__corrupt_journal"] : [...a.risks].filter(([,r]) => r.amount === null).map(([k]) => k),
  };
}
export type TaskBudgetSnapshotV2 = { tasks: ReturnType<typeof checkpoint>[] };

/** A synchronous event journal. Publish a batch only after replay has validated every transition. */
export class InMemoryTaskBudgetLedger implements TaskBudgetPort {
  readonly #tasks = new Map<string, Account>();
  readonly #clock: () => number;
  readonly #trusted: TaskBudgetOptionsV2["getTrustedBudgetGrant"];

  constructor(options: TaskBudgetOptionsV2 = {}) {
    this.#clock = options.now ?? Date.now;
    this.#trusted = options.getTrustedBudgetGrant;
    bridgeCapabilities.set(this, {
      admitBridgeSend: (task, op, dispatch, reservation, generation, attribution, now) =>
        this.#admit(task, op, "bridge_dispatch", dispatch, reservation, generation, attribution, now) as ReturnType<BridgeBudgetAdmissionCapability["admitBridgeSend"]>,
      syncOpenNewNativeSession: p => this.#bind(p),
      markUnconfirmedCancelHold: p => this.#hold(p),
      releaseUnconfirmedCancelHold: p => this.#clear(p),
      syncUnresolvedRiskHold: p => {
        const a = this.#account(p.taskId), key = riskKey(p.operationId, p.dispatchId);
        if (p.active && !a.risks.has(key)) a.risks.set(key, { operationId: p.operationId, dispatchId: p.dispatchId,
          amount: null, reservationId: null });
        if (!p.active && a.risks.get(key)?.amount === null) a.risks.delete(key);
      },
    });
  }

  #account(taskId: string) {
    const a = this.#tasks.get(taskId);
    if (!a) throw new Error("task_not_configured");
    return a;
  }

  #publish(a: Account, ...batch: BudgetEventRecord[]) {
    if (a.corrupt) throw new Error("corrupt_budget");
    const events = Object.freeze([...a.events, ...snapshotPlainDataStrict(batch)]);
    const state = replayTaskBudgetEvents(events);
    a.events = events;
    a.state = state;
  }

  configureTask(taskId: string, maxTokens: number) {
    if (!nonempty(taskId) || !positiveInteger(maxTokens)) throw new Error("invalid_budget_configuration");
    const old = this.#tasks.get(taskId);
    if (old && old.state.ceiling !== maxTokens) throw new Error("budget_already_configured");
    if (!old) {
      const events = snapshotPlainDataStrict<BudgetEventRecord[]>([
        { type: "budget.configured", taskId, maxTokens, seq: 1, at: this.#clock(), budgetGeneration: 1 },
      ]);
      this.#tasks.set(taskId, { events, state: replayTaskBudgetEvents(events), revoked: new Set(), risks: new Map(), corrupt: false });
    }
    return this.readonlyView(taskId);
  }

  listEvents(taskId: string) { return this.#account(taskId).events; }

  readonlyView(taskId: string): TaskBudgetReadonlyView {
    const a = this.#account(taskId), s = a.state;
    let reservedTokens = s.held, hasUnresolvedRiskHold = a.corrupt;
    for (const risk of a.risks.values()) {
      if (risk.amount === null) hasUnresolvedRiskHold = true;
      else {
        const r = risk.reservationId && s.reservations.get(risk.reservationId);
        reservedTokens += Math.max(0, risk.amount - (r && !r.released && !r.final ? r.start.reservedTokens : 0));
      }
    }
    return Object.freeze({ taskId, maxTokens: s.ceiling, budgetGeneration: s.generation, usedTokens: s.used,
      reservedTokens, remainingTokens: Math.max(0, s.ceiling - s.used - reservedTokens), halted: s.halted, hasUnresolvedRiskHold });
  }

  #halt(a: Account, at: number, receipt?: Extract<BudgetEventRecord, {type: "budget.receipt"}>) {
    const s = a.state, seq = s.seq + (receipt ? 2 : 1);
    this.#publish(a, ...(receipt ? [receipt] : []), { type: "budget.halted", taskId: s.taskId, seq, haltSeq: seq, at,
      budgetGeneration: s.generation, reason: "budget_exceeded", usedTokens: s.used + (receipt?.tokens ?? 0), maxTokens: s.ceiling });
  }

  reserveBudget(taskId: string, operationId: string, callKind: BudgetAdmissionKind, invocationId: string,
    estimatedTokens: number, expectedBudgetGeneration: number, attribution?: Attribution, at = this.#clock()): ReserveResult {
    const a = this.#account(taskId), s = a.state;
    const { usedTokens, reservedTokens, maxTokens, remainingTokens, hasUnresolvedRiskHold } = this.readonlyView(taskId);
    const deny = (reason: Extract<ReserveResult, {allowed: false}>["reason"]): ReserveResult =>
      ({ allowed: false, reason, usedTokens, reservedTokens, maxTokens });
    if (!VALID_BUDGET_ADMISSION_KINDS.includes(callKind)) return deny("invalid_call_kind");
    if ((attribution !== undefined && !validAttribution(callKind, attribution)) || !timeValid(at) ||
      !nonempty(operationId) || !nonempty(invocationId) || !positiveInteger(estimatedTokens)) return deny("invalid_attribution");
    if (hasUnresolvedRiskHold || !positiveInteger(s.seq + 1)) return deny("task_halted");
    if (expectedBudgetGeneration !== s.generation) return deny("generation_mismatch");
    if (callKind === "bridge_dispatch" && a.revoked.has(operationId)) return deny("invocation_released_or_revoked");
    for (const t of this.#tasks.values()) {
      for (const r of t.state.reservations.values()) {
        const b = r.start;
        if (b.operationId !== operationId && b.invocationId !== invocationId) continue;
        if (t !== a || b.operationId !== operationId || b.callKind !== callKind) return deny("reservation_already_bound_to_other_invocation");
        if (b.invocationId !== invocationId) {
          if (r.released && callKind === "bridge_dispatch") continue;
          return deny("reservation_already_bound_to_other_invocation");
        }
        if (b.budgetGeneration !== s.generation) return deny("generation_mismatch");
        if (r.released || a.risks.has(riskKey(operationId, invocationId))) return deny("invocation_released_or_revoked");
        const frozen = identityOf(r);
        if (attribution && frozen && !sameOwner(frozen, attribution)) return deny("invalid_attribution");
        if (attribution && !frozen && !r.admission) {
          const events = snapshotPlainDataStrict(a.events.map(e => e === b ? { ...b, attribution } : e));
          a.state = replayTaskBudgetEvents(events);
          a.events = events;
        }
        return { allowed: true, alreadyReserved: true, reservationId: b.reservationId, reservedSeq: b.seq,
          budgetGeneration: s.generation, remainingAfterReserve: remainingTokens };
      }
    }
    if (s.rules.some(r => r.invocationId === invocationId)) return deny("reservation_already_bound_to_other_invocation");
    if (s.halted) return deny("task_halted");
    if (estimatedTokens > remainingTokens) {
      this.#halt(a, at);
      return deny("budget_exceeded");
    }
    const seq = s.seq + 1, reservationId = JSON.stringify([taskId, seq]);
    this.#publish(a, { type: "budget.reserved", seq, at, taskId, operationId, invocationId, callKind,
      reservationId, reservedSeq: seq, budgetGeneration: s.generation, reservedTokens: estimatedTokens,
      ...(attribution && { attribution }) });
    return { allowed: true, alreadyReserved: false, reservationId, reservedSeq: seq, budgetGeneration: s.generation,
      remainingAfterReserve: remainingTokens - estimatedTokens };
  }

  admitModelCall(taskId: string, operationId: string, callKind: NonBridgeBudgetAdmissionKind, invocationId: string,
    reservationId: string, generation: number, attribution?: Attribution, at = this.#clock()): Admission {
    if (!VALID_NON_BRIDGE_ADMISSION_KINDS.includes(callKind)) return { admitted: false, outcome: "rejected",
      reason: String(callKind) === "bridge_dispatch" ? "bridge_dispatch_requires_authorized_store" : "invalid_call_kind" };
    return this.#admit(taskId, operationId, callKind, invocationId, reservationId, generation, attribution, at);
  }

  #admit(taskId: string, operationId: string, callKind: BudgetAdmissionKind, invocationId: string,
    reservationId: string, generation: number, supplied: Attribution | undefined, at: number): Admission {
    const a = this.#account(taskId), s = a.state, r = s.reservations.get(reservationId);
    const deny = (reason: Extract<Admission, { admitted: false }>["reason"]): Admission =>
      ({ admitted: false, outcome: "rejected", reason });
    const original = r && identityOf(r), attribution = supplied === undefined ? original : supplied;
    if (r && (r.start.operationId !== operationId || r.start.callKind !== callKind ||
      r.start.invocationId !== invocationId)) return deny("reservation_already_bound_to_other_invocation");
    if (generation !== s.generation || (r && r.start.budgetGeneration !== generation)) return deny("generation_mismatch");
    if (!r || r.released || a.risks.has(riskKey(operationId, invocationId)) ||
      (callKind === "bridge_dispatch" && a.revoked.has(operationId))) return deny("reservation_missing_or_released");
    if (!attribution || !validAttribution(callKind, attribution) || !timeValid(at) ||
      (original && !sameOwner(original, attribution))) return deny("invalid_attribution");
    if (a.corrupt || at < r.start.at) return deny("task_halted");
    if (r.admission) return { admitted: true, outcome: "already_admitted", dispatchAdmittedSeq: r.admission.seq, budgetGeneration: generation };
    const view = this.readonlyView(taskId);
    if (s.halted || view.hasUnresolvedRiskHold || !positiveInteger(s.seq + 1)) return deny("task_halted");
    if (view.usedTokens + view.reservedTokens > view.maxTokens) {
      this.#halt(a, at);
      return deny("budget_exceeded");
    }
    const seq = s.seq + 1;
    this.#publish(a, { type: "budget.send_admitted", taskId, operationId, invocationId, reservationId, at,
      callKind, attribution, budgetGeneration: generation, seq, dispatchAdmittedSeq: seq });
    return { admitted: true, outcome: "admitted_new", dispatchAdmittedSeq: seq, budgetGeneration: generation };
  }

  settleBudget(input: PortableTokenReceipt): Settlement {
    try {
      const receipt = snapshotPlainDataStrict(input);
      if (receipt.tokens !== null && !timeValid(receipt.tokens)) return rejectedSettlement;
      const p = receipt.tokens === null || receipt.usageIncomplete === true
        ? { ...receipt, tokens: null, usageIncomplete: true as const } : receipt;
      const a = this.#account(p.taskId), s = a.state;
      if (a.corrupt || !timeValid(p.at)) return rejectedSettlement;
      const r = p.reservationId === null ? undefined : s.reservations.get(p.reservationId);
      const late = p.callKind !== "deterministic_rule" && s.halts.has(p.budgetGeneration);
      const result: Settlement = { duplicate: false, haltedNow: false,
        settledAs: late ? "admitted_late_in_flight" : "active", settledGeneration: p.budgetGeneration };
      if (p.callKind !== "deterministic_rule") {
        if (!r?.admission || !sameOwner(identityOf(r)!, p) || p.dispatchAdmittedSeq !== r.admission.seq ||
          p.operationId !== r.start.operationId || p.invocationId !== r.start.invocationId ||
          p.callKind !== r.start.callKind || p.budgetGeneration !== r.start.budgetGeneration) return rejectedSettlement;
      }
      const prior = r?.final ?? (p.tokens === null ? r?.pending : undefined) ??
        (p.callKind === "deterministic_rule" ? s.receipts.get(p.receiptId) : undefined);
      if (prior) {
        const { seq, type, originalAdmitGeneration, admittedPostHaltLateSettlement, ...saved } = prior;
        const exactId = !r?.final || r.pending;
        if (!nonempty(p.receiptId) || (s.receipts.has(p.receiptId) && s.receipts.get(p.receiptId) !== prior) ||
          !isDeepStrictEqual(saved, { ...p, at: saved.at, receiptId: exactId ? p.receiptId : prior.receiptId })) return rejectedSettlement;
        return { ...result, duplicate: true };
      }
      const e = { ...p, type: "budget.receipt" as const, seq: s.seq + 1, originalAdmitGeneration: p.budgetGeneration,
        admittedPostHaltLateSettlement: late };
      if (!s.halted && p.tokens !== null && s.used + p.tokens >= s.ceiling) {
        this.#halt(a, p.at, e);
        return { ...result, haltedNow: true };
      }
      this.#publish(a, e);
      return result;
    } catch { return rejectedSettlement; }
  }

  verifyReservationActive(taskId: string, operationId: string, reservationId: string) {
    const a = this.#account(taskId), r = a.state.reservations.get(reservationId);
    return !!r && !a.corrupt && !r.released && !r.final && r.start.operationId === operationId &&
      !a.revoked.has(operationId) && !a.risks.has(riskKey(operationId, r.start.invocationId));
  }

  releaseReservation(taskId: string, operationId: string, reservationId: string, reason: BudgetReleaseReason, at = this.#clock()) {
    const a = this.#account(taskId), r = a.state.reservations.get(reservationId);
    if (!r || a.corrupt || r.released || r.admission || r.start.operationId !== operationId ||
      !VALID_BUDGET_RELEASE_REASONS.includes(reason) || !timeValid(at) || at < r.start.at ||
      a.risks.has(riskKey(operationId, r.start.invocationId))) return;
    this.#publish(a, { type: "budget.released", taskId, operationId, reservationId, at, reason, seq: a.state.seq + 1 });
  }

  markOperationBridgeRevoked(taskId: string, operationId: string) {
    this.#account(taskId).revoked.add(operationId);
  }

  approveBudgetResume(taskId: string, grant: BudgetOverrideGrant, hostAuth: HostAuthContext, now: number, trustedGrant?: TrustedBudgetGrantRecord) {
    const a = this.#account(taskId), s = a.state;
    const deny = (reason: string) => ({ resumed: false, maxTokens: s.ceiling, budgetGeneration: s.generation, reason });
    if (!s.halted || this.readonlyView(taskId).hasUnresolvedRiskHold) return deny("not_resumable");
    let g: BudgetOverrideGrant, host: HostAuthContext, t: TrustedBudgetGrantRecord | null;
    try {
      g = snapshotPlainDataStrict(grant);
      host = snapshotPlainDataStrict(hostAuth);
      if (!g || !host || !timeValid(now)) return deny("invalid_budget_grant");
      t = snapshotPlainDataStrict(this.#trusted ? this.#trusted(g.grantId) : trustedGrant ?? null);
    } catch { return deny("invalid_budget_grant"); }
    if (a.state !== s || !t || !isDeepStrictEqual(t, { ...g, issuedByHost: true }) ||
      t.grantKind !== "budget_override" || t.grantedBy !== "user" || !nonempty(t.grantId) ||
      !nonempty(t.hostAuthAssertionRef) || !nonempty(t.approvedByUserId) || t.approvedByUserId !== host.userId ||
      t.taskId !== taskId || t.accountScope !== host.accountScope || t.oldMaxTokens !== s.ceiling ||
      t.budgetGeneration !== s.generation || !positiveInteger(t.newMaxTokens) || t.newMaxTokens <= s.ceiling ||
      !timeValid(t.grantedAt) || now < t.grantedAt ||
      (t.expiresAt !== null && (!timeValid(t.expiresAt) || now >= t.expiresAt))) return deny("invalid_budget_grant");
    let seq = s.seq, held = this.readonlyView(taskId).reservedTokens;
    const batch: BudgetEventRecord[] = [];
    for (const { start, admission, released } of s.reservations.values()) {
      if (released || admission || a.risks.has(riskKey(start.operationId, start.invocationId))) continue;
      held -= start.reservedTokens;
      batch.push({ type: "budget.released", seq: ++seq, taskId, operationId: start.operationId,
        reservationId: start.reservationId, at: now, reason: "generation_mismatch" });
    }
    if (t.newMaxTokens <= s.used + held) return deny("insufficient_budget");
    batch.push({ type: "budget.resumed_approved", taskId, seq: ++seq, at: now, oldMaxTokens: s.ceiling,
      newMaxTokens: t.newMaxTokens, overrideGrantId: t.grantId, approvedByUserId: t.approvedByUserId, budgetGeneration: s.generation + 1 });
    try { this.#publish(a, ...batch); } catch { return deny("invalid_resume"); }
    return { resumed: true, maxTokens: a.state.ceiling, budgetGeneration: a.state.generation };
  }

  #bind(p: Parameters<BridgeBudgetAdmissionCapability["syncOpenNewNativeSession"]>[0]) {
    const a = this.#account(p.taskId), s = a.state, r = s.calls.get(p.operationId);
    if (!r?.admission || r.start.invocationId !== p.dispatchId || r.start.callKind !== "bridge_dispatch" ||
      r.admission.attribution.nativeSessionId !== null || p.engine !== r.admission.attribution.engine || a.corrupt)
      return { ok: false, updated: false };
    if (r.bound) return { ok: r.bound.nativeSessionId === p.sessionId && r.bound.computerId === p.computerId &&
      r.bound.accountScope === p.accountScope, updated: false };
    this.#publish(a, { type: "budget.native_session_bound", seq: s.seq + 1, at: p.at ?? this.#clock(),
      taskId: p.taskId, operationId: p.operationId, invocationId: p.dispatchId, reservationId: r.start.reservationId,
      accountScope: p.accountScope, computerId: p.computerId, engine: p.engine, nativeSessionId: p.sessionId });
    return { ok: true, updated: true };
  }

  #hold(p: Parameters<BridgeBudgetAdmissionCapability["markUnconfirmedCancelHold"]>[0]) {
    const a = this.#account(p.taskId), key = riskKey(p.operationId, p.dispatchId);
    const r = p.reservationId ? a.state.reservations.get(p.reservationId) : undefined;
    if (!p.hasUnconfirmedTicket || (r && (r.start.operationId !== p.operationId ||
      r.start.invocationId !== p.dispatchId || r.start.callKind !== "bridge_dispatch" || r.admission)))
      return { ok: false, heldTokens: 0, missingReliableEstimate: false };
    const amount = p.attemptEstimatedTokens !== null && positiveInteger(p.attemptEstimatedTokens)
      ? Math.max(p.attemptEstimatedTokens, a.risks.get(key)?.amount ?? 0) : null;
    a.risks.set(key, { operationId: p.operationId, dispatchId: p.dispatchId, reservationId: p.reservationId, amount });
    return { ok: amount !== null, heldTokens: amount ?? 0, missingReliableEstimate: amount === null };
  }

  #clear(p: Parameters<BridgeBudgetAdmissionCapability["releaseUnconfirmedCancelHold"]>[0]) {
    const a = this.#account(p.taskId), key = riskKey(p.operationId, p.dispatchId);
    const risk = a.risks.get(key);
    if (!p.allTicketsConfirmedRemoved || !risk || (risk.reservationId && risk.reservationId !== p.reservationId)) return false;
    a.risks.delete(key);
    if (risk.reservationId) {
      const start = a.state.reservations.get(risk.reservationId)?.start;
      if (start) this.releaseReservation(p.taskId, p.operationId, p.reservationId, p.reason, Math.max(this.#clock(), start.at));
    }
    return true;
  }

  snapshot(): TaskBudgetSnapshotV2 {
    return snapshotPlainDataStrict({ tasks: Array.from(this.#tasks.values(), checkpoint) });
  }

  static fromSnapshot(data: TaskBudgetSnapshotV2, options: TaskBudgetOptionsV2 = {}) {
    const port = new InMemoryTaskBudgetLedger(options);
    for (const saved of data.tasks) {
      if (!nonempty(saved.taskId) || port.#tasks.has(saved.taskId)) throw new Error("invalid_snapshot_identity");
      try {
        const frozen = snapshotPlainDataStrict(saved);
        const state = replayTaskBudgetEvents(frozen.events);
        const a: Account = { state, events: frozen.events, revoked: new Set(frozen.revoked),
          risks: new Map(frozen.risks.map(r => [riskKey(r.operationId, r.dispatchId), r])), corrupt: false };
        if (!isDeepStrictEqual(saved, checkpoint(a)) || saved.risks.some(r => !nonempty(r.dispatchId) ||
          !nonempty(r.operationId) || (r.amount !== null && !positiveInteger(r.amount)))) throw new Error("invalid_checkpoint");
        port.#tasks.set(saved.taskId, a);
      } catch {
        // Quarantine the task even when its journal cannot be replayed. No new call can consume its balance.
        port.configureTask(saved.taskId, positiveInteger(saved.maxTokens) ? saved.maxTokens : 1);
        const a = port.#account(saved.taskId);
        a.corrupt = true;
      }
    }
    return port;
  }
}

type Store = DispatchOperationStorePort;
type Args<K extends keyof Store> = Parameters<Store[K]>;
type Result<K extends keyof Store> = ReturnType<Store[K]>;
type Attempt = {
  packet: Packet; intent: { allowQueueMatchedBusy: boolean }; version: number;
  tickets: PendingQueueTicketEntry[]; result?: DeliveryReceiptV2; createdTarget?: SessionRef;
  violation?: boolean;
  awaitingDispatch?: boolean;
};
export type OperationStoreOptions = {
  plans?: readonly TrustedPlanRecordV2[];
  grants?: readonly TrustedStepGrantRecord[];
  cancelTicket?: (p: Args<"cancelAndConfirmQueueTicket">[0]) => "removed" | "already_started" | "cancel_failed";
  now?: () => number;
};
export type OperationSnapshot = {
  attempts: Attempt[]; active: [string, string][]; cancelled: [string, { matterId: string | null; matterRevision: number | null }][];
};
const refMatches = (p: Packet, ref: SessionRef) => !!p.selectedTarget && p.selectedTarget.sessionId !== null &&
  sameSessionRef({ ...p.selectedTarget, sessionId: p.selectedTarget.sessionId }, ref);
function sameAttemptScope(p: Packet, next: Packet) {
  return p.taskId === next.taskId && p.operationId === next.operationId && p.userRequestId === next.userRequestId &&
    p.handoffMode === next.handoffMode && isDeepStrictEqual(p.sourceEvidenceContract, next.sourceEvidenceContract) &&
    isDeepStrictEqual(p.requestedTarget, next.requestedTarget) &&
    isDeepStrictEqual({ ...p.stepContract, expectedBudgetGeneration: next.expectedBudgetGeneration }, next.stepContract);
}

export function bridgeReceiptBase(p: Packet, at: number) {
  if (!p.selectedTarget) throw new Error("missing_target");
  return { receiptKind: "bridge_06_delivery" as const, dispatchId: p.dispatchId, operationId: p.operationId,
    invocationId: p.dispatchId, userRequestId: p.userRequestId, matterRevision: p.stepContract.matterRevision,
    stepId: p.stepContract.stepId, reservationId: null, dispatchAdmittedSeq: null, admittedBudgetGeneration: null,
    verifiedAt: at, queueOwner: "none" as const, queueTicket: null, requestedTarget: p.requestedTarget,
    selectedTarget: p.selectedTarget, nativeDelivered: null, identityMismatchAlert: { mismatched: false, diffs: [] },
    twoPhaseHandoffStatus: "not_applicable" as const, handoffTelemetry: { mode: p.handoffMode, injectedTokens: 0,
      truncated: false, omittedItems: [], redactionCount: 0, preservesNegations: true as const } };
}

/** The capability never leaves the module. No public budget method can authorize a bridge send. */
export class InMemoryDispatchOperationStore implements Store {
  readonly #bridgeAdmissionCap: BridgeBudgetAdmissionCapability;
  readonly #budget: TaskBudgetPort;
  readonly #active = new Map<string, string>();
  readonly #attempts = new Map<string, Attempt>();
  readonly #cancelled = new Map<string, { matterId: string | null; matterRevision: number | null }>();
  readonly #proofs = new Map<string, VerifiedOperationLookupResult>();
  readonly #plans: readonly TrustedPlanRecordV2[];
  readonly #grants: readonly TrustedStepGrantRecord[];
  readonly #cancel: NonNullable<OperationStoreOptions["cancelTicket"]>;
  readonly #now: () => number;

  constructor(budget: TaskBudgetPort, options: OperationStoreOptions = {}) {
    const capability = bridgeCapabilities.get(budget);
    if (!capability) throw new Error("unsupported_budget_port");
    this.#bridgeAdmissionCap = capability;
    this.#budget = budget;
    this.#plans = snapshotPlainDataStrict(options.plans ?? []);
    this.#grants = snapshotPlainDataStrict(options.grants ?? []);
    this.#cancel = options.cancelTicket ?? (() => "removed");
    this.#now = options.now ?? Date.now;
  }
  hasUnresolvedRiskHold(taskId: string) { return this.#budget.readonlyView(taskId).hasUnresolvedRiskHold; }
  getTrustedStepGrant(id: string) { return this.#grants.find(g => g.grantId === id) ?? null; }
  getTrustedFrozenPlan(id: string, matter: string, rev: number) {
    return this.#plans.find(p => p.planId === id && p.matterId === matter && p.matterRevision === rev) ?? null;
  }
  #current(op: string) { return this.#attempts.get(this.#active.get(op) ?? ""); }
  #admission(p: Packet) {
    return this.#budget.listEvents(p.taskId).find((e): e is Extract<BudgetEventRecord, { type: "budget.send_admitted" }> =>
      e.type === "budget.send_admitted" && e.callKind === "bridge_dispatch" && e.operationId === p.operationId);
  }
  #reservation(p: Packet) {
    return this.#budget.listEvents(p.taskId).find((e): e is Extract<BudgetEventRecord, { type: "budget.reserved" }> =>
      e.type === "budget.reserved" && e.operationId === p.operationId && e.invocationId === p.dispatchId &&
      e.callKind === "bridge_dispatch" && this.#budget.verifyReservationActive(p.taskId, p.operationId, e.reservationId));
  }
  #begin(p: Packet, intent = { allowQueueMatchedBusy: false }) {
    const a: Attempt = { packet: snapshotPlainDataStrict(p), intent: snapshotPlainDataStrict(intent), tickets: [], version: 1 };
    this.#active.set(p.operationId, p.dispatchId);
    this.#attempts.set(p.dispatchId, a);
    return a;
  }
  #invalidate(a: Attempt) { a.version++; this.#proofs.delete(a.packet.dispatchId); }

  async reserveAttempt(...[packet, intent, host]: Args<"reserveAttempt">): Result<"reserveAttempt"> {
    const p = snapshotPlainDataStrict(packet);
    const cancelled = this.#cancelled.get(p.operationId);
    if (cancelled) return { outcome: "conflict_cancelled_tombstone", operationId: p.operationId, ...cancelled,
      status: "cancelled", cause: "cancelled" };
    const old = this.#current(p.operationId);
    if (old?.result && old.result.status !== "queued") return { outcome: "conflict_existing", existing: old.result };
    // A retry or dequeue owns an attempt before the dispatcher starts. Claim it exactly once.
    if (old?.awaitingDispatch && !old.result && !old.tickets.length && isDeepStrictEqual(old.packet, p) &&
      isDeepStrictEqual(old.intent, intent ?? { allowQueueMatchedBusy: false })) {
      delete old.awaitingDispatch;
      return { outcome: "reserved", activeDispatchId: p.dispatchId };
    }
    if (old) return { outcome: "in_flight", activeDispatchId: old.packet.dispatchId, operationId: p.operationId,
      status: old.tickets.length ? "queued" : "reserved" };
    if (!nonempty(p.operationId) || !nonempty(p.dispatchId) || this.#attempts.has(p.dispatchId) ||
      p.operationId !== p.stepContract.operationId || !["dispatch_now", "enqueue"].includes(p.decisionKind) ||
      !verifyDispatchQueuePolicy(p, undefined, intent).ok ||
      ((p.allowQueueMatchedBusy || p.decisionKind === "enqueue") && (!host || !verifyRequestedToSelectedAuth(p, host).ok ||
        p.expectedBudgetGeneration !== this.#budget.readonlyView(p.taskId).budgetGeneration)))
      throw new Error("invalid_dispatch_attempt");
    this.#begin(p, intent);
    return { outcome: "reserved", activeDispatchId: p.dispatchId };
  }

  #check(...[step, p, host, budget, reservationId, now, pre]: Args<"isAuthorizedAndActive">):
      Awaited<Result<"isAuthorizedAndActive">> {
    const a = this.#current(p.operationId);
    if (this.#cancelled.has(p.operationId)) return { ok: false, cause: "cancelled" };
    if (!a || !timeValid(now) || budget !== this.#budget || a.result || this.listPendingQueueTickets(p.operationId).length ||
      p.decisionKind !== "dispatch_now" || !isDeepStrictEqual(p, a.packet) || !isDeepStrictEqual(p.stepContract, step) ||
      !pre || pre.expectedReservationId !== reservationId || pre.expectedMatterRevision !== step.matterRevision ||
      pre.expectedAuthorizationRevision !== step.expectedAuthorizationRevision ||
      pre.expectedBudgetGeneration !== p.expectedBudgetGeneration || step.expectedBudgetGeneration !== p.expectedBudgetGeneration ||
      !isDeepStrictEqual(pre.approvalGrant, step.approvalGrant) || !isDeepStrictEqual(pre.approvalAttestation, step.approvalAttestation) ||
      !verifyDispatchQueuePolicy(p, { stepContract: step, admissionPrecondition: pre }, a.intent).ok)
      return { ok: false, cause: "unauthorized_scope" };
    const route = verifyRequestedToSelectedAuth(p, host);
    if (!route.ok) return route;
    const auth = verifyStepAuthorization7Checks(step, step.approvalGrant, step.approvalAttestation, host, now,
      step.approvalGrant ? this.getTrustedStepGrant(step.approvalGrant.grantId) : null);
    if (!auth.ok) return auth;
    const trusted = this.getTrustedFrozenPlan(step.planId, step.matterId, step.matterRevision);
    if (!trusted?.issuedBy04Planner || trusted.planKind !== "executable") return { ok: false, cause: "unauthorized_scope" };
    const digest = serializeCanonicalAcceptancePlanDigestInput(trusted);
    const spec = trusted.acceptanceSteps.find(s => s.stepId === step.stepId && s.operationId === step.operationId);
    const constraint = trusted.stepExecutionConstraints.find(s => s.stepId === step.stepId && s.operationId === step.operationId);
    if (!digest.ok || sha256Utf8Hex(digest.canonicalJson) !== trusted.acceptancePlanDigest ||
      !spec || !constraint || constraint.accountScope !== step.accountScope || constraint.workspaceDir !== step.workspaceDir ||
      constraint.pinnedEngine !== step.pinnedEngine || !isDeepStrictEqual(constraint.excludeEngines, step.excludeEngines) ||
      !isDeepStrictEqual(constraint.hardConstraints, step.hardConstraints) ||
      !isDeepStrictEqual(constraint.forbiddenActions, step.forbiddenActions) ||
      spec.role !== step.role || spec.role === "reviewer" ||
      spec.participantId !== step.participantId || spec.readOnly !== step.readOnly || !isDeepStrictEqual(spec.touchScope, step.touchScope) ||
      spec.budget1xTokens !== step.budget1xTokens || !positiveInteger(p.costEstimate.budget1xTokens) ||
      p.costEstimate.budget1xTokens < spec.budget1xTokens) return { ok: false, cause: "unauthorized_scope" };
    const events = this.#budget.listEvents(p.taskId);
    const r = events.find(e => e.type === "budget.reserved" && e.reservationId === reservationId);
    if (r?.type === "budget.reserved" && (r.operationId !== p.operationId || r.invocationId !== p.dispatchId ||
      r.callKind !== "bridge_dispatch")) return { ok: false, cause: "reservation_already_bound_to_other_invocation" };
    if (p.expectedBudgetGeneration !== budget.readonlyView(p.taskId).budgetGeneration ||
      (r?.type === "budget.reserved" && r.budgetGeneration !== p.expectedBudgetGeneration)) return { ok: false, cause: "generation_mismatch" };
    if (r?.type !== "budget.reserved" || !budget.verifyReservationActive(p.taskId, p.operationId, r.reservationId))
      return { ok: false, cause: "reservation_missing_or_released" };
    // Only a verified ledger override of this ceiling may raise it. The live
    // reservation total already includes this attempt and outstanding risk holds.
    let ceiling = trusted.planBudgetCeilingTokens;
    for (const e of events) {
      if (e.type === "budget.resumed_approved" && e.at >= trusted.frozenAt && e.at <= now &&
          e.oldMaxTokens === ceiling && e.budgetGeneration <= p.expectedBudgetGeneration)
        ceiling = e.newMaxTokens;
    }
    const view = this.#budget.readonlyView(p.taskId);
    if (r.reservedTokens < p.costEstimate.budget1xTokens ||
        view.usedTokens + view.reservedTokens > Math.min(ceiling, view.maxTokens))
      return { ok: false, cause: "budget_exceeded" };
    return { ok: true };
  }
  async isAuthorizedAndActive(...args: Args<"isAuthorizedAndActive">): Result<"isAuthorizedAndActive"> {
    return this.#check(...args);
  }
  async admitAuthorizedBridgeSend(...[input]: Args<"admitAuthorizedBridgeSend">): Result<"admitAuthorizedBridgeSend"> {
    const { budget, ...rest } = input;
    const { decision: p, contract, hostAuth, reservationId, now, admissionPrecondition } = snapshotPlainDataStrict(rest);
    const checked = this.#check(contract, p, hostAuth, budget, reservationId, now, admissionPrecondition);
    if (!checked.ok) return checked;
    const target = p.selectedTarget!;
    const admission = this.#bridgeAdmissionCap.admitBridgeSend(p.taskId, p.operationId, p.dispatchId, reservationId!,
      p.expectedBudgetGeneration, { engine: target.engine, nativeSessionId: target.sessionId, stepId: contract.stepId,
        participantId: contract.participantId, category: "execution", phaseTag: "dispatch" }, now);
    if (!admission.admitted) return { ok: false, cause: admission.reason };
    this.#invalidate(this.#current(p.operationId)!);
    return { ok: true, outcome: admission.outcome, dispatchAdmittedSeq: admission.dispatchAdmittedSeq,
      budgetGeneration: admission.budgetGeneration };
  }
  registerOpenNewNativeSession(op: string, dispatch: string, ref: SessionRef, at?: number) {
    const a = this.#current(op), target = a?.packet.selectedTarget;
    if (!a || a.packet.dispatchId !== dispatch || target?.action !== "open_new" || target.computerId !== ref.computerId ||
      target.engine !== ref.engine || target.accountScope !== ref.accountScope || !nonempty(ref.sessionId) ||
      ref.sessionId === a.packet.requestedTarget.sessionId || (a.createdTarget && !sameSessionRef(ref, a.createdTarget)) ||
      !this.#bridgeAdmissionCap.syncOpenNewNativeSession({ ...ref, taskId: a.packet.taskId, operationId: op, dispatchId: dispatch, at }).ok)
      throw new Error("invalid_session_binding");
    a.createdTarget = snapshotPlainDataStrict(ref);
  }

  async commitAttemptResult(dispatch: string, op: string, receipt: DeliveryReceiptV2): Result<"commitAttemptResult"> {
    const a = this.#attempts.get(dispatch);
    const denied = { committed: false, recordedLateFactAfterCancel: false };
    if (!a || a.packet.operationId !== op) return denied;
    this.#invalidate(a);
    if (!isValidDeliveryReceiptUnionStruct(receipt) || receipt.operationId !== op || receipt.dispatchId !== dispatch ||
      receipt.stepId !== a.packet.stepContract.stepId || receipt.matterRevision !== a.packet.stepContract.matterRevision ||
      receipt.userRequestId !== a.packet.userRequestId || !isDeepStrictEqual(receipt.selectedTarget, a.packet.selectedTarget) ||
      !isDeepStrictEqual(receipt.requestedTarget, a.packet.requestedTarget)) return denied;
    const adm = this.#admission(a.packet), n = receipt.nativeDelivered;
    if (adm && (adm.invocationId !== dispatch || receipt.dispatchAdmittedSeq !== adm.seq ||
      receipt.admittedBudgetGeneration !== adm.budgetGeneration || receipt.reservationId !== adm.reservationId)) return denied;
    if (!adm && receipt.dispatchAdmittedSeq !== null) return denied;
    if (receipt.invocationId != null && receipt.invocationId !== dispatch) return denied;
    if (n && (!adm || n.accountScope !== receipt.selectedTarget.accountScope || n.computerId !== receipt.selectedTarget.computerId ||
      n.engine !== receipt.selectedTarget.engine || n.sessionId !== (a.createdTarget?.sessionId ?? receipt.selectedTarget.sessionId))) return denied;
    if (a.result?.status === "confirmed") return { ...denied, committed: isDeepStrictEqual(a.result, receipt) };
    if (this.#cancelled.has(op)) {
      if (n) a.result = snapshotPlainDataStrict({ ...receipt, lateDeliveredAfterCancel: true });
      return { committed: false, recordedLateFactAfterCancel: !!n };
    }
    if (this.#current(op) !== a || (a.result && a.result.status !== "delivery_uncertain")) return denied;
    a.result = snapshotPlainDataStrict(receipt);
    if (receipt.status === "cancelled") await this.markOperationCancelled(op, a.packet.stepContract.matterId, receipt.matterRevision, receipt.verifiedAt);
    return { committed: true, recordedLateFactAfterCancel: false };
  }

  listPendingQueueTickets(op: string) {
    return snapshotPlainDataStrict([...this.#attempts.values()].filter(a => a.packet.operationId === op).flatMap(a => a.tickets));
  }
  #hold(a: Attempt) {
    const p = a.packet;
    const r = this.#budget.listEvents(p.taskId).find(e => e.type === "budget.reserved" &&
      e.operationId === p.operationId && e.invocationId === p.dispatchId);
    if (this.#admission(p)) return;
    this.#bridgeAdmissionCap.markUnconfirmedCancelHold({ taskId: p.taskId, operationId: p.operationId,
      dispatchId: p.dispatchId, reservationId: r?.type === "budget.reserved" ? r.reservationId : null,
      attemptEstimatedTokens: p.costEstimate?.budget1xTokens ?? null, hasUnconfirmedTicket: a.tickets.length > 0 });
  }
  async registerViolationNativeQueueTicket(...[p]: Args<"registerViolationNativeQueueTicket">) {
    const a = this.#attempts.get(p.dispatchId);
    if (!a || a.packet.operationId !== p.operationId || !nonempty(p.queueTicket)) throw new Error("invalid_ticket");
    if (!a.tickets.some(t => t.queueTicket === p.queueTicket && t.queueOwner === p.queueOwner))
      a.tickets.push({ dispatchId: p.dispatchId, queueTicket: p.queueTicket, queueOwner: p.queueOwner, status: "queued" });
    a.violation = true;
    this.#invalidate(a);
    this.#hold(a);
  }
  async cancelAndConfirmQueueTicket(...[input]: Args<"cancelAndConfirmQueueTicket">): Result<"cancelAndConfirmQueueTicket"> {
    const p = snapshotPlainDataStrict(input), a = this.#attempts.get(p.dispatchId);
    const ticket = a?.tickets.find(t => t.queueTicket === p.queueTicket && t.queueOwner === p.queueOwner);
    if (!a || !ticket || a.packet.operationId !== p.operationId) return { confirmedRemoved: false, statusAfterCancel: "not_found" };
    this.#invalidate(a);
    let status: "removed" | "already_started" | "cancel_failed";
    try { status = this.#cancel(p); } catch { status = "cancel_failed"; }
    if (status !== "removed") {
      a.tickets[a.tickets.indexOf(ticket)] = { ...ticket, status };
      this.#hold(a);
      return { confirmedRemoved: false, statusAfterCancel: status };
    }
    a.tickets.splice(a.tickets.indexOf(ticket), 1);
    if (!a.tickets.length) {
      const r = this.#budget.listEvents(a.packet.taskId).find(e => e.type === "budget.reserved" &&
        e.operationId === p.operationId && e.invocationId === p.dispatchId);
      this.#bridgeAdmissionCap.releaseUnconfirmedCancelHold({ taskId: a.packet.taskId, operationId: p.operationId,
        dispatchId: p.dispatchId, reservationId: r?.type === "budget.reserved" ? r.reservationId : "",
        reason: "cancelled", allTicketsConfirmedRemoved: true });
    }
    return { confirmedRemoved: true, statusAfterCancel: status };
  }
  revokeOperationAuthorization(op: string) {
    const a = this.#current(op);
    if (!this.#cancelled.has(op)) this.#cancelled.set(op, { matterId: a?.packet.stepContract.matterId ?? null,
      matterRevision: a?.packet.stepContract.matterRevision ?? null });
    if (a) {
      this.#invalidate(a);
      this.#budget.markOperationBridgeRevoked(a.packet.taskId, op);
    }
  }
  async markOperationCancelled(op: string, matterId: string, matterRevision: number, at: number, budget = this.#budget) {
    if (budget !== this.#budget || !timeValid(at)) throw new Error("invalid_cancel");
    const a = this.#current(op);
    if (a?.result?.status === "confirmed") return;
    const r = a && this.#reservation(a.packet);
    this.#cancelled.set(op, { matterId, matterRevision });
    this.revokeOperationAuthorization(op);
    for (const { dispatchId, queueTicket, queueOwner } of this.listPendingQueueTickets(op))
      await this.cancelAndConfirmQueueTicket({ dispatchId, queueTicket, queueOwner, operationId: op });
    if (r && !this.listPendingQueueTickets(op).length) budget.releaseReservation(r.taskId, op, r.reservationId, "cancelled", at);
  }

  async enqueueAtomic(...args: Args<"enqueueAtomic">): Result<"enqueueAtomic"> {
    const [p, ref, queueOwner, queueTicket, prev, intent, host] = snapshotPlainDataStrict(args);
    let a = this.#current(p.operationId);
    const view = this.#budget.readonlyView(p.taskId), r = this.#reservation(p);
    if (!nonempty(queueTicket) || !refMatches(p, ref) || !p.allowQueueMatchedBusy || !intent.allowQueueMatchedBusy ||
      !verifyRequestedToSelectedAuth(p, host).ok || !verifyDispatchQueuePolicy(p, undefined, intent).ok ||
      !["enqueue", "dispatch_now"].includes(p.decisionKind) || !p.stepContract.readOnly ||
      this.#cancelled.has(p.operationId) || view.halted || view.hasUnresolvedRiskHold || this.#admission(p) ||
      view.budgetGeneration !== p.expectedBudgetGeneration || p.stepContract.expectedBudgetGeneration !== p.expectedBudgetGeneration ||
      p.stepContract.operationId !== p.operationId || this.listPendingQueueTickets(p.operationId).length ||
      (a ? a.result || !a.intent.allowQueueMatchedBusy || !isDeepStrictEqual(a.packet, p) : this.#attempts.has(p.dispatchId)) ||
      r?.reservationId !== prev?.reservationId) throw new Error("invalid_enqueue");
    if (r) {
      this.#budget.releaseReservation(p.taskId, p.operationId, r.reservationId, "queue_parked", this.#now());
      if (this.#reservation(p)) throw new Error("queue_release_failed");
    }
    a ??= this.#begin(p, intent);
    a.tickets.push({ dispatchId: p.dispatchId, queueOwner, queueTicket, status: "queued" });
    a.result = snapshotPlainDataStrict({ ...bridgeReceiptBase(p, this.#now()), status: "queued", cause: null, queueOwner, queueTicket });
    this.#invalidate(a);
    return a.result;
  }
  async reReserveOnDequeue(...[input]: Args<"reReserveOnDequeue">): Result<"reReserveOnDequeue"> {
    const { budget, ...raw } = input;
    const q = snapshotPlainDataStrict(raw), a = this.#current(q.operationId), p = q.refreshedDecision;
    const ticket = a?.tickets.find(t => t.queueTicket === q.queueTicket);
    if (!a || a.packet.dispatchId !== q.previousDispatchId || a.violation || !ticket || ticket.status !== "queued" ||
      a.tickets.length !== 1 || a.result?.status !== "queued" || this.#cancelled.has(q.operationId))
      return { ok: false, reason: "ticket_already_consumed_or_not_queued" };
    if (ticket.queueOwner !== q.queueOwner) return { ok: false, reason: "queue_owner_mismatch" };
    if (budget !== this.#budget || !q.hostAuth || !sameAttemptScope(a.packet, p) || !refMatches(p, q.targetRef) ||
      !refMatches(a.packet, q.targetRef) || p.decisionKind !== "dispatch_now" || this.#attempts.has(p.dispatchId) ||
      !verifyRequestedToSelectedAuth(p, q.hostAuth).ok || !verifyDispatchQueuePolicy(p, undefined, a.intent).ok ||
      p.costEstimate.budget1xTokens < p.stepContract.budget1xTokens ||
      !verifyStepAuthorization7Checks(p.stepContract, p.stepContract.approvalGrant, p.stepContract.approvalAttestation,
        q.hostAuth, q.now, p.stepContract.approvalGrant && this.getTrustedStepGrant(p.stepContract.approvalGrant.grantId)).ok)
      return { ok: false, reason: "decision_stale" };
    const r = budget.reserveBudget(p.taskId, p.operationId, "bridge_dispatch", p.dispatchId,
      p.costEstimate.budget1xTokens, p.expectedBudgetGeneration, undefined, q.now);
    if (!r.allowed) return { ok: false, reason: r.reason === "invalid_call_kind" ? "decision_stale" : r.reason };
    a.tickets = [];
    this.#invalidate(a);
    this.#begin(p, a.intent).awaitingDispatch = true;
    return { ok: true, newDispatchId: p.dispatchId, reservationId: r.reservationId, budgetGeneration: r.budgetGeneration };
  }

  async lookupOperation(op: string, dispatch = this.#active.get(op) ?? "", now = this.#now()): Promise<VerifiedOperationLookupResult> {
    const a = this.#attempts.get(dispatch), base = { issuedBy: "operation_store_or_bridge_verifier" as const,
      operationId: op, dispatchId: dispatch, verifiedAt: now, dispatchAdmittedSeq: null, ack: null };
    const delivered = [...this.#attempts.values()].find(t => t.packet.operationId === op && t.result?.nativeDelivered);
    if (delivered) {
      const d = delivered.result!, n = d.nativeDelivered!;
      const ack = { outcomeKind: "transport_ack" as const, transportStatus: "acked" as const, operationId: op,
        dispatchId: d.dispatchId, nativeAccountScopePresent: true, nativeAccountScope: n.accountScope, nativeSessionId: n.sessionId,
        nativeComputerId: n.computerId, nativeEngine: n.engine, nativeTurnId: n.nativeTurnId, deliveryId: n.deliveryId,
        ...(d.lateDeliveredAfterCancel && { lateDeliveredAfterCancel: true }) };
      return d.dispatchId === dispatch ? { ...base, ack, lookupStatus: "delivered_or_active", nativeDeliveryFound: true,
        dispatchAdmittedSeq: d.dispatchAdmittedSeq } : { ...base, ack, lookupStatus: "delivered_on_other_attempt",
        nativeDeliveryFound: false, deliveredDispatchId: d.dispatchId, retryAllowed: false,
        deliveredDispatchAdmittedSeq: d.dispatchAdmittedSeq, nonRetryableCause: "lease_conflict" };
    }
    if (this.#cancelled.has(op)) return { ...base, lookupStatus: "cancelled_or_revoked" };
    if (!a || a.packet.operationId !== op) return { ...base, lookupStatus: "not_found" };
    const admission = this.#admission(a.packet);
    if (admission) return { ...base, lookupStatus: "admitted_pending_verification", dispatchAdmittedSeq: admission.seq };
    if (this.#budget.readonlyView(a.packet.taskId).halted) return { ...base, lookupStatus: "budget_halted" };
    const d = a.result;
    const causes = ["lease_conflict", "session_busy", "session_waiting_user", "computer_offline",
      "engine_unavailable", "unsupported_engine", "delivery_failed", "queue_cancel_unconfirmed"] as const;
    const previousCause = causes.find(c => c === d?.cause);
    if (!previousCause || d?.status !== "target_unavailable" || this.listPendingQueueTickets(op).length)
      return { ...base, lookupStatus: "still_unknown", ...(d?.cause && { nonRetryableCause: d.cause }) };
    const proof = snapshotPlainDataStrict<VerifiedOperationLookupResult>({ ...base, lookupStatus: "verified_undelivered",
      previousStatus: d.status, previousCause, nativeDeliveryFound: false, verificationVersion: ++a.version });
    this.#proofs.set(dispatch, proof);
    return proof;
  }

  async retryUnconfirmedAttempt(...[q]: Args<"retryUnconfirmedAttempt">): Result<"retryUnconfirmedAttempt"> {
    const a = this.#current(q.operationId), p = snapshotPlainDataStrict(q.nextPacket);
    if (!a) return { outcome: "rejected", reason: "operation_not_found" };
    if (q.matterCancelled || this.#cancelled.has(q.operationId)) return { outcome: "rejected", reason: "already_cancelled_or_revoked" };
    if (a.packet.dispatchId !== q.previousDispatchId) return { outcome: "rejected", reason: "previous_dispatch_mismatch" };
    if (this.#attempts.has(p.dispatchId)) return { outcome: "rejected", reason: "same_dispatch_id_forbidden" };
    if (this.#admission(a.packet)) return { outcome: "rejected", reason: "already_admitted_in_ledger" };
    const view = this.#budget.readonlyView(a.packet.taskId);
    if (view.halted) return { outcome: "rejected", reason: "budget_halted_terminal" };
    if (p.decisionKind !== "dispatch_now" || q.budget !== this.#budget || !sameAttemptScope(a.packet, p) || !nonempty(p.dispatchId) ||
      p.expectedBudgetGeneration !== view.budgetGeneration ||
      !verifyDispatchQueuePolicy(p, undefined, a.intent).ok || this.listPendingQueueTickets(q.operationId).length ||
      !q.verificationLookup || !isDeepStrictEqual(this.#proofs.get(q.previousDispatchId), q.verificationLookup))
      return { outcome: "rejected", reason: "unverified_or_still_unknown_delivery" };
    const r = this.#reservation(a.packet);
    if (r) {
      q.budget.releaseReservation(p.taskId, p.operationId, r.reservationId, "refused", Math.max(r.at, this.#now()));
      if (this.#reservation(a.packet)) return { outcome: "rejected", reason: "unverified_or_still_unknown_delivery" };
    }
    this.#invalidate(a);
    this.#begin(p, a.intent).awaitingDispatch = true;
    return { outcome: "retried", activeDispatchId: p.dispatchId, sealedDispatchId: q.previousDispatchId };
  }
  snapshot(): OperationSnapshot {
    return snapshotPlainDataStrict({ active: [...this.#active], attempts: [...this.#attempts.values()], cancelled: [...this.#cancelled] });
  }
  static fromSnapshot(snapshot: OperationSnapshot, budget: TaskBudgetPort, options: OperationStoreOptions = {}) {
    const store = new InMemoryDispatchOperationStore(budget, options);
    const data = snapshotPlainDataStrict(snapshot);
    for (const [op, value] of data.cancelled) store.#cancelled.set(op, value);
    for (const a of data.attempts) {
      if (store.#attempts.has(a.packet.dispatchId) || (a.result && !isValidDeliveryReceiptUnionStruct(a.result)))
        throw new Error("invalid_attempt_snapshot");
      store.#attempts.set(a.packet.dispatchId, { ...a, tickets: [...a.tickets] });
      if (a.tickets.length && (a.violation || a.tickets.some(t => t.status !== "queued"))) store.#hold(a);
    }
    for (const [op, dispatch] of data.active) {
      if (store.#attempts.get(dispatch)?.packet.operationId !== op) throw new Error("invalid_active_dispatch");
      store.#active.set(op, dispatch);
    }
    return store;
  }
}
