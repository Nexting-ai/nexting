import { randomUUID } from "node:crypto";
import { installedSchedulerAgents } from "./scheduler-local.js";
import { createPlanningHost, contradictsForbiddenConstraints } from "./planning-host.js";

import fs from "node:fs";
import path from "node:path";
import type { EgressEngine, EgressProbeDeps, EngineEgress, EngineEgressPolicy } from "../engine-egress.js";
import { probeEngineEgress } from "../engine-egress.js";
import {
  sha256Hex, canonicalJsonStringify, type PlanningPortableTokenReceipt as PortableTokenReceipt, verifyBridgeAdmissionPrecondition, validateStepApprovalGrant7Checks, computePortableUsage1x8x,
  type BudgetOverrideGrant, type ApprovalGrant, type PlanningAuthorizedStepExecutionContractV2 as AuthorizedStepExecutionContractV2, type SchedulerKernelOptions, type PortableRawUsageBreakdown, type StepRunOptions,
  BYOK_ENGINES, byokProviderLabel, isByokEngine, Ledger, sameBillingRoute, SchedulerKernel, Tide,
  type BillingRoute, type ByokStore, type Limits, type QuotaSource, type StepRunHandle, type StepRunner,
} from "../scheduler/index.js";
import { createLocalQuotaSources, createPortableStepRunner, detectOsSandbox, resolveSandboxedCommandEngines, type OsSandboxCapability, type StepRunnerDeps } from "../scheduler-runners/index.js";
import { DispatchQuotaAccounts } from "../scheduler-runners/dispatch-quota.js";
import { isDispatchQuotaEngine } from "../scheduler-runners/types.js";
import { probeSelfHostedEgress } from "./agent-readiness.js";
import { prepareSelfHostedState, readSelfHostedConnection } from "./config.js";
import {
  SCHEDULER_ENGINES,
  type BillingRouteView,
  type SchedulerEngineId,
  gateDocument, gatePreview, reportPreview, type SchedulerInboundPayload,
  type SchedulerSnapshot,
} from "./scheduler-protocol.js";
import { SchedulerToolApprovals } from "./scheduler-tool-approvals.js";

// The scheduler itself, without any transport: the ledger, the quota tide, the
// step runners and the kernel that owns every work order and pledge. The paired
// relay channel and the local control socket are two doors into this one runtime.

type OriginReport = Parameters<NonNullable<SchedulerKernelOptions["reportOnce"]>>[0];
export interface OriginReportSinkPort {
  writeOnce(report: Readonly<OriginReport>): Promise<void>;
  read(originSessionKey: string, reportId: string, expected?: Readonly<OriginReport>): Promise<readonly OriginReport[]>;
}

export type SchedulerRuntimeOptions = {
  /** Only a scheduler host that serves the conversation may enable its durable inbox. */
  schedulerInbox?: boolean;
  reportSink?: OriginReportSinkPort;
  verifyDelivery?: SchedulerKernelOptions["verifyDelivery"];
  externalAction?: { run: StepRunner; verify: NonNullable<SchedulerKernelOptions["verifyExternal"]> };
  originSessionKey?: string;
  planningMode?: "legacy" | "v2";
  verifyUsage?: (receipt: PortableTokenReceipt, dispatchId: string) => boolean;
  verifyBudgetOverride?: (grant: BudgetOverrideGrant) => boolean;
  planning?: SchedulerKernelOptions["planning"];
  issueApproval?: (workId: string, step: AuthorizedStepExecutionContractV2, prior: readonly ApprovalGrant[]) => ApprovalGrant | readonly ApprovalGrant[];
  followUpRequest?: SchedulerKernelOptions["followUpRequest"];
  stopGraceMs?: number;
  configPath?: string;
  stateBaseDir?: string;
  stepRunner?: StepRunner;
  runnerFactory?: (deps: StepRunnerDeps) => StepRunner;
  byok?: ByokStore;
  quotaSources?: Partial<Record<SchedulerEngineId, QuotaSource>>;
  inUse?: () => SchedulerEngineId[];
  now?: () => number;
  limits?: Partial<Limits>;
  allowedRoots?: readonly string[];
  /** A supplied empty list means no launches, including work restored from the ledger. */
  allowedEngines?: readonly SchedulerEngineId[];
  /** OS-native sandbox capability (or lazy detector) for engines without a built-in sandbox. Pass false to disable. */
  osSandbox?: OsSandboxCapability | (() => OsSandboxCapability) | false;
  /** Explicit override for agents permitted to run commands inside a sandbox during scoped steps. */
  commandEngines?: readonly SchedulerEngineId[];
};

export type SchedulerRuntimeHooks = {
  /** Whether someone is there to answer a tool request right now. With nobody to ask, the request is refused at once. */
  canAskForTools: () => boolean;
};

export type SchedulerApproveCommand = Extract<SchedulerInboundPayload, { type: "scheduler_work_approve" }>;
export type SchedulerGateExpectation = { acceptanceDigest?: string; matterRevision?: number; reason?: string; outside?: readonly string[]; scope?: readonly string[]; toolBrief?: string };
/** Proves the approver saw the gate as it stands now; each door checks it its own way. */
export type SchedulerGateCheck = (command: SchedulerApproveCommand, live: SchedulerGateExpectation) => boolean;
export type SchedulerCommandResult = {
  page?: { text: string; offset: number; fullLength: number; digest: string; stepId: string };
  ok: boolean; error?: string; workId?: string };

const EGRESS_ENGINE_BUNDLE_ID: Record<EgressEngine, SchedulerEngineId> = {
  claude: "cc",
  codex: "codex",
  cursor: "cursor",
  grok: "grok",
  kimi: "kimi",
  pi: "pi",
};

function createSiblingEgressProbe(configPath?: string, stateBaseDir?: string) {
  return (engine: EgressEngine, policy: EngineEgressPolicy, deps?: EgressProbeDeps): EngineEgress => {
    if (configPath && stateBaseDir) {
      try {
        const siblingConn = readSelfHostedConnection(configPath, EGRESS_ENGINE_BUNDLE_ID[engine]);
        const siblingState = prepareSelfHostedState(stateBaseDir, siblingConn);
        if (fs.existsSync(siblingState)) {
          return probeSelfHostedEgress(engine, siblingState, target => probeEngineEgress(target, policy, deps));
        }
      } catch {
        // Sibling engine may not be configured in this bundle; fall back to local probe.
      }
    }
    return probeEngineEgress(engine, policy, deps);
  };
}

function projectBillingRoute(engine: SchedulerEngineId, route: BillingRoute): BillingRouteView {
  return route.type === "native"
    ? { engine, label: "Agent’s local account" }
    : { engine, label: byokProviderLabel(route.provider) + " · " + route.name, ...(route.model ? { model: route.model } : {}) };
}

export function schedulerScope(engines?: readonly SchedulerEngineId[]) {
  const allowed = new Set(engines ?? SCHEDULER_ENGINES);
  return {
    permits: (id: SchedulerEngineId) => allowed.has(id),
    check(id: SchedulerEngineId) {
      if (!allowed.has(id)) throw new Error("scheduler_engine_not_enabled");
    },
  };
}

export function createSchedulerRuntime(runtimeDir: string, options: SchedulerRuntimeOptions, hooks: SchedulerRuntimeHooks) {
  const scope = schedulerScope(options.allowedEngines);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const now = options.now ?? Date.now;

  const probeEgressImpl = createSiblingEgressProbe(options.configPath, options.stateBaseDir);
  const ledger = new Ledger(path.join(runtimeDir, "ledger.jsonl"));
  const { originSessionKey } = options;
  const reportSink = options.reportSink;
  // The durable report.pending event is the local outbox. Only the origin store can confirm delivery.
  const inbox = options.schedulerInbox && options.planningMode === "v2";
  const byok = options.byok;
  const byokDirectory = path.join(runtimeDir, "byok-runs");
  const dispatchAccounts = new DispatchQuotaAccounts(ledger, engine => {
    if (stopped || options.quotaSources) return;
    tide.invalidateAccount(engine);
    notify();
  });
  const sources = options.quotaSources ?? createLocalQuotaSources({ now, byok, probeEgressImpl, dispatchContexts: engine => dispatchAccounts.contexts(engine) });
  const quotaSources = Object.fromEntries(SCHEDULER_ENGINES.filter(scope.permits).map(id => [id, sources[id]]));
  const tide = new Tide(ledger, quotaSources, now);
  let stopped = false;
  const toolApprovals = new SchedulerToolApprovals(notify);
  const runnerFactory = options.runnerFactory ?? createPortableStepRunner;
  const osSandbox: OsSandboxCapability | null =
    options.osSandbox === false
      ? null
      : typeof options.osSandbox === "function"
        ? options.osSandbox()
        : options.osSandbox !== undefined
          ? options.osSandbox
          : options.stepRunner
            ? null
            : detectOsSandbox();
  const sandboxedCommandEngines = options.commandEngines
    ?? (osSandbox?.available && osSandbox.enforcesFilesystemWrite
      ? resolveSandboxedCommandEngines(osSandbox)
      : resolveSandboxedCommandEngines(null));
  const activeRuns = new Set<StepRunHandle>();
  let lingerError: Error | null = null;
  // Production runners use host-side planning. Custom legacy runners can still serve their original work protocol.
  const installed = !options.runnerFactory && !options.stepRunner && options.planningMode === "v2"
    ? new Set(installedSchedulerAgents(scope.permits).filter(a => a.installed).map(a => a.id)) : undefined;
  const engines = SCHEDULER_ENGINES.filter(scope.permits);
  const scoped = options.allowedEngines ? {
    engines, canPlan: engines.some(engine => !installed ||
      (installed.has(engine) && (engine === "cc" || engine === "codex"))),
  } : undefined;
  function nativeReading(receipt: PortableTokenReceipt, dispatchId: string) {
    const rows = ledger.all();
    const confirmed = rows.find(e => e.type === "send.confirmed" && e.dispatchId === dispatchId &&
      e.receiptId === receipt.receiptId && e.operationId === receipt.operationId && e.engine === receipt.engine &&
      e.nativeSessionId === receipt.nativeSessionId);
    if (!confirmed || receipt.engine === "deterministic_rule") return;
    const readings = rows.filter(e => e.type === "send.native_usage" && e.dispatchId === dispatchId &&
      e.operationId === receipt.operationId && e.engine === receipt.engine && e.nativeSessionId === confirmed.nativeSessionId &&
      e.nativeTurnId === confirmed.nativeTurnId && e.taskId === receipt.taskId);
    if (readings.length !== 1) return;
    const rawUsage = readings[0].rawUsage as PortableRawUsageBreakdown;
    const nativeUsageRef = sha256Hex(canonicalJsonStringify([dispatchId, receipt.operationId, receipt.engine,
      receipt.nativeSessionId, confirmed.nativeTurnId, rawUsage]));
    const { usageIncomplete, ...base } = receipt;
    return { ...base, rawUsage, nativeUsageRef, tokens: computePortableUsage1x8x(receipt.engine, rawUsage).budget1x };
  }
  const consumingGrants = new Set<BudgetOverrideGrant>();
  const local = !options.planning && options.planningMode === "v2" ? createPlanningHost(ledger, now, grant =>
    options.verifyBudgetOverride?.(grant) === true || consumingGrants.has(grant),
    engine => {
      const row = tide.view(true).find(v => v.engine === engine);
      const authStatus = !scope.permits(engine) || installed && (!installed.has(engine) || !["cc", "codex"].includes(engine)) ? "down"
        : /oauth|authentication|unauthorized/i.test(row?.error ?? "") ? "oauth_expired"
        : row?.exhaustedUntil && row.exhaustedUntil > now() ? "rate_limited" : "ok";
      return { engine, healthy: authStatus === "ok", authStatus };
    },
    work => kernel.livePledges().filter(p => p.workId !== work.id && p.cwd === work.workdir && p.touch?.length)
      .map(p => ({ pledgeId: kernel.ownsPledge(p.id, kernel.workOrigin(work.id)) ? p.id : "其他任务", holderStepId: p.workId ?? p.id, expiresAt: p.by ?? null, lockedPaths: p.touch! })), !!options.externalAction, () => kernel.prefs,
    (receipt, dispatchId) => {
      const confirmed = ledger.all().find(e => e.type === "send.confirmed" && e.dispatchId === dispatchId);
      return (!confirmed || (confirmed.nativeSessionId === receipt.nativeSessionId && confirmed.engine === receipt.engine &&
        confirmed.receiptId === receipt.receiptId && confirmed.operationId === receipt.operationId)) &&
        (options.verifyUsage ? options.verifyUsage(receipt, dispatchId) === true :
          !!receipt.nativeUsageRef && canonicalJsonStringify(nativeReading(receipt, dispatchId) ?? null) === canonicalJsonStringify(receipt));
    }, nativeReading) : undefined;
  const planning = options.planning ?? local?.planning;
  const issueApproval = options.issueApproval ?? local?.issueApproval;
  const followUpRequest = options.followUpRequest ?? local?.followUpRequest;
  const busy = new Set<SchedulerEngineId>();
  const issued = new Map<string, string>();
  const pending = new Map<string, { workId: string; receipt: PortableTokenReceipt }>();
  for (const event of ledger.all()) {
    if (event.type === "approval.issued") for (const grant of event.grants as ApprovalGrant[])
      issued.set(grant.grantId, canonicalJsonStringify([event.workId, grant]));
    if (event.type === "send.settling") {
      const receipt = event.receipt as PortableTokenReceipt;
      pending.set(receipt.receiptId, { workId: String(event.workId), receipt });
    }
    if (event.type === "send.settled") pending.delete(String(event.receiptId));
  }

  function reconcile(workId: string, receipt: PortableTokenReceipt, owner = kernel) {
    const work = owner.works.get(workId);
    const context = local ? { taskId: workId, budget: local.budget } : work && planning?.(work)?.context;
    if (!work || !context || context.taskId !== receipt.taskId) throw Error("settlement_context_missing");
    const result = context.budget.settleBudget(receipt);
    if (!result || result.settledAs === "rejected_unreserved_or_unadmitted_post_halt") throw Error("settlement_rejected");
    ledger.append("send.settled", { receiptId: receipt.receiptId, ...result }, now());
    pending.delete(receipt.receiptId);
    owner.reconcilePendingSend(workId, receipt.receiptId.replace(/-receipt$/, ""));
    return result;
  }

  function prepareSend(run: StepRunOptions, signal: AbortSignal) {
    const pre = run.admissionPrecondition;
    if (!pre && !planning) return;
    const work = run.execution && kernel.works.get(run.execution.workId);
    const host = work && planning?.(work);
    if (!pre || !work || !host || !run.beforeSend || !work.executionPlan) throw Error("missing_bridge_authority");
    const { budget, taskId } = host.context;
    const { accountScope, defaultComputerId: computerId } = host.context.hostAuth;
    const step = pre.step;
    const operation = step.operationId;
    const dispatchId = run.dispatchId;
    if (!dispatchId) throw Error("missing_dispatch_id");
    const estimate = Math.ceil(run.prompt.length / 3) + 600;
    const check = () => {
      const live = planning?.(work)?.context;
      const idle = !busy.has(run.engine) && !options.inUse?.().includes(run.engine);
      const stepRecord = work.steps.find(s => s.id === step.stepId);
      if (!live || live.taskId !== taskId || live.budget !== budget || signal.aborted || stopped || stepRecord?.status !== "run"
        || live.hostAuth.accountScope !== accountScope || live.hostAuth.defaultComputerId !== pre.computerId
        || run.execution?.stepId !== step.stepId || step.pinnedEngine !== run.engine || step.workspaceDir !== run.cwd
        || work.executionPlan?.steps.find(s => s.stepId === step.stepId) !== step
        || !!run.readOnly !== step.readOnly || (!step.readOnly && JSON.stringify(run.scope) !== JSON.stringify(step.touchScope))
        || contradictsForbiddenConstraints(step.forbiddenActions, step.kind === "external" ? step.act : "",
          step.readOnly || step.kind === "external" ? [] : step.touchScope, step.acceptanceCriteria)
        || !verifyBridgeAdmissionPrecondition(pre, live.hostAuth, now(), idle)
        || (step.approvalGrant && (issued.get(step.approvalGrant.grantId) !== canonicalJsonStringify([work.id, step.approvalGrant])
          || !validateStepApprovalGrant7Checks(step, step.approvalGrant, live.hostAuth, now()))))
        throw Error("bridge_admission_denied");
      const view = budget.readonlyView(taskId);
      if (view.halted || view.usedTokens + view.reservedTokens > (view.budgetGeneration > 1 ? view.maxTokens : work.executionPlan.stopConditions.maxBudgetTokens))
        throw Error("budget_exceeded");
      return view;
    };
    if ([...pending.values()].some(item => item.receipt.taskId === taskId)) throw Error("pending_settlement");
    const view = check();
    if (view.budgetGeneration === 1 && work.executionPlan.stopConditions.maxBudgetTokens < view.maxTokens &&
        view.usedTokens + view.reservedTokens + estimate > work.executionPlan.stopConditions.maxBudgetTokens)
      throw Error(view.usedTokens + estimate > work.executionPlan.stopConditions.maxBudgetTokens ? "budget_exceeded" : "awaiting_parallel_reservation");
    const reservation = budget.reserveBudget(taskId, operation, estimate);
    if (!reservation.allowed) {
      const current = budget.readonlyView(taskId);
      if (reservation.reason === "budget_exceeded" && !current.halted && current.reservedTokens > 0 &&
          current.usedTokens + estimate <= current.maxTokens && estimate > current.remainingTokens)
        throw Error("awaiting_parallel_reservation");
      throw Error(reservation.reason);
    }
    const { reservationId, budgetGeneration } = reservation;
    let seq: number | null = null, released = false;
    const release = () => {
      if (released) return;
      budget.releaseReservation(taskId, operation, reservationId, "refused");
      released = true;
    };
    signal.addEventListener("abort", () => { if (seq === null) release(); }, { once: true });
    const beforeSend = () => {
      if (released || seq !== null) throw Error("duplicate_send");
      try {
        check();
        const admission = budget.admitBridgeSend(taskId, operation, dispatchId, reservationId, budgetGeneration);
        if (!admission.admitted) throw Error(admission.reason);
        check();
        seq = admission.dispatchAdmittedSeq;
        busy.add(run.engine);
        run.beforeSend!();
      } catch (error) {
        if (seq !== null) busy.delete(run.engine);
        seq = null;
        release();
        throw error;
      }
    };
    const finish = (result?: Awaited<StepRunHandle["done"]>) => {
      if (seq === null) {
        release();
        if (result?.kind === "done") throw Error("runner_omitted_admission");
        return;
      }
      if (result?.kind === "error" && result.rejectedBeforeTurn === "oauth_expired" &&
          !result.nativeTurnId && !result.usage && !result.usageIncomplete) {
        ledger.append("send.auth_rejected", { dispatchId, operationId: operation, engine: run.engine }, now());
        onLaunchFailure();
        return;
      }
      busy.delete(run.engine);
      const usage = result && "usage" in result && result.usage;
      const rawUsage: PortableRawUsageBreakdown | null = usage ? {
        uncachedInput: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output,
        reasoningIncludedInOutput: true, dedupStrategy: "message_or_turn_delta",
      } : null;
      let tokens: number | null = null;
      try { if (rawUsage) tokens = computePortableUsage1x8x(run.engine, rawUsage).budget1x; }
      catch { ledger.append("send.invalid_usage", { dispatchId, rawUsage }, now()); }
      const receipt: PortableTokenReceipt = {
        taskId, operationId: operation, receiptId: dispatchId + "-receipt", stepId: step.stepId, participantId: step.participantId,
        reservationId, budgetGeneration, dispatchAdmittedSeq: seq, engine: run.engine,
        category: step.role === "reviewer" ? "verification" : "execution",
        phaseTag: step.role === "reviewer" ? "review" : work.reworkTicket ? "rework" : "dispatch",
        nativeUsageRef: null, nativeSessionId: result && "nativeSessionId" in result ? result.nativeSessionId ?? null : null,
        rawUsage, tokens,
        ...(tokens === null || (result && "usageIncomplete" in result && result.usageIncomplete) ? { usageIncomplete: true } : {}), at: now(),
      };
      ledger.append("send.settling", { workId: work.id, receipt }, now());
      pending.set(receipt.receiptId, { workId: work.id, receipt });
      const nativeTurnId = result?.kind === "done" ? result.nativeTurnId : undefined;
      const deliveryId = result?.kind === "done" ? result.deliveryId ?? randomUUID() : undefined;
      try {
        if (rawUsage && tokens === null && result?.kind === "done") throw Error("settlement_not_active");
        if (result?.kind === "done") {
          if (!result.nativeSessionId?.trim()) throw Error("missing_native_session");
          if (!deliveryId?.trim() || !nativeTurnId?.trim() || ledger.all().some(e => e.type === "send.confirmed" &&
              (e.deliveryId === deliveryId || (e.accountScope === accountScope && e.computerId === computerId && e.engine === run.engine &&
              e.nativeSessionId === result.nativeSessionId && e.nativeTurnId === nativeTurnId)))) throw Error("missing_or_duplicate_native_turn");
          ledger.append("send.confirmed", { accountScope, computerId, deliveryId, nativeTurnId, nativeSessionId: result.nativeSessionId,
            dispatchId, operationId: operation, engine: run.engine, receiptId: receipt.receiptId }, now());
        }
      } finally { reconcile(work.id, receipt); }
      if (result?.kind === "done") {
        if (receipt.usageIncomplete && local) {
          const corrected = resolveNative(receipt, dispatchId);
          if (corrected) {
            const { usageIncomplete, ...complete } = result;
            return { ...complete, nativeTurnId, deliveryId, usage: { input: corrected.uncachedInput,
              cacheRead: corrected.cacheRead, cacheWrite: corrected.cacheWrite, output: corrected.output } };
          }
        }
        return { ...result, nativeTurnId, deliveryId };
      }
    };
    const onLaunchFailure = () => {
      if (seq === null) return;
      busy.delete(run.engine);
      seq = null;
      release();
      run.onLaunchFailure?.();
    };
    const onNativeUsage: NonNullable<StepRunOptions["onNativeUsage"]> = (nativeSessionId, nativeTurnId, usage) => {
      if (seq === null || !nativeSessionId.trim() || !nativeTurnId.trim()) return;
      const rawUsage: PortableRawUsageBreakdown = { uncachedInput: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        output: usage.output, reasoningIncludedInOutput: true, dedupStrategy: "message_or_turn_delta" };
      computePortableUsage1x8x(run.engine, rawUsage);
      ledger.append("send.native_usage", { taskId, dispatchId, operationId: operation, engine: run.engine,
        nativeSessionId, nativeTurnId, rawUsage }, now());
    };
    return { beforeSend, finish, onLaunchFailure, onNativeUsage };
  }
  const trackedRunner: StepRunner = (runOpts, onEvent) => {
    scope.check(runOpts.engine);
    const lifetime = new AbortController();
    const execution = runOpts.execution;
    const account = runOpts.billing?.type !== "byok" && isDispatchQuotaEngine(runOpts.engine)
      ? dispatchAccounts.begin(runOpts.engine, runOpts.cwd) : undefined;
    const baseRunner = options.stepRunner ?? runnerFactory({
      ...(byok ? { byok: { store: byok, directory: byokDirectory } } : {}),
      ...(osSandbox ? { osSandbox } : options.osSandbox === false ? { osSandbox: false as const } : {}),
      probeEgressImpl, allowedScratchRoot: path.join(runtimeDir, "scratch"), allowedRoots: options.allowedRoots,
      observeQuotaModels: account?.observe,
      requestToolApproval: (tool, signal) => {
        if (!hooks.canAskForTools() || stopped || !execution || tool.engine !== runOpts.engine) return Promise.resolve(false);
        const step = kernel.works.get(execution.workId)?.steps.find(s => s.id === execution.stepId);
        if (step?.status !== "run" || step.engine !== tool.engine) return Promise.resolve(false);
        return toolApprovals.request(execution.workId, execution.stepId, tool, AbortSignal.any([signal, lifetime.signal]));
      },
    });
    let run: StepRunHandle;
    let send: ReturnType<typeof prepareSend>;
    try {
      send = prepareSend(runOpts, lifetime.signal);
      const runner = runOpts.admissionPrecondition?.step.kind === "external" ? options.externalAction?.run : baseRunner;
      if (!runner) throw Error("missing_external_action");
      run = runner(send ? { ...runOpts, beforeSend: send.beforeSend, onNativeUsage: send.onNativeUsage, onLaunchFailure: send.onLaunchFailure } : runOpts, onEvent);
    } catch (error) {
      account?.finish();
      lifetime.abort();
      if (send) send.finish();
      return { stop() {}, done: Promise.resolve({ kind: "error" as const, text: String(error) }) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandon!: (result: Awaited<StepRunHandle["done"]>) => void;
    const timeout = new Promise<Awaited<StepRunHandle["done"]>>(resolve => { abandon = resolve; });
    const completion = run.done.then(result => {
      return send?.finish(result) ?? result;
    }, error => {
      send?.finish();
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      lifetime.abort();
      account?.finish();
      queueMicrotask(() => kernel.tick());
    });
    const handle = { stop() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      timer = setTimeout(() => {
        lingerError = new Error("process_group_linger");
        abandon({ kind: "error", text: lingerError.message });
      }, options.stopGraceMs ?? 5000);
      try { run.stop(); } catch { /* keep target occupied until completion or quarantine */ }
    }, done: Promise.race([completion, timeout]) };
    activeRuns.add(handle);
    void handle.done.then(
      ev => {
        if (ev.kind === "error" && ev.text.includes("process_group_linger")) lingerError = new Error(ev.text);
        if (stopped || (ev.kind !== "done" && ev.kind !== "limit" && !("usage" in ev && ev.usage))) return;
        const sameAccount = () => !stopped && (!runOpts.billing ||
          (isByokEngine(runOpts.engine) && sameBillingRoute(runOpts.billing, kernel.currentBillingRoutes()[runOpts.engine])));
        if (!sameAccount()) return;
        void tide.refreshAfterResult(runOpts.engine, sameAccount).then(notify, () => {});
        notify();
      },
      err => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("process_group_linger")) lingerError = new Error(msg);
      },
    ).finally(() => activeRuns.delete(handle));
    return handle;
  };

  function checkOrigin(report: OriginReport) {
    const key = report.originSessionKey;
    if (!key?.trim() || key.length > 200 || (originSessionKey && key !== originSessionKey)) throw Error("origin_mismatch");
    if (!local) return;
    const work = [...kernel.works.values()].find(w => w.executionPlan?.matterId === report.matterId &&
      w.executionPlan.matterRevision === report.matterRevision);
    const created = work && ledger.all().find(e => e.type === "work.created" && e.id === work.id);
    if (created?.originSessionKey !== key) throw Error("origin_mismatch");
  }

  const kernel: SchedulerKernel = new SchedulerKernel(ledger, tide, {
    root: runtimeDir,
    originSessionKey, requireReportSink: !!inbox, requireOrigin: !!inbox || !!(local && reportSink), beforeReconcile: owner => retryPendingSettlements(owner),
    verifyDelivery: options.verifyDelivery,
    run: trackedRunner,
    planning, followUpRequest, deferredSend: true,
    verifyExternal: options.externalAction?.verify,
    readReport: reportSink ? async report => {
      checkOrigin(report);
      const messages = await reportSink!.read(report.originSessionKey, report.reportId, report);
      return { written: messages.length === 1 && canonicalJsonStringify(messages[0]) === canonicalJsonStringify(report),
        actualMessageCountForReportId: messages.length };
    } : undefined,
    reportOnce: reportSink ? async report => {
      const sink = reportSink!;
      checkOrigin(report);
      const read = () => sink.read(report.originSessionKey, report.reportId, report);
      let messages = await read();
      if (!messages.length) {
        if (stopped || ![...kernel.works.values()].some(work => work.status !== "cancelled" &&
            work.executionPlan?.matterId === report.matterId && work.executionPlan.matterRevision === report.matterRevision))
          throw Error("stale_report");
        await sink.writeOnce(Object.freeze({ ...report }));
        messages = await read();
      }
      return { written: messages.length === 1 && canonicalJsonStringify(messages[0]) === canonicalJsonStringify(report),
        actualMessageCountForReportId: messages.length };
    } : undefined,
    verifyIssued: (work, grant) => issued.get(grant.grantId) === canonicalJsonStringify([work.id, grant]),
    commandEngines: sandboxedCommandEngines.filter(scope.permits),
    ...(byok ? { billingRoutes: () => byok.billingRoutes() } : {}),
    inUse: () => [...busy, ...(options.inUse?.() ?? [])],
    occupied: () => [...busy],
    now,
    limits: options.limits,
    allowedRoots: options.allowedRoots,
  });
  function resolveNative(receipt: PortableTokenReceipt, dispatchId: string) {
    try {
      const reading = nativeReading(receipt, dispatchId);
      if (!local || !reading) return;
      local.budget.resolveIncompleteReceipt(reading);
      return reading.rawUsage;
    } catch { return; } // Keep the original unknown reading until it can be verified.
  }

  function reconcileIncompleteUsage(owner = kernel, workId?: string) {
    if (!local) return;
    for (const work of owner.works.values()) {
      if (workId && work.id !== workId) continue;
      for (const event of local.budget.listEvents(work.id)) {
        if (event.type !== "budget.receipt" || !event.usageIncomplete) continue;
        const { type, seq, admittedPostHaltLateSettlement, ...receipt } = event;
        const dispatchId = receipt.receiptId.replace(/-receipt$/, "");
        if (resolveNative(receipt, dispatchId)) owner.reconcilePendingSend(work.id, dispatchId);
      }
    }
  }
  function retryPendingSettlements(owner = kernel) {
    for (const { workId, receipt } of pending.values()) {
      try { reconcile(workId, receipt, owner); } catch { /* persisted until the host can settle */ }
    }
    reconcileIncompleteUsage(owner);
    return pending.size;
  }
  const unsubscribeKernel = kernel.onChange(notify);

  function buildSnapshot(conversation?: string, workId?: string, workOffset?: number, full = false): SchedulerSnapshot {
    const core = kernel.snapshot();
    const current = kernel.currentBillingRoutes();
    const visible = (id: string) => (!workId || workId === id) &&
      (conversation === undefined || kernel.ownsWork(id, conversation));
    const works = core.works.filter(w => visible(w.id)).map(({ billing, billingPause, reviewPlanFirst, lockedOwner, executionPlan, plannerReceipts, structured, reworkTicket, report, ...view }) => {
      const work = kernel.works.get(view.id)!;
      const recovery = kernel.billingRecovery(work, current);
      const challenge = kernel.reviewChallenge(work.id);
      const budget = executionPlan && local?.planning(work).context.budget.readonlyView(work.id);
      const pendingBudgetRequest = executionPlan && budget?.halted && !view.executionUsageIncomplete && !view.pendingOperations?.length && !budget.reservedTokens &&
        view.status === "failed" && view.error?.includes("budget_exceeded") ? {
          planId: executionPlan.planId, matterRevision: executionPlan.matterRevision,
          challengeDigest: sha256Hex(canonicalJsonStringify([kernel.workOrigin(work.id), work.id, executionPlan.planId,
            executionPlan.matterRevision, budget.maxTokens, budget.budgetGeneration])),
          oldMaxTokens: budget.maxTokens, budgetGeneration: budget.budgetGeneration,
          suggestedNewMaxTokens: Math.max(budget.maxTokens, budget.usedTokens) + Math.max(10000, Math.ceil(budget.maxTokens / 2)),
        } : undefined;
      const focused = new Set([view.planner?.engine, view.owner]);
      for (const step of view.steps) {
        if (step.status === "run" || step.status === "queued") focused.add(step.engine ?? step.proposed);
      }
      const billingRoutes = [...focused].flatMap(engine => {
        const route = engine && kernel.billingRouteFor(work, engine);
        return engine && route ? [projectBillingRoute(engine, route)] : [];
      });
      return {
        ...view,
        ...(view.error === "report_pending" && { pendingReportId: pendingOrigin(view.id)?.reportId }),
        ...(budget && { budgetGeneration: budget.budgetGeneration, budget: budget.maxTokens, pendingBudgetRequest }),
        ...(executionPlan ? { matterId: executionPlan.matterId, matterRevision: executionPlan.matterRevision,
          clarificationQuestions: executionPlan.clarificationQuestions ? [...executionPlan.clarificationQuestions] : undefined } : {}),
        ...(report ? reportPreview({ report }) : {}),
        ...(executionPlan?.topology === "awaiting_user_confirmation" && view.order ? {
          order: { ...view.order, scope: [...(executionPlan.steps.find(s => s.requiresConfirmBeforeSideEffect && !s.cancelledInRevision && !s.approvalGrant)?.touchScope ?? [])] },
        } : {}),
        steps: [...view.steps, ...(challenge ? [{ id: "attest-" + challenge.stepId, i: view.steps.length, kind: "gate" as const,
          size: "S" as const, status: "you" as const, act: "请独立核对交付、复核判断和证据", brief: challenge.brief,
          acceptance: "", inputs: [], check: undefined }] : [])].map(step => {
          const frozen = executionPlan?.steps.find(s => s.stepId === step.id);
          if (executionPlan?.topology === "awaiting_user_confirmation" && frozen && frozen === executionPlan.steps.find(s => !s.cancelledInRevision && s.requiresConfirmBeforeSideEffect && !s.approvalGrant))
            return { ...step, act: frozen.act, brief: frozen.brief, status: "you" as const, reason: "scope" as const };
          if (!step.check) return step;
          const { pass, problems, asks } = step.check;
          return { ...step, check: { pass, problems, ...(asks ? { asks } : {}) } };
        }),
        ...(billingRoutes.length ? { billingRoutes } : {}),
        ...(recovery ? { billingRecovery: {
          engine: recovery.engine, phase: recovery.phase, code: recovery.code, canRetry: recovery.canRetry,
          ...(recovery.stepId ? {
            stepId: recovery.stepId,
            act: view.steps.find(step => step.id === recovery.stepId)?.act.slice(0, 160),
          } : {}),
          ...(recovery.original ? { original: projectBillingRoute(recovery.engine, recovery.original) } : {}),
          ...(recovery.replacement ? { replacement: {
            route: projectBillingRoute(recovery.engine, recovery.replacement.route),
            confirmation: recovery.replacement.confirmation,
          } } : {}),
        } } : {}),
      };
    });
    return {
      version: 1,
      now: now(),
      mode: core.mode,
      ...(scoped && { scope: scoped }),
      prefs: core.prefs,
      picked: core.picked.filter(scope.permits),
      down: core.down,
      works: toolApprovals.project(works).map(work => ({ ...work, steps: work.steps.map(step =>
        step.status === "you" ? { ...step, ...gatePreview(step, work, Infinity, full ? Infinity : 4096) } : step) })),
      ...(workOffset !== undefined && { workIndex: { offset: workOffset, total: works.length,
        ids: works.slice(workOffset, workOffset + 200).map(w => w.id) } }),
      pledges: core.pledges.filter(p => (!p.workId || visible(p.workId)) && (conversation === undefined || kernel.ownsPledge(p.id, conversation))),
      keep: core.keep,
      ...(Object.keys(core.agentFacts).length ? { agentFacts: core.agentFacts } : {}),
      tide: tide.view().filter(row => scope.permits(row.engine)).map(row => {
        if (!byok || !isByokEngine(row.engine)) return row;
        const withoutReading = {
          ...row, plan: undefined, balances: undefined, windows: [], sourceAt: null, observedAt: null,
          holds: [], retryAt: null, exhaustedUntil: null, freshness: "unknown" as const,
        };
        const route = current[row.engine];
        if (!route) return { ...withoutReading, provider: undefined, error: "byok_state_unavailable" };
        if (route.type === "native") return row.sourceMode === "byok"
          ? { ...withoutReading, sourceMode: undefined, provider: undefined, error: "account_changed" } : row;
        const hasReading = !route.missing && tide.accountScope(row.engine) === route.scope;
        return {
          ...(hasReading ? row : { ...withoutReading, error: route.missing ? "byok_key_missing" : "account_changed" }),
          sourceMode: "byok" as const,
          provider: byokProviderLabel(route.provider) + " · " + route.name,
        };
      }),
      nextRise: tide.nextRise(),
    };
  }

  function pendingOrigin(workId: string): OriginReport | undefined {
    const work = kernel.works.get(workId);
    if (work?.error !== "report_pending" || !work.executionPlan) return;
    const { matterId, matterRevision } = work.executionPlan;
    const row = ledger.all().find(e => e.type === "report.pending" && e.workId === workId &&
      e.matterId === matterId && e.matterRevision === matterRevision);
    if (row && typeof row.text === "string" && typeof row.originSessionKey === "string" && typeof row.reportId === "string")
      return { originSessionKey: row.originSessionKey, reportId: row.reportId, matterId, matterRevision, text: row.text };
  }

  function page(workId: string, stepId: string, digest: string, text: string, offset: number, limit: number): SchedulerCommandResult {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 16384) return { ok: false, error: "invalid_range" };
    return { ok: true, workId, page: { stepId, digest, text: text.slice(offset, offset + limit), offset, fullLength: text.length } };
  }

  // These issuers belong to the interactive host. Neither is exposed as a local command.
  type Decision = "allow" | "deny";
  const interactive = Symbol("paired interaction");
  const confirmations = new Map<string, { binding: string; expires: number; grant?: BudgetOverrideGrant }>();
  function issue(binding: string, grant?: BudgetOverrideGrant) {
    const token = randomUUID();
    for (const [id, proof] of confirmations) if (proof.expires <= now()) confirmations.delete(id);
    confirmations.set(token, { binding, expires: now() + 60000, grant });
    return token;
  }
  function consume(token: unknown, binding: string) {
    const proof = typeof token === "string" && confirmations.get(token);
    if (!proof || proof.binding !== binding || proof.expires <= now()) throw Error("missing_user_confirmation");
    confirmations.delete(String(token));
    ledger.append("interaction.consumed", { binding, confirmationId: sha256Hex(String(token)) }, now());
    return proof;
  }
  function gateBinding(workId: string, stepId: string, decision: Decision, digest: string) {
    return canonicalJsonStringify(["step", kernel.workOrigin(workId) ?? null, workId, stepId, decision, digest]);
  }
  function issueInteractiveConfirmation(workId: string, stepId: string, decision: Decision, digest: string) {
    const live = buildSnapshot(undefined, workId).works[0]?.steps.find(s => s.status === "you" && s.id === stepId);
    if (!digest || live?.acceptanceDigest !== digest) throw Error("stale_gate");
    return issue(gateBinding(workId, stepId, decision, digest));
  }
  function budgetBinding(workId: string, oldMax: number, nextMax: number, generation: number, decision: Decision) {
    const work = kernel.works.get(workId);
    const auth = work && local?.planning(work).context.hostAuth;
    return canonicalJsonStringify(["budget", kernel.workOrigin(workId) ?? null, workId, work?.executionPlan?.planId ?? null,
      auth?.userId ?? null, auth?.accountScope ?? null, oldMax, nextMax, generation, decision]);
  }
  function issueInteractiveBudgetConfirmation(workId: string, oldMaxTokens: number, newMaxTokens: number,
      generation: number, decision: Decision = "allow") {
    const work = kernel.works.get(workId);
    const ctx = work && local?.planning(work).context;
    const view = ctx?.budget.readonlyView(workId);
    if (!ctx || !view?.halted || view.maxTokens !== oldMaxTokens || view.budgetGeneration !== generation ||
        !Number.isSafeInteger(newMaxTokens) || newMaxTokens <= oldMaxTokens) throw Error("stale_budget");
    const grant: BudgetOverrideGrant = Object.freeze({ grantKind: "budget_override", taskId: workId, accountScope: ctx.hostAuth.accountScope,
      approvedByUserId: ctx.hostAuth.userId, hostAuthAssertionRef: randomUUID(), grantId: randomUUID(), budgetGeneration: generation,
      oldMaxTokens, newMaxTokens, grantedBy: "user", grantedAt: now(), expiresAt: now() + 60000 });
    const binding = budgetBinding(workId, oldMaxTokens, newMaxTokens, generation, decision);
    ledger.append("budget.interaction", { binding, grant }, now());
    return issue(binding, grant);
  }
  function approveLocalBudget(workId: string, requestId: string, oldMaxTokens: number, newMaxTokens: number, generation: number, token?: unknown) {
    const work = kernel.works.get(workId);
    const context = work && local?.planning(work).context;
    if (!context || !work?.executionPlan || !requestId.trim()) throw Error("unknown_budget");
    const binding = budgetBinding(workId, oldMaxTokens, newMaxTokens, generation, "allow");
    if (typeof token !== "string" || confirmations.get(token)?.binding !== binding) throw Error("missing_user_confirmation");
    if (!kernel.canRetryBudget(workId)) throw Error("budget_retry_unavailable");
    const { grant } = consume(token, binding);
    if (!grant) throw Error("missing_user_confirmation");
    consumingGrants.add(grant);
    let result;
    try { result = context.budget.approveBudgetResume(workId, grant, context.hostAuth, now()); }
    finally { consumingGrants.delete(grant); }
    const failed = work.steps.find(s => s.status === "failed" && s.error?.includes("budget_exceeded"));
    if (result.resumed) kernel.syncBudget(workId);
    if (result.resumed && (!failed || !kernel.retry(workId, failed.id))) return { ...result, resumed: false, reason: "budget_retry_unavailable" };
    return result;
  }

  async function executeCommand(cmd: SchedulerInboundPayload, gateCheck: SchedulerGateCheck, token?: unknown): Promise<SchedulerCommandResult> {
    switch (cmd.type) {
      case "scheduler_usage_recheck": {
        reconcileIncompleteUsage(kernel, cmd.workId);
        const work = kernel.works.get(cmd.workId);
        const unknown = local?.budget.listEvents(cmd.workId).some(e => e.type === "budget.receipt" && e.usageIncomplete);
        return work && !unknown && !work.executionUsageIncomplete && !work.pendingOperations?.length ? { ok: true, workId: work.id } : { ok: false, error: "usage_unverified" };
      }
      case "scheduler_origin_result": return { ok: false, error: "channel_only" };
      case "scheduler_get_snapshot":
        return { ok: true };
      case "scheduler_read_acceptance": {
        const work = buildSnapshot(undefined, cmd.workId, undefined, true).works[0];
        const gate = work?.steps.find(s => s.id === cmd.stepId && s.status === "you");
        if (!work || !gate || !gate.acceptanceDigest || gate.acceptanceDigest !== cmd.acceptanceDigest)
          return { ok: false, error: "stale_acceptance" };
        return page(cmd.workId, gate.id, gate.acceptanceDigest, gate.reason === "accept" ? gate.brief : gateDocument(gate, work), cmd.offset, cmd.limit);
      }
      case "scheduler_poll_origin_report": {
        const report = kernel.works.get(cmd.workId)?.report ?? pendingOrigin(cmd.workId);
        if (!report || report.originSessionKey !== cmd.originSessionKey || report.reportId !== cmd.reportId)
          return { ok: false, error: "origin_mismatch" };
        checkOrigin(report);
        return page(cmd.workId, report.reportId, sha256Hex(report.text), report.text, cmd.offset, cmd.limit);
      }
      case "scheduler_work_create": {
        if (scoped && !scoped.canPlan) return { ok: false, error: "scheduler_planner_disabled" };
        if (cmd.prefer?.some(id => !scope.permits(id))) return { ok: false, error: "scheduler_engine_not_enabled" };
        try {
          const work = await kernel.create(
            cmd.text,
            cmd.cwd,
            cmd.prefer,
            { budget: cmd.budget, originSessionKey: cmd.originSessionKey, request: { id: cmd.requestId, digest: sha256Hex(canonicalJsonStringify(cmd)) } },
          );
          return { ok: true, workId: work.id };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "work_create_failed" };
        }
      }
      case "scheduler_work_go": {
        const work = kernel.works.get(cmd.workId);
        if (!work) return { ok: false, error: "work_not_found", workId: cmd.workId };
        if (work.go) return { ok: false, error: "work_already_started", workId: cmd.workId };
        const started = kernel.go(cmd.workId);
        return started ? { ok: true, workId: cmd.workId } : { ok: false, error: `work_not_planned:${work.status}`, workId: cmd.workId };
      }
      case "scheduler_review_attest": {
        if (token !== interactive) return { ok: false, error: "interactive_only" };
        const challenge = kernel.reviewChallenge(cmd.workId);
        const work = buildSnapshot(undefined, cmd.workId).works[0];
        const gate = work?.steps.find(s => s.id === cmd.stepId);
        if (!challenge || cmd.stepId !== "attest-" + challenge.stepId || !gate?.acceptanceDigest ||
            cmd.expectedAcceptanceDigest !== gate.acceptanceDigest || cmd.expectedMatterRevision !== challenge.matterRevision ||
            !gateCheck({ ...cmd, type: "scheduler_work_approve", decision: cmd.decision ?? "allow" },
              { acceptanceDigest: gate.acceptanceDigest, matterRevision: challenge.matterRevision, scope: work.order?.scope }))
          return { ok: false, error: "stale_review" };
        if (cmd.decision === "deny") { kernel.cancel(cmd.workId); return { ok: true, workId: cmd.workId }; }
        return { ok: await kernel.attestReview(cmd.workId, challenge), workId: cmd.workId };
      }
      case "scheduler_work_approve": {
        if (cmd.decision !== "allow" && cmd.decision !== "deny") return { ok: false, error: "invalid_decision" };
        const digest = sha256Hex(canonicalJsonStringify(cmd));
        const priorResult = ledger.all().find(e => e.type === "approval.accepted" && e.workId === cmd.workId && e.originSessionKey === kernel.workOrigin(cmd.workId) && e.requestId === cmd.requestId);
        if (priorResult && token !== interactive) return { ok: false, error: "missing_user_confirmation" };
        if (priorResult) return priorResult.digest === digest ? { ok: true, workId: cmd.workId } : { ok: false, error: "approval_replay_mismatch" };
        const work = kernel.works.get(cmd.workId);
        const liveGate = buildSnapshot(undefined, cmd.workId).works[0]?.steps.find(s => s.status === "you" && s.id === cmd.stepId);
        if (token !== interactive && (!liveGate || typeof token !== "string")) return { ok: false, error: "missing_user_confirmation" };
        const check = (expected: SchedulerGateExpectation) => {
          if (!liveGate?.acceptanceDigest || (token !== interactive && (cmd.expectedAcceptanceDigest !== liveGate.acceptanceDigest ||
              cmd.expectedMatterRevision !== liveGate.matterRevision)) || !gateCheck(cmd, { ...expected, acceptanceDigest: liveGate.acceptanceDigest,
              matterRevision: liveGate.matterRevision })) return false;
          const proof = token === interactive ? issueInteractiveConfirmation(cmd.workId, cmd.stepId, cmd.decision, liveGate.acceptanceDigest) : token;
          consume(proof, gateBinding(cmd.workId, cmd.stepId, cmd.decision, liveGate.acceptanceDigest));
          return true;
        };
        try {
          if (work?.status === "waiting_you" && work.executionPlan?.topology === "awaiting_user_confirmation") {
            const step = work.executionPlan.steps.find(s => s.stepId === cmd.stepId && !s.cancelledInRevision);
            if (!step || step !== work.executionPlan.steps.find(s => !s.cancelledInRevision && s.requiresConfirmBeforeSideEffect && !s.approvalGrant) || !check({ reason: "scope", scope: step.touchScope }))
              return { ok: false, error: "approval_snapshot_stale_or_truncated" };
            if (cmd.decision === "deny") {
              kernel.cancel(work.id);
              return { ok: true, workId: work.id };
            }
            if (cmd.decision !== "allow" || !issueApproval) return { ok: false, error: "missing_user_approval" };
            try {
              const prior = work.executionPlan.steps.flatMap(s => !s.cancelledInRevision && s.approvalGrant ? [s.approvalGrant] : []);
              const signed = issueApproval(work.id, step, prior);
              const grants: readonly ApprovalGrant[] = Array.isArray(signed) ? signed : [signed as ApprovalGrant];
              if (!grants.some(g => g.operationId === step.operationId) || grants.some(g =>
                  issued.has(g.grantId) || (g.operationId !== step.operationId && !prior.some(old => old.operationId === g.operationId))))
                throw Error("invalid_approval_batch");
              ledger.append("approval.issued", { workId: work.id, grants }, now());
              for (const g of grants) issued.set(g.grantId, canonicalJsonStringify([work.id, g]));
              kernel.resumeApproved(work.id, signed);
              ledger.append("approval.accepted", { workId: cmd.workId, originSessionKey: kernel.workOrigin(cmd.workId), requestId: cmd.requestId, digest }, now());
              return { ok: true, workId: work.id };
            } catch { return { ok: false, error: "invalid_user_approval" }; }
          }
          const pending = toolApprovals.get(cmd.workId, cmd.stepId);
          if (pending) {
            const live = work?.steps.find(step => step.id === pending.stepId);
            if (live?.status !== "run" || !check({ scope: work?.order?.scope, toolBrief: pending.brief })) {
              return { ok: false, error: "approval_snapshot_stale_or_truncated", workId: cmd.workId };
            }
            pending.finish(cmd.decision === "allow");
            return { ok: true, workId: cmd.workId };
          }
          const gate = work?.steps.find(s => s.id === cmd.stepId);
          if (!work || work.status !== "waiting_you" || !gate || gate.status !== "you") {
            return { ok: false, error: "step_not_waiting_approval", workId: cmd.workId };
          }
          if ((gate.reason === "accept" && (!gate.acceptanceDigest || cmd.expectedAcceptanceDigest !== gate.acceptanceDigest ||
              gate.matterRevision !== work.executionPlan?.matterRevision || cmd.expectedMatterRevision !== gate.matterRevision)) ||
              !check({ reason: gate.reason, outside: gate.outside, scope: work.order?.scope,
                acceptanceDigest: gate.acceptanceDigest, matterRevision: gate.matterRevision })) {
            return { ok: false, error: "approval_snapshot_stale_or_truncated", workId: cmd.workId };
          }
          // Reject only the gate the client actually saw. A denied task gate ends the work.
          if (cmd.decision === "deny") {
            toolApprovals.cancel(cmd.workId);
            kernel.cancel(cmd.workId);
            return { ok: true, workId: cmd.workId };
          }
          const approved = kernel.approve(cmd.workId, cmd.stepId, cmd.expectedAcceptanceDigest);
          return approved ? { ok: true, workId: cmd.workId } : { ok: false, error: "step_not_waiting_approval", workId: cmd.workId };
        } catch { return { ok: false, error: "missing_user_confirmation" }; }
      }
      case "scheduler_budget_approve": {
        const { workId, requestId, oldMaxTokens, newMaxTokens, budgetGeneration, decision } = cmd;
        const pending = buildSnapshot().works.find(w => w.id === workId)?.pendingBudgetRequest;
        if (!pending || oldMaxTokens !== pending.oldMaxTokens || budgetGeneration !== pending.budgetGeneration ||
            ((token === interactive || cmd.expectedPlanId || cmd.expectedMatterRevision || cmd.expectedChallengeDigest) &&
              (cmd.expectedPlanId !== pending.planId || cmd.expectedMatterRevision !== pending.matterRevision ||
               cmd.expectedChallengeDigest !== pending.challengeDigest)))
          return { ok: false, error: "stale_budget" };
        try {
          if (decision === "allow" && !kernel.canRetryBudget(workId)) return { ok: false, error: "budget_retry_unavailable" };
          const proof = token === interactive
            ? issueInteractiveBudgetConfirmation(workId, oldMaxTokens, newMaxTokens, budgetGeneration, decision) : token;
          if (decision === "deny") {
            consume(proof, budgetBinding(workId, oldMaxTokens, newMaxTokens, budgetGeneration, decision));
            kernel.cancel(workId);
            return { ok: true, workId };
          }
          if (decision === "allow" && approveLocalBudget(workId, requestId, oldMaxTokens, newMaxTokens, budgetGeneration, proof).resumed)
            return { ok: true, workId };
        } catch { return { ok: false, error: "missing_user_confirmation" }; }
        return { ok: false, error: "invalid_budget_approval" };
      }
      case "scheduler_report_recheck":
      case "scheduler_work_retry": {
        if (cmd.type === "scheduler_report_recheck" || kernel.works.get(cmd.workId)?.error === "report_pending")
          return await kernel.recheckReport(cmd.workId) ? { ok: true, workId: cmd.workId } : { ok: false, error: "report_pending" };
        if (!kernel.works.has(cmd.workId)) return { ok: false, error: "work_not_found", workId: cmd.workId };
        const retried = kernel.retry(cmd.workId, cmd.stepId, cmd.billingConfirmation);
        const reason = cmd.billingConfirmation || kernel.works.get(cmd.workId)?.billingPause
          ? "billing_choice_changed" : "step_not_retryable";
        return retried ? { ok: true, workId: cmd.workId } : { ok: false, error: reason, workId: cmd.workId };
      }
      case "scheduler_review_recheck": {
        if (!kernel.works.has(cmd.workId)) return { ok: false, error: "work_not_found", workId: cmd.workId };
        const rechecked = await kernel.recheckReview(cmd.workId, cmd.stepId);
        return rechecked ? { ok: true, workId: cmd.workId } : { ok: false, error: "review_not_queued", workId: cmd.workId };
      }
      case "scheduler_work_cancel": {
        if (!kernel.works.has(cmd.workId)) return { ok: false, error: "work_not_found", workId: cmd.workId };
        toolApprovals.cancel(cmd.workId);
        kernel.cancel(cmd.workId);
        return { ok: true, workId: cmd.workId };
      }
      case "scheduler_work_rate": {
        const work = kernel.works.get(cmd.workId);
        if (!work) return { ok: false, error: "work_not_found", workId: cmd.workId };
        if (!work.owner) return { ok: false, error: "work_has_no_owner", workId: cmd.workId };
        kernel.rateDispatch(cmd.workId, cmd.rating, cmd.want);
        return { ok: true, workId: cmd.workId };
      }
      case "scheduler_work_give": {
        const work = kernel.works.get(cmd.workId);
        if (!work) return { ok: false, error: "work_not_found", workId: cmd.workId };
        if (work.status === "cancelled") return { ok: false, error: "work_cancelled", workId: cmd.workId };
        if (work.executionPlan) return { ok: false, error: "revision_required", workId: cmd.workId };
        if (work.owner === cmd.to) return { ok: false, error: "work_already_theirs", workId: cmd.workId };
        try {
          if (work.status !== "done") toolApprovals.cancel(cmd.workId);
          const next = await kernel.changeOwner(cmd.workId, cmd.to);
          return next ? { ok: true, workId: next.id } : { ok: false, error: "work_give_failed", workId: cmd.workId };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "work_give_failed", workId: cmd.workId };
        }
      }
      case "scheduler_work_verdict": {
        const work = kernel.works.get(cmd.workId);
        if (!work || work.status !== "done") return { ok: false, error: "work_not_done", workId: cmd.workId };
        kernel.verdict(cmd.workId, cmd.verdict);
        return { ok: true, workId: cmd.workId };
      }
      case "scheduler_work_followup": {
        const current = kernel.works.get(cmd.workId)?.executionPlan;
        const digest = sha256Hex(canonicalJsonStringify(cmd));
        const old = ledger.all().find(e => e.type === "work.planned" && e.id === cmd.workId && e.originSessionKey === kernel.workOrigin(cmd.workId) && e.followupId === cmd.requestId);
        if (old) return old.followupDigest === digest ? { ok: true, workId: cmd.workId } : { ok: false, error: "followup_replay_mismatch" };
        if (current && (current.matterId !== cmd.matterId || current.matterRevision !== cmd.matterRevision))
          return { ok: false, error: "stale_matter" };
        const accepted = kernel.followUp(cmd.workId, cmd.text, { id: cmd.requestId, digest });
        return accepted ? { ok: true, workId: cmd.workId } : { ok: false, error: "followup_rejected", workId: cmd.workId };
      }
      case "scheduler_set_mode":
        kernel.setMode(cmd.mode);
        return { ok: true };
      case "scheduler_set_prefs":
        kernel.setPrefs({
          ...(cmd.order ? { order: cmd.order } : {}),
          ...(cmd.off ? { off: cmd.off } : {}),
        });
        return { ok: true };
      case "scheduler_set_picked":
        if (cmd.picked.some(id => !scope.permits(id))) return { ok: false, error: "scheduler_engine_not_enabled" };
        kernel.setPicked(cmd.picked);
        return { ok: true };
      case "scheduler_tide_refresh": {
        const targets = (cmd.engines?.length ? cmd.engines : SCHEDULER_ENGINES).filter(scope.permits);
        tide.clearBackoff();
        await Promise.all(targets.map(engine => tide.refresh(engine, true)));
        kernel.tick();
        return { ok: true };
      }
      case "scheduler_pledge_make": {
        const res = kernel.makePledge({
          originSessionKey: cmd.originSessionKey ?? originSessionKey,
          who: cmd.who,
          make: cmd.make,
          minutes: cmd.minutes,
          cwd: cmd.cwd ?? "",
          touch: cmd.touch,
          given: cmd.given,
        });
        return "error" in res ? { ok: false, error: res.error } : { ok: true };
      }
      case "scheduler_pledge_revise": {
        const res = kernel.revisePledge(cmd.pledgeId, {
          why: cmd.why,
          minutes: cmd.minutes,
          make: cmd.make,
          touch: cmd.touch,
          given: cmd.given,
        });
        return "error" in res ? { ok: false, error: res.error } : { ok: true };
      }
      case "scheduler_pledge_keep": {
        const res = kernel.keepPledge(cmd.pledgeId);
        return "error" in res ? { ok: false, error: res.error } : { ok: true };
      }
      case "scheduler_pledge_drop": {
        const res = kernel.dropPledge(cmd.pledgeId, cmd.why);
        return "error" in res ? { ok: false, error: res.error } : { ok: true };
      }
    }
  }

  let lastBilling = kernel.currentBillingRoutes();
  const stopWatchingByok = byok?.watch(() => {
    if (stopped) return;
    const current = kernel.currentBillingRoutes();
    const changed = BYOK_ENGINES.filter(engine => {
      const before = lastBilling[engine];
      const after = current[engine];
      return (before !== undefined || after !== undefined) && !sameBillingRoute(before, after);
    });
    lastBilling = current;
    if (!changed.length) return;
    for (const engine of changed) tide.invalidateAccount(engine);
    notify();
    void Promise.all(changed.map(engine => tide.recheckAccount(engine)))
      .then(() => { if (!stopped) notify(); }).catch(() => {});
  });

  void tide.confirmCachedAccounts().then(notify, () => {});

  return {
    kernel,
    tide,
    toolApprovals,
    osSandbox,
    sandboxedCommandEngines,
    buildSnapshot,
    retryPendingSettlements,
    resolveIncompleteReceipt(receipt: PortableTokenReceipt) {
      if (!local) throw Error("local_budget_unavailable");
      const result = local.budget.resolveIncompleteReceipt(receipt);
      kernel.reconcilePendingSend(receipt.taskId, result.dispatchId);
      notify();
      return result;
    },
    approveLocalBudget,
    approveBudgetResume(workId: string, grant: BudgetOverrideGrant) {
      const work = kernel.works.get(workId);
      const ctx = work && planning?.(work)?.context;
      if (!ctx) throw Error("unknown_budget");
      const result = ctx.budget.approveBudgetResume(ctx.taskId, grant, ctx.hostAuth, now());
      if (result.resumed) kernel.syncBudget(workId);
      return result;
    },
    executeCommand,
    issueInteractiveConfirmation,
    issueInteractiveBudgetConfirmation,
    executeInteractiveCommand: (cmd: SchedulerInboundPayload, check: SchedulerGateCheck) => executeCommand(cmd, check, interactive),
    /** Fires after anything a snapshot would show has changed. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async stop(): Promise<void> {
      stopped = true;
      stopWatchingByok?.();
      unsubscribeKernel();
      listeners.clear();
      toolApprovals.cancel();
      const pendingRuns = [...activeRuns];
      for (const run of pendingRuns) run.stop();
      activeRuns.clear();
      const [kernelOutcome, ...runOutcomes] = await Promise.allSettled([
        kernel.shutdown(),
        ...pendingRuns.map(run => run.done),
      ]);
      if (kernelOutcome.status === "rejected") {
        throw kernelOutcome.reason instanceof Error ? kernelOutcome.reason : new Error(String(kernelOutcome.reason));
      }
      for (const r of runOutcomes) {
        if (r.status === "rejected") {
          throw r.reason instanceof Error ? r.reason : new Error(String(r.reason));
        }
        if (r.value.kind === "error" && r.value.text.includes("process_group_linger")) {
          throw new Error(r.value.text);
        }
      }
      if (lingerError) throw lingerError;
    },
  };
}

export type SchedulerRuntime = ReturnType<typeof createSchedulerRuntime>;
