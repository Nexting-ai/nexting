import { followUsage, localReserve } from "./usage-updates.js";
import { installedSchedulerAgents, schedulerAgentInstalled } from "./scheduler-local.js";
import { localPiAvailable } from "../scheduler-runners/local-pi.js";
import { EGRESS_FOR_ENGINE } from "../scheduler-runners/cli-runner.js";
import fs from "node:fs";
import path from "node:path";
import type { EgressEngine, EgressProbeDeps, EngineEgress, EngineEgressPolicy } from "../engine-egress.js";
import { dispatchEgress, probeEngineEgress } from "../engine-egress.js";
import {
  activeLocalSession, observeSessions, budgetProposal, workDispatch, type BudgetProposal, BYOK_ENGINES, byokProviderLabel, isByokEngine, Ledger, sameBillingRoute, SchedulerKernel, Tide,
  type BillingRoute, type ByokStore, type Limits, type QuotaSource, type StepRunHandle, type StepRunner,
} from "../scheduler/index.js";
import { createLocalQuotaSources, createPortableStepRunner, type StepRunnerDeps } from "../scheduler-runners/index.js";
import { DispatchQuotaAccounts } from "../scheduler-runners/dispatch-quota.js";
import { isDispatchQuotaEngine } from "../scheduler-runners/types.js";
import { probeSelfHostedEgress } from "./agent-readiness.js";
import { prepareSelfHostedState, readSelfHostedConnection } from "./config.js";
import {
  SCHEDULER_ENGINES,
  type BillingRouteView,
  type SchedulerEngineId,
  type SchedulerInboundPayload,
  type SchedulerSnapshot,
} from "./scheduler-protocol.js";
import { SchedulerToolApprovals } from "./scheduler-tool-approvals.js";

// The scheduler itself, without any transport: the ledger, the quota tide, the
// step runners and the kernel that owns every work order and pledge. The paired
// relay channel and the local control socket are two doors into this one runtime.

export type SchedulerRuntimeOptions = {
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
};

export type SchedulerRuntimeHooks = {
  /** Whether someone is there to answer a tool request right now. With nobody to ask, the request is refused at once. */
  canAskForTools: () => boolean;
};

export type SchedulerApproveCommand = Extract<SchedulerInboundPayload, { type: "scheduler_work_approve" }>;
export type SchedulerGateExpectation = { budget?: BudgetProposal; reason?: string; outside?: readonly string[]; scope?: readonly string[]; toolBrief?: string };
/** Proves the approver saw the gate as it stands now; each door checks it its own way. */
export type SchedulerGateCheck = (command: SchedulerApproveCommand, live: SchedulerGateExpectation) => boolean;
export type SchedulerCommandResult = { ok: boolean; error?: string; workId?: string };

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

export function createSchedulerRuntime(runtimeDir: string, options: SchedulerRuntimeOptions, hooks: SchedulerRuntimeHooks) {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const now = options.now ?? Date.now;

  const probeEgressImpl = createSiblingEgressProbe(options.configPath, options.stateBaseDir);
  const ledger = new Ledger(path.join(runtimeDir, "ledger.jsonl"));
  const byok = options.byok;
  const byokDirectory = path.join(runtimeDir, "byok-runs");
  const dispatchAccounts = new DispatchQuotaAccounts(ledger, engine => {
    if (stopped || options.quotaSources) return;
    tide.invalidateAccount(engine);
    notify();
  });
  const quotaSources = options.quotaSources ?? createLocalQuotaSources({ now, byok, codexDesktopLogin: true, probeEgressImpl, dispatchContexts: engine => dispatchAccounts.contexts(engine) });
  const tide = new Tide(ledger, quotaSources, now);
  let stopped = false;
  const toolApprovals = new SchedulerToolApprovals(notify);
  const runnerFactory = options.runnerFactory ?? createPortableStepRunner;
  const activeRuns = new Set<StepRunHandle>();
  let lingerError: Error | null = null;
  const trackedRunner: StepRunner = (runOpts, onEvent) => {
    const lifetime = new AbortController();
    const execution = runOpts.execution;
    const account = runOpts.billing?.type !== "byok" && isDispatchQuotaEngine(runOpts.engine)
      ? dispatchAccounts.begin(runOpts.engine, runOpts.cwd) : undefined;
    const baseRunner = options.stepRunner ?? runnerFactory({
      ...(byok ? { byok: { store: byok, directory: byokDirectory } } : {}),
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
    try { run = baseRunner(runOpts, onEvent); }
    catch (error) {
      account?.finish();
      throw error;
    }
    const handle = { stop() { lifetime.abort(); run.stop(); }, done: run.done.finally(() => {
      lifetime.abort();
      account?.finish();
    }) };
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

  const reserve = options.inUse || options.stepRunner || options.runnerFactory ? undefined
    : localReserve(async () => {
      const report = await observeSessions({ activeOnly: true });
      return report.engines.filter(row => activeLocalSession(row)).map(row => row.engine);
    }, now);
  const prepareDispatch = async () => {
    await reserve?.prepare();
    if (stopped) throw new Error("scheduler_stopped");
  };
  // An isolated direct turn can pin Pi to its native loopback profile.
  // This only checks configuration. Never contact or start the model here.
  function directRoute(id: SchedulerEngineId) {
    if (id !== "pi" || options.stepRunner || options.runnerFactory || !localPiAvailable()) return;
    try { return byok?.selection("pi") ? undefined : "pi_loopback" as const; }
    catch { return "billing_unknown" as const; }
  }

  // A single allocation can visit the same candidate more than once.
  // Share probes only inside this synchronous turn. The real runner probes again.
  const blockers = new Map<SchedulerEngineId, "not_installed" | "network_exit_required" | undefined>();
  function executionBlocker(id: SchedulerEngineId, direct?: boolean) {
    if (direct) {
      const route = directRoute(id);
      if (route === "pi_loopback") return;
      if (route === "billing_unknown") return "network_exit_required" as const;
    }
    if (blockers.has(id)) return blockers.get(id);
    if (!blockers.size) queueMicrotask(() => blockers.clear());
    const reason = !schedulerAgentInstalled(id) ? "not_installed"
      : routeReady(id) === false ? "network_exit_required" : undefined;
    blockers.set(id, reason);
    return reason;
  }
  const kernel = new SchedulerKernel(ledger, tide, {
    root: runtimeDir,
    run: trackedRunner,
    ...(byok ? { billingRoutes: () => byok.billingRoutes() } : {}),
    inUse: options.inUse ?? reserve?.current,
    executionBlocker: options.stepRunner || options.runnerFactory ? undefined : executionBlocker,
    now,
    limits: options.limits,
    allowedRoots: options.allowedRoots,
  });
  const unsubscribeKernel = kernel.onChange(notify);

  const usage = followUsage(tide, id => !kernel.prefs.off.includes(id), now, notify, options.quotaSources ? null : undefined);
  function routeReady(id: SchedulerEngineId): boolean | undefined {
    const target = EGRESS_FOR_ENGINE[id];
    if (!target) return undefined;
    try { return dispatchEgress(probeEgressImpl(target, {}), process.env).ok; }
    catch { return false; }
  }

  function buildSnapshot(options: { localDetails?: boolean } = {}): SchedulerSnapshot {
    const core = kernel.snapshot();
    const current = kernel.currentBillingRoutes();
    const works = core.works.map(({ billing, billingPause, reviewPlanFirst, strictOwner, direct, usageBreakdown, ...view }) => {
      const work = kernel.works.get(view.id)!;
      const recovery = kernel.billingRecovery(work, current);
      const focused = new Set([view.planner?.engine, view.owner]);
      for (const step of view.steps) {
        if (step.status === "run" || step.status === "queued") focused.add(step.engine ?? step.proposed);
      }
      const billingRoutes = [...focused].flatMap(engine => {
        const route = engine && kernel.billingRouteFor(work, engine);
        return engine && route ? [projectBillingRoute(engine, route)] : [];
      });
      // Paired clients validate the v1 wire shape strictly. Local MCP
      // details must never invalidate an entire paired board on older clients.
      const dispatch = workDispatch(work);
      const { strictOwner: _, direct: __, ...pairedDispatch } = dispatch;
      return {
        ...view,
        ...(options.localDetails ? { strictOwner, direct, usageBreakdown } : {}),
        dispatch: options.localDetails ? dispatch : pairedDispatch,
        steps: view.steps.map(step => {
          if (step.reason !== "budget" || step.status !== "you") return step;
          const proposal = budgetProposal(work, step.id);
          return proposal ? { ...step, budgetProposal: proposal } : step;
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
      supportsUsageUpdates: true,
      now: now(),
      mode: core.mode,
      prefs: core.prefs,
      picked: core.picked,
      down: core.down,
      works: toolApprovals.project(works),
      pledges: core.pledges,
      keep: core.keep,
      ...(Object.keys(core.agentFacts).length ? { agentFacts: core.agentFacts } : {}),
      tide: tide.view().map(row => {
        if (!byok || !isByokEngine(row.engine)) return row;
        const withoutReading = {
          ...row, accountState: "unverified" as const, subscriptionState: "unknown" as const,
          subscriptionIssue: undefined, accountRef: undefined, identitySource: undefined, planTier: undefined, billingModel: undefined,
          plan: undefined, planSource: undefined, usageSource: undefined, subscriptionStatus: undefined,
          purchaseChannel: undefined, autoRenew: undefined, renewsAt: undefined, lastAttemptAt: undefined, balances: undefined, windows: [], sourceAt: null, observedAt: null,
          holds: [], retryAt: null, exhaustedUntil: null, freshness: "unknown" as const,
        };
        const route = current[row.engine];
        if (!route) return { ...withoutReading, provider: undefined, error: "byok_state_unavailable" };
        if (route.type === "native") return row.sourceMode === "byok" && !tide.hasNativeAccount(row.engine)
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

  async function executeCommand(cmd: SchedulerInboundPayload, gateCheck: SchedulerGateCheck): Promise<SchedulerCommandResult> {
    if (reserve && ["scheduler_work_create", "scheduler_work_go", "scheduler_work_give",
      "scheduler_work_followup", "scheduler_work_retry", "scheduler_review_recheck"].includes(cmd.type)) {
      await prepareDispatch();
    }
    switch (cmd.type) {
      case "scheduler_get_snapshot":
        if (cmd.followUsage) {
          await tide.verifyAccounts();
          const ids = options.quotaSources ? tide.ids() : installedSchedulerAgents().filter(row => row.installed).map(row => row.id);
          usage.add(ids, true);
        }
        return { ok: true };
      case "scheduler_work_create": {
        try {
          const work = await kernel.create(
            cmd.text,
            cmd.cwd,
            cmd.prefer,
            cmd.budget !== undefined ? { budget: cmd.budget } : {},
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
      case "scheduler_work_approve": {
        const work = kernel.works.get(cmd.workId);
        const pending = toolApprovals.get(cmd.workId, cmd.stepId);
        if (pending) {
          const live = work?.steps.find(step => step.id === pending.stepId);
          if (live?.status !== "run" || !gateCheck(cmd, { scope: work?.order?.scope, toolBrief: pending.brief })) {
            return { ok: false, error: "approval_snapshot_stale_or_truncated", workId: cmd.workId };
          }
          pending.finish(cmd.decision !== "deny");
          return { ok: true, workId: cmd.workId };
        }
        const gate = work?.steps.find(s => s.id === cmd.stepId);
        if (!work || work.status !== "waiting_you" || !gate || gate.status !== "you") {
          return { ok: false, error: "step_not_waiting_approval", workId: cmd.workId };
        }
        const budget = budgetProposal(work, gate.id);
        if (gate.reason === "budget" && !budget && cmd.decision !== "deny") {
          return { ok: false, error: "budget_limit_reached", workId: cmd.workId };
        }
        if (!gateCheck(cmd, { budget, reason: gate.reason, outside: gate.outside, scope: work.order?.scope })) {
          return { ok: false, error: "approval_snapshot_stale_or_truncated", workId: cmd.workId };
        }
        // Reject only the gate the client actually saw. A denied task gate ends the work.
        if (cmd.decision === "deny") {
          toolApprovals.cancel(cmd.workId);
          kernel.cancel(cmd.workId);
          return { ok: true, workId: cmd.workId };
        }
        const approved = kernel.approve(cmd.workId, cmd.stepId);
        return approved ? { ok: true, workId: cmd.workId } : { ok: false, error: "step_not_waiting_approval", workId: cmd.workId };
      }
      case "scheduler_work_retry": {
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
        if (work.owner === cmd.to) return { ok: false, error: "work_already_theirs", workId: cmd.workId };
        try {
          const next = await kernel.changeOwner(cmd.workId, cmd.to);
          if (next && work.status !== "done") toolApprovals.cancel(cmd.workId);
          if (!next && work.budget !== undefined && (work.used ?? 0) >= work.budget) {
            return { ok: false, error: "budget_limit_reached", workId: cmd.workId };
          }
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
        const accepted = kernel.followUp(cmd.workId, cmd.text);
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
        kernel.setPicked(cmd.picked);
        return { ok: true };
      case "scheduler_tide_refresh": {
        const targets = [...new Set(cmd.engines?.length ? cmd.engines : SCHEDULER_ENGINES)]
          .filter(engine => !kernel.prefs.off.includes(engine));
        usage.add(targets);
        tide.clearBackoff(targets);
        await Promise.all(targets.map(async engine => {
          await tide.refresh(engine, true, true);
          if (!stopped) notify();
        }));
        kernel.tick();
        return { ok: true };
      }
      case "scheduler_pledge_make": {
        const res = kernel.makePledge({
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
    buildSnapshot,
    executeCommand,
    prepareDispatch,
    routeReady,
    directRoute,
    watchUsage: usage.add,
    /** Fires after anything a snapshot would show has changed. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async stop(): Promise<void> {
      stopped = true;
      usage.stop();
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
