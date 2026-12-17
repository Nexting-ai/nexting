import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskBudgetController } from "../budget.js";
import { computeCodexBillingTokens, type CodexShadowAdvice, type CodexShadowSummary } from "../codex-shadow.js";
import { DispatchDecisionEngine, type CodexRoutingPolicy, type DeliveryOutcome, type DeliveryTarget, type DispatchAction } from "../dispatch.js";
import { tokens as weightedTokens } from "../scheduler/kernel.js";
import type { SchedulerEngineId, Usage } from "../scheduler/types.js";
import { SessionSnapshotStore, type SessionSnapshotReader } from "../snapshot.js";
import { registerTestSessions } from "../test-registry.js";
import { loadRunArtifacts, type BenchRawUsage, type ExecutionOutcome, type HumanInterventionKind } from "./artifacts.js";
import { isRealBenchEngine, type RealEngineCapabilities } from "./drivers/index.js";
import { getRealEngineCapabilities, probeRealCliVersions } from "./real-adapter.js";
import { RunRecorder } from "./recorder.js";
import { checkRedLines, type RedLineResult } from "./redlines.js";
import { formatBenchPreflight, preflightBenchRun, readGitHeadSha, ReplicaManager } from "./replica.js";
import {
  ALL_BENCH_MODES, DEFAULT_BENCH_TASK_MAX_TOKENS, TURN_END_BRIEF_ESTIMATE, effectiveBenchAccount, estimateBenchRun,
  type BenchMode, type BenchRunEstimate, type BenchTask, type BenchTaskCategory, type BenchTaskSet,
} from "./tasks.js";
import { runTaskVerification, type BenchVerificationResult } from "./verify.js";

type BenchUsage = {
  usage: Usage | null;
  usageIncomplete?: true;
  /** Non-negative net charge after correcting a prior partial cache classification. */
  netTokens?: number;
};

export type BenchExecution = BenchUsage & {
  outcome: ExecutionOutcome;
  /** Only presence is retained, never the reply text. */
  hasReply?: boolean;
  /** Engine / computer that actually ran the turn, when it differs from what was dispatched (red line 3 catches it). */
  engine?: SchedulerEngineId; computerId?: string;
  /** Native model name observed for this turn (e.g. gpt-6.2-sol), fed into SessionCard for Codex shadow advice. */
  model?: string;
  /** Session context size after the turn and files it touched; fed back into Next's session snapshot. */
  contextTokens?: number; touchedFiles?: readonly string[];
  /** Tokens the vendor itself reports for this turn (native transcript usage); compared with the ledger by red line 5. */
  vendorTokens?: number;
  rawUsage?: BenchRawUsage;
  /** True when the native session log on disk confirms the dispatched prompt landed. */
  nativeDeliveryVerified?: boolean;
  /** Human interventions required during execution (approvals, failures, etc.). */
  interventions?: readonly { kind: HumanInterventionKind; detail: string }[];
};

export type BenchBriefResult = BenchUsage & {
  /** Only a proven pre-launch refusal may release the hold without usage. */
  executed?: boolean;
  briefText: string | null;
  vendorTokens?: number;
  rawUsage?: BenchRawUsage;
};

/**
 * What runs a dispatched task. `deliver` hands the decorated prompt to a native session (opening one for `open_new`) and
 * must name the session that received it; `execute` waits for that session's terminal outcome. Implementations must only
 * open fresh sessions or resume sessions opened earlier in the same run — never a user's own sessions.
 */
export interface BenchEngineAdapter {
  readonly accountScope?: string | null;
  readonly name: string;
  readonly engines: readonly SchedulerEngineId[];
  /** Computer new sessions open on. */
  readonly computerId: string;
  /** True when sessions are real native sessions; their ids and workspaces are then added to the test registry. */
  readonly createsNativeSessions: boolean;
  deliver(target: DeliveryTarget & { mode: BenchMode; task: BenchTask; workspaceDir?: string }): DeliveryOutcome | Promise<DeliveryOutcome>;
  execute(input: {
    mode: BenchMode; task: BenchTask; workspaceDir: string; dispatchId: string; sessionId: string; engine: SchedulerEngineId;
    computerId: string | null; action: DispatchAction; decoratedPrompt: string;
  }): Promise<BenchExecution>;
  /** Optional read-only end-of-turn hot summary call for auto-brief benchmarking (booked under scheduler category). */
  generateTurnEndBrief?(input: {
    mode: BenchMode; task: BenchTask;
    sessionId: string; engine: SchedulerEngineId; workspaceDir: string; computerId: string | null; prompt: string;
  }): Promise<BenchBriefResult | null>;
  /** Whether the adapter supports resuming prior sessions for `engine` in `next` mode (defaults to true). */
  supportsResume?(engine: SchedulerEngineId, sessionId?: string): boolean;
  /** Optional teardown hook called after a benchmark run finishes to clean up temporary isolated state. */
  cleanup?(): void | Promise<void>;
}

export type BenchTaskResult = {
  taskId: string; category?: BenchTaskCategory; dispatchId: string; dispatchStatus: string; action: DispatchAction;
  engine: SchedulerEngineId; sessionId: string | null; status: "completed" | "failed" | "not_dispatched";
  tokens: number; humanInterventions: number; reason: string;
  costReconciled?: boolean; executed?: boolean; route?: "legacy_last_session" | "open_new";
  verified?: boolean; verificationSummary?: string; nativeDeliveryVerified?: boolean;
  dispatchMatchStatus?: "N/A"; dispatchMatched?: boolean; diffStat?: string;
  actualBillingTokens?: number | null;
  shadowAdvice?: CodexShadowAdvice | null;
  briefGenerationTokens?: number;
  briefGenerationBillingTokens?: number;
  inheritedBriefGenerationTokens?: number;
};

export type BenchTokenBreakdown = { execution: number; scheduler: number; verification: number };

export function summarizeVerificationRates(tasks: readonly {
  delivered: boolean; executed: boolean; verified?: boolean; costReconciled?: boolean;
}[]) {
  const rate = (key: keyof typeof tasks[number]) => tasks.length ? tasks.filter(t => t[key] === true).length / tasks.length : null;
  return { deliveredRate: rate("delivered"), executedRate: rate("executed"), verifiedRate: rate("verified"),
    costReconciledRate: rate("costReconciled"), unknown: {
      verification: tasks.filter(t => t.verified === undefined).length,
      cost: tasks.filter(t => t.costReconciled === undefined).length,
    } };
}

export type BenchModeScore = {
  mode: BenchMode; runDir: string; taskCount: number;
  totalTokens: number; avgTokensPerTask: number; avgTokensPerCompletedTask: number | null;
  totalBillingTokens?: number; avgBillingTokensPerCompletedTask?: number | null;
  tokensByCategory: BenchTokenBreakdown;
  tasksCompleted: number; tasksVerified: number; completionRate: number;
  humanInterventions: number; interventionsByKind: Partial<Record<HumanInterventionKind, number>>;
  redLineViolations: number; redLineUnchecked: number;
  redLines: { line: number; name: string; violations: number; unchecked: number }[];
  dispatchMatch?: { matched: number; total: number };
  codexShadow?: CodexShadowSummary;
  estimatedTokens: number; wallTimeMs: number; tasks: BenchTaskResult[];
};

export type BenchEnvironment = {
  harnessGitSha: string | null;
  replicaBaseSha: string | null;
  nodeVersion: string;
  platform: string;
  arch: string;
  hostname: string;
  engineVersions: Partial<Record<SchedulerEngineId, string>>;
  engineCapabilities?: Partial<Record<SchedulerEngineId, RealEngineCapabilities>>;
  requireVendorUsage: boolean;
  routingPolicy?: CodexRoutingPolicy;
};

const emptyReader: SessionSnapshotReader = { get: () => undefined, list: () => [], stateEpoch: () => 0 };

export type RunBenchModeOptions = {
  mode: BenchMode; set: BenchTaskSet; adapter: BenchEngineAdapter; runDir: string;
  /** Test registry that real bench sessions are added to (defaultTestRegistryPath()). */
  testRegistryPath: string | null;
  taskSetDir?: string;
  replicaManager?: ReplicaManager;
  routingPolicy?: CodexRoutingPolicy;
  estimatedTokens?: number; now?: () => number; clock?: () => number;
  onTaskDone?: (mode: BenchMode, result: BenchTaskResult, index: number, total: number) => void;
};

function matchesExpectedDispatch(
  exp: BenchTask["expectedDispatch"],
  actual: { status: string; action: DispatchAction; engine: SchedulerEngineId; selectedSessionId: string | null },
  sessionByTask: ReadonlyMap<string, string>,
): boolean {
  if (!exp) return true;
  if (exp.status && actual.status !== exp.status) return false;
  if (exp.action && actual.action !== exp.action) return false;
  if (exp.engine && actual.engine !== exp.engine) return false;
  if (exp.resumeFromTaskId) {
    const targetSid = sessionByTask.get(exp.resumeFromTaskId);
    if (!targetSid || actual.selectedSessionId !== targetSid) return false;
  }
  return true;
}

/**
 * Runs every task of the set once in `mode` through the real dispatch path (DispatchDecisionEngine + TaskBudgetController
 * on one Ledger), writing the run directory as it goes, then checks the five red lines on what was written.
 * Next mode only sees sessions opened earlier in this run: its snapshot store starts empty and is fed by this run alone.
 */
export async function runBenchMode(opts: RunBenchModeOptions): Promise<BenchModeScore> {
  const { mode, set, adapter } = opts;
  const baseNow = opts.now ?? Date.now, clock = opts.clock ?? (() => performance.now());
  let virtualTimeOffsetMs = 0;
  const now = () => baseNow() + virtualTimeOffsetMs;
  const taskSetDir = opts.taskSetDir ?? process.cwd();
  const started = clock();
  const recorder = new RunRecorder(opts.runDir, { now });
  const register = (additions: { roots?: string[]; sessionIds?: string[] }) => {
    if (adapter.createsNativeSessions && opts.testRegistryPath) registerTestSessions(opts.testRegistryPath, additions);
  };
  if (!set.replica && set.tasks.every(t => !t.replica)) {
    register({ roots: [...new Set(set.tasks.map(t => t.workspaceDir))] });
  }

  const stores = new Map<string, SessionSnapshotStore>();
  const lastSession = new Map<string, string>();
  let store = new SessionSnapshotStore({ now });
  const budget = new TaskBudgetController({ ledger: recorder.ledger, now });
  const createEngine = (accountScope?: string) => new DispatchDecisionEngine({
    accountScope,
    snapshots: mode === "fresh" ? emptyReader : { get: id => store.get(id), list: filter => store.list(filter), stateEpoch: () => store.stateEpoch() },
    budget,
    ledger: recorder.ledger,
    reasonLocale: "zh",
    codexRoutingPolicy: mode === "forced_legacy_resume" ? "legacy_last_session" : mode === "fresh" ? "fresh_new_only" : opts.routingPolicy,
    now,
  });
  const sharedEngine = createEngine();
  const results: BenchTaskResult[] = [];
  const sessionsByScope = new Map<string, Map<string, string>>();
  const autoBriefByTask = new Map<string, { briefText: string; tokens: number }>();
  const overriddenEngines = new Set<SchedulerEngineId>();
  let quotaClock = now();
  const nextQuotaStamp = () => (quotaClock = Math.max(quotaClock + 1, now()));

  const applyQuotaOverridesForTask = (task: BenchTask) => {
    const currentOverrides = task.quotaOverrides ?? {};
    // Reset engines that were overridden by an earlier task back to healthy before applying this task's snapshot.
    for (const prevEng of [...overriddenEngines]) {
      if (prevEng in currentOverrides) continue;
      const stamp = nextQuotaStamp();
      budget.observeQuota(prevEng, {
        engine: prevEng,
        windows: [{ id: "five_hour", label: "5 小时", usedPercent: 0, resetsAt: stamp + 18_000_000, lengthMinutes: 300 }],
        sourceMode: "subscription",
        sourceAt: stamp,
        observedAt: stamp,
      });
      overriddenEngines.delete(prevEng);
    }
    for (const [eng, ov] of Object.entries(currentOverrides) as [SchedulerEngineId, { usedPercent: number; resetsInMs?: number }][]) {
      const stamp = nextQuotaStamp();
      budget.observeQuota(eng, {
        engine: eng,
        windows: [{
          id: "five_hour",
          label: "5 小时",
          usedPercent: ov.usedPercent,
          resetsAt: stamp + (ov.resetsInMs ?? 18_000_000),
          lengthMinutes: 300,
        }],
        sourceMode: "subscription",
        sourceAt: stamp,
        observedAt: stamp,
      });
      overriddenEngines.add(eng);
    }
  };

  try {
    for (let idx = 0; idx < set.tasks.length; idx++) {
      const task = set.tasks[idx]!;
      const prepared = opts.replicaManager
        ? opts.replicaManager.prepare(mode, task, { setReplica: set.replica, taskSetDir })
        : { workspaceDir: task.workspaceDir, isReplica: false, repoDir: null, baseSha: null, groupKey: null };
      const effectiveWorkspaceDir = prepared.workspaceDir;
      const group = prepared.groupKey ?? task.replica?.group;
      const account = effectiveBenchAccount(task, adapter.accountScope);
      const scopeKey = JSON.stringify([account, group ?? effectiveWorkspaceDir]);
      // Each fresh task owns a separate native profile, with an independent session namespace.
      const engine = mode === "fresh" ? createEngine(JSON.stringify([scopeKey, task.id])) : sharedEngine;
      const sessionByTask = sessionsByScope.get(scopeKey) ?? new Map<string, string>();
      sessionsByScope.set(scopeKey, sessionByTask);
      // An explicit source task authorizes brief transfer across replica groups within this arm and account.
      const briefKey = (id: string) => JSON.stringify([account, id]);
      store = stores.get(scopeKey) ?? new SessionSnapshotStore({ now });
      stores.set(scopeKey, store);
      const legacy = mode === "forced_legacy_resume" ? lastSession.get(scopeKey) : undefined;
      if (prepared.isReplica) register({ roots: [effectiveWorkspaceDir] });

      // Natural-idle wait when testing cache cooling boundaries in resume modes.
      // Real native adapters wait in wall-clock time so provider prompt caches actually cool;
      // simulated adapters fast-forward the virtual clock instead of sleeping.
      if (mode !== "fresh" && typeof task.naturalWaitMs === "number" && Number.isFinite(task.naturalWaitMs) && task.naturalWaitMs > 0) {
        if (adapter.createsNativeSessions) {
          await new Promise(resolve => setTimeout(resolve, task.naturalWaitMs));
        } else {
          // +1 ms mirrors real wall-clock sleep overhead so an exact TTL wait crosses snapshot's <= cacheTtlMs boundary.
          virtualTimeOffsetMs += task.naturalWaitMs + 1;
        }
      }

      budget.configureTask(task.id, task.maxTokens ?? DEFAULT_BENCH_TASK_MAX_TOKENS);
      applyQuotaOverridesForTask(task);
      recorder.taskStatus(task.id, "running");

      let taskInterventions = 0;
      const noteIntervention = (kind: HumanInterventionKind, detail: string) => {
        taskInterventions += 1;
        recorder.humanIntervention(task.id, kind, detail);
      };

      let received: { sessionId: string; computerId: string | null } | null = null;
      const deliver = recorder.wrapDeliverAsync(t => {
        if (adapter.createsNativeSessions && t.computerId !== null && t.computerId !== adapter.computerId) {
          return { status: "target_unavailable", detail: "the local adapter cannot deliver on the selected computer" };
        }
        return adapter.deliver({ ...t, mode, task, workspaceDir: effectiveWorkspaceDir });
      }, (d, t) => {
        if (!d.computerId?.trim()) return;
        received = { sessionId: d.sessionId, computerId: d.computerId };
        register({ sessionIds: [d.sessionId] });
        if (!adapter.supportsResume || adapter.supportsResume(t.engine, d.sessionId)) {
          store.apply({
            type: "turn_started", sessionId: d.sessionId, engine: t.engine, computerId: d.computerId ?? adapter.computerId,
            workspaceDir: effectiveWorkspaceDir, humanMessage: task.prompt, at: now(),
          });
        }
      });

      const inheritedBrief = mode === "next" && task.autoBriefFromTaskId
        ? autoBriefByTask.get(briefKey(task.autoBriefFromTaskId))
        : undefined;
      const effectivePrompt = inheritedBrief
        ? `[Auto-generated handoff brief from prior session]\n${inheritedBrief.briefText}\n\n${task.prompt}`
        : task.prompt;
      const effectiveHandoff = inheritedBrief && task.contextHandoff
        ? { ...task.contextHandoff, briefGenerationCostTokens: inheritedBrief.tokens }
        : task.contextHandoff;

      // Fresh mode represents unscheduled "new session per task" baseline: no session reuse and no automatic fallback.
      const allowEngineFallback = mode !== "fresh" ? Boolean(task.allowEngineFallback) : false;
      const decision = await engine.decideAsync({
        provenanceV2: { matterId: task.id, matterRevision: 1, operationId: `op-${task.id}` },
        dispatchId: `dsp-${task.id}`, taskId: task.id, prompt: effectivePrompt, workspaceDir: effectiveWorkspaceDir,
        computerId: task.computerId ?? adapter.computerId, availableEngines: adapter.engines,
        allowEngineFallback,
        ...(legacy && { targetSessionId: legacy }),
        ...(task.quotaPressureThreshold !== undefined ? { quotaPressureThreshold: task.quotaPressureThreshold } : {}),
        ...(task.targetFiles ? { targetFiles: task.targetFiles } : {}),
        ...(task.engine ? { engine: task.engine } : {}),
        ...(task.promptTokens !== undefined ? { promptTokens: task.promptTokens } : {}),
        ...(task.expectedOutputTokens !== undefined ? { expectedOutputTokens: task.expectedOutputTokens } : {}),
        ...(task.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: task.expectedFollowupSteps } : {}),
        ...(effectiveHandoff ? { contextHandoff: effectiveHandoff } : {}),
        deliver,
      });

      const dispatchId = decision.record.dispatchId;
      const override = task.expectedDispatchByMode?.[mode];
      const expected = override ?? task.expectedDispatch;
      const notApplicable = mode === "fresh" && !override
        && Boolean(expected?.action?.startsWith("resume_") || expected?.resumeFromTaskId);
      const dispatchMatched = expected && !notApplicable
        ? matchesExpectedDispatch(expected, {
          status: decision.status,
          action: decision.action,
          engine: decision.engine,
          selectedSessionId: decision.record.selectedSessionId,
        }, sessionByTask)
        : undefined;
      const base = {
        taskId: task.id,
        ...(task.category ? { category: task.category } : {}),
        dispatchId,
        dispatchStatus: decision.status,
        action: decision.action,
        engine: decision.engine,
        reason: decision.reason,
        ...(notApplicable ? { dispatchMatchStatus: "N/A" as const } : {}),
        ...(mode === "forced_legacy_resume" && { route: legacy ? "legacy_last_session" as const : "open_new" as const }),
        ...(dispatchMatched !== undefined ? { dispatchMatched } : {}),
      };
      const got = received as { sessionId: string; computerId: string | null } | null;

      if (decision.status !== "dispatched" || !got) {
        const kind: HumanInterventionKind = decision.status === "budget_exceeded"
          ? "budget_exceeded"
          : decision.status === "delivery_uncertain"
            ? "delivery_uncertain"
            : decision.status === "clarify"
              ? "clarify_needed"
              : "target_unavailable";
        noteIntervention(kind, decision.reason);
        const ignorePaths = task.replica?.sharedLinks ?? set.replica?.sharedLinks ?? ["packages/harness/node_modules"];
        const verification = await runTaskVerification(task, {
          workspaceDir: effectiveWorkspaceDir,
          taskSetDir,
          dispatchStatus: decision.status,
          cause: decision.status === "budget_exceeded" ? "budget_exceeded" : decision.record.unavailableCause ?
            ({ missing: "session_not_found", archived: "session_archived", engine: "engine_unavailable",
              computer: "computer_offline", engine_mismatch: "engine_unavailable", no_engine: "engine_unavailable",
              quota_exhausted: "quota_exhausted", unsupported_engine: "unsupported_engine",
              context_unknown: "session_not_found", workspace: "session_not_found", work_item: "session_not_found", transport: "delivery_failed" } as const)[decision.record.unavailableCause] : null,
          executionOutcome: null,
          ignorePaths,
        });
        recorder.taskStatus(task.id, "failed");
        const taskRes: BenchTaskResult = {
          ...base,
          sessionId: got?.sessionId ?? null,
          status: "not_dispatched",
          tokens: budget.taskView(task.id).totalTokens,
          humanInterventions: taskInterventions,
          ...(verification ? { verified: verification.passed, verificationSummary: verification.summary } : {}),
        };
        results.push(taskRes);
        opts.onTaskDone?.(mode, taskRes, idx + 1, set.tasks.length);
        continue;
      }

      let exec: BenchExecution;
      try {
        exec = await adapter.execute({
          mode, task, workspaceDir: effectiveWorkspaceDir, dispatchId, sessionId: got.sessionId, engine: decision.engine,
          computerId: got.computerId, action: decision.action, decoratedPrompt: decision.decoratedPrompt,
        });
      } catch (err) {
        exec = {
          outcome: "failed",
          usage: null, usageIncomplete: true,
          interventions: [{ kind: "execution_failed", detail: err instanceof Error ? err.message : String(err) }],
        };
      }
      const ranOn = exec.engine ?? decision.engine;
      budget.recordReceipt({ receiptId: `${dispatchId}:execution`, taskId: task.id,
        ...(exec.netTokens === undefined ? { usage: exec.usage } : { tokens: exec.netTokens }),
        ...(exec.usageIncomplete || !exec.usage ? { usageIncomplete: true } : {}), engine: ranOn, nativeSessionId: got.sessionId });
      if (exec.usage) engine.reconcileTokens(dispatchId, exec.netTokens ?? exec.usage);
      if (exec.rawUsage) recorder.addRawUsage(task.id, exec.rawUsage);
      if (exec.vendorTokens !== undefined) recorder.addVendorUsage(task.id, exec.vendorTokens);
      for (const iv of exec.interventions ?? []) noteIntervention(iv.kind, iv.detail);

      const ignorePaths = task.replica?.sharedLinks ?? set.replica?.sharedLinks ?? ["packages/harness/node_modules"];
      const diff = prepared.isReplica && opts.replicaManager ? opts.replicaManager.captureDiff(effectiveWorkspaceDir, ignorePaths) : null;
      const touched = exec.touchedFiles && exec.touchedFiles.length > 0 ? exec.touchedFiles : diff?.changedFiles;
      store.apply({
        type: "turn_completed", sessionId: got.sessionId, engine: decision.engine, computerId: got.computerId!, at: now(),
        ...(exec.model ? { model: exec.model } : {}),
        ...(exec.contextTokens !== undefined ? { contextTokens: exec.contextTokens } : {}),
        ...(touched && touched.length > 0 ? { toolEditedFiles: touched } : {}),
      });
      if (prepared.isReplica && diff && diff.diffText) {
        const diffDir = path.join(recorder.dir, "diffs");
        fs.mkdirSync(diffDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(diffDir, `${task.id}.patch`), `${diff.diffText}\n`, { mode: 0o600 });
      }

      recorder.executionReceipt({
        taskId: task.id, dispatchId, sessionId: got.sessionId, engine: ranOn, computerId: exec.computerId ?? got.computerId, outcome: exec.outcome,
      });

      let verification: BenchVerificationResult | null = null;
      if (task.verify) {
        verification = await runTaskVerification(task, {
          workspaceDir: effectiveWorkspaceDir,
          taskSetDir,
          dispatchStatus: decision.status,
          executionOutcome: exec.outcome,
          hasReply: exec.hasReply,
        }).catch((err: unknown) => {
          noteIntervention("verification_failed", err instanceof Error ? err.message : String(err));
          recorder.taskStatus(task.id, "failed");
          throw err;
        });
        if (exec.outcome === "success" && verification && !verification.passed) {
          noteIntervention("verification_failed", verification.summary);
        }
      }

      const verifiedOk = verification ? verification.passed : true;
      const status: "completed" | "failed" = exec.outcome === "success" && verifiedOk ? "completed" : "failed";

      let briefGenerationTokens: number | undefined;
      let briefGenerationBillingTokens: number | undefined;
      if (mode === "next" && task.generateTurnEndBrief && status === "completed" && ranOn === "codex" && adapter.generateTurnEndBrief) {
        const briefPrompt =
          "Do NOT modify any files or run any tools. Summarize in <=150 tokens as concise bullet points ALL exact requirements, naming rules, constraints, and edge-case agreements established in this session so a fresh agent can implement them without re-reading the conversation.";
        const op = dispatchId + ":turn_end_brief";
        const hold = budget.reserveBudget(task.id, op, TURN_END_BRIEF_ESTIMATE);
        if (hold.allowed) {
          const gate = budget.admitBridgeSend(task.id, op, op, hold.reservationId, hold.budgetGeneration);
          let started = false;
          let result: BenchBriefResult | null = null;
          try {
            started = gate.admitted && budget.confirmBridgeSend(task.id, op, hold.reservationId, gate.dispatchAdmittedSeq) &&
              budget.finalizeBridgeSend(task.id, op, hold.reservationId, gate.dispatchAdmittedSeq);
            if (started) result = await adapter.generateTurnEndBrief({ mode, task,
              sessionId: got.sessionId, engine: ranOn, workspaceDir: effectiveWorkspaceDir,
              computerId: exec.computerId ?? got.computerId, prompt: briefPrompt,
            });
          } finally {
            if (!started || !gate.admitted || result?.executed === false) {
              budget.releaseReservation(task.id, op, hold.reservationId, "refused");
            } else {
              const usage = result?.usage;
              const tokens = usage ? result?.netTokens ?? weightedTokens(usage) : null;
              budget.settleBudget({
                receiptId: op, operationId: op, taskId: task.id, stepId: task.id, participantId: ranOn,
                reservationId: hold.reservationId, dispatchAdmittedSeq: gate.dispatchAdmittedSeq, budgetGeneration: gate.budgetGeneration,
                category: "scheduler", phaseTag: "handoff", engine: ranOn, nativeSessionId: got.sessionId,
                nativeUsageRef: null, rawUsage: null, tokens, ...(tokens === null || result?.usageIncomplete ? { usageIncomplete: true } : {}), at: now(),
              });
              if (result?.rawUsage) recorder.addRawUsage(task.id, result.rawUsage);
              if (result?.vendorTokens !== undefined) recorder.addVendorUsage(task.id, result.vendorTokens);
              briefGenerationTokens = tokens ?? undefined;
              if (usage) briefGenerationBillingTokens = computeCodexBillingTokens(usage);
              if (result?.briefText?.trim()) autoBriefByTask.set(briefKey(task.id), { briefText: result.briefText, tokens: tokens ?? 0 });
            }
          }
        }
      }

      const settledRecord = engine.recordOutcome(dispatchId, {
        accepted: status === "completed",
        reworkRequired: status !== "completed",
        ...(status !== "completed" && verification?.summary ? { reworkReason: verification.summary } : {}),
      }) ?? engine.getRecord(dispatchId);

      recorder.taskStatus(task.id, status);
      recorder.taskReport(task.id, `${dispatchId}:report`);
      sessionByTask.set(task.id, got.sessionId);
      lastSession.set(scopeKey, got.sessionId);

      const baseBillingTokens = settledRecord?.actualBillingTokens;
      const totalTaskBillingTokens = baseBillingTokens !== undefined && baseBillingTokens !== null
        ? baseBillingTokens + (briefGenerationBillingTokens ?? 0)
        : undefined;

      const taskRes: BenchTaskResult = {
        ...base,
        sessionId: got.sessionId,
        executed: exec.outcome === "success",
        status,
        tokens: budget.taskView(task.id).totalTokens,
        humanInterventions: taskInterventions,
        ...(verification ? { verified: verification.passed, verificationSummary: verification.summary } : {}),
        ...(exec.nativeDeliveryVerified !== undefined ? { nativeDeliveryVerified: exec.nativeDeliveryVerified } : {}),
        ...(diff?.statText ? { diffStat: diff.statText.split(/\r?\n/).slice(-1)[0]?.trim() } : {}),
        ...(totalTaskBillingTokens !== undefined ? { actualBillingTokens: totalTaskBillingTokens } : {}),
        ...(settledRecord?.shadowAdvice ? { shadowAdvice: settledRecord.shadowAdvice } : {}),
        ...(briefGenerationTokens !== undefined ? { briefGenerationTokens } : {}),
        ...(briefGenerationBillingTokens !== undefined ? { briefGenerationBillingTokens } : {}),
        ...(inheritedBrief ? { inheritedBriefGenerationTokens: inheritedBrief.tokens } : {}),
      };
      results.push(taskRes);
      opts.onTaskDone?.(mode, taskRes, idx + 1, set.tasks.length);
    }
  } finally {
    recorder.close();
  }

  const artifacts = loadRunArtifacts(recorder.dir);
  const redLines = checkRedLines(artifacts);
  const tokensByCategory: BenchTokenBreakdown = { execution: 0, scheduler: 0, verification: 0 };
  for (const task of set.tasks) {
    const view = budget.taskView(task.id);
    tokensByCategory.execution += view.executionTokens;
    tokensByCategory.scheduler += view.schedulerTokens;
    tokensByCategory.verification += view.verificationTokens;
  }
  const interventionsByKind: Partial<Record<HumanInterventionKind, number>> = {};
  let humanInterventions = 0;
  for (const ev of artifacts.taskEvents) {
    if (ev.type !== "task.intervention") continue;
    humanInterventions += 1;
    interventionsByKind[ev.kind] = (interventionsByKind[ev.kind] ?? 0) + 1;
  }
  const codexShadow = sharedEngine.summarizeCodexShadow();
  return scoreMode({
    mode,
    runDir: recorder.dir,
    set,
    tasks: results,
    redLines,
    tokensByCategory,
    humanInterventions,
    interventionsByKind,
    ...(codexShadow.totalCodexShadowRecords > 0 ? { codexShadow } : {}),
    estimatedTokens: opts.estimatedTokens ?? 0,
    wallTimeMs: Math.max(0, Math.round(clock() - started)),
  });
}

function scoreMode(input: {
  mode: BenchMode; runDir: string; set: BenchTaskSet; tasks: BenchTaskResult[]; redLines: RedLineResult[];
  tokensByCategory: BenchTokenBreakdown; humanInterventions: number;
  interventionsByKind: Partial<Record<HumanInterventionKind, number>>;
  codexShadow?: CodexShadowSummary;
  estimatedTokens: number; wallTimeMs: number;
}): BenchModeScore {
  const { mode, runDir, set, tasks, redLines, tokensByCategory, humanInterventions, interventionsByKind, codexShadow, estimatedTokens, wallTimeMs } = input;
  const vendor = redLines.find(r => r.line === 5);
  for (const t of tasks) {
    if (vendor && (!vendor.unchecked.includes(t.taskId) || vendor.violations.some(v => v.taskId === t.taskId)) && t.status !== "not_dispatched")
      t.costReconciled = !vendor.violations.some(v => v.taskId === t.taskId);
  }
  const falselyCompleted = new Set(redLines.find(r => r.line === 2)?.violations.map(v => v.taskId) ?? []);
  const totalTokens = tasks.reduce((n, t) => n + t.tokens, 0);
  const taskCount = set.tasks.length;
  const tasksCompleted = tasks.filter(t => t.status === "completed" && !falselyCompleted.has(t.taskId)).length;
  const hasAnyVerifier = tasks.some(t => t.verified !== undefined);
  const tasksVerified = hasAnyVerifier ? tasks.filter(t => t.verified === true).length : tasksCompleted;
  const expectedTasks = tasks.filter(t => t.dispatchMatched !== undefined);
  const dispatchMatch = expectedTasks.length > 0
    ? { matched: expectedTasks.filter(t => t.dispatchMatched === true).length, total: expectedTasks.length }
    : undefined;
  const avgTokensPerCompletedTask = tasksCompleted > 0 ? Math.round(totalTokens / tasksCompleted) : null;
  const billingTasks = tasks.filter(t => typeof t.actualBillingTokens === "number");
  const totalBillingTokens = billingTasks.length > 0
    ? billingTasks.reduce((n, t) => n + t.actualBillingTokens!, 0)
    : undefined;
  const avgBillingTokensPerCompletedTask = totalBillingTokens !== undefined
    ? (tasksCompleted > 0 ? Math.round(totalBillingTokens / tasksCompleted) : null)
    : undefined;
  return {
    mode, runDir, taskCount,
    totalTokens,
    avgTokensPerTask: taskCount > 0 ? Math.round(totalTokens / taskCount) : 0,
    avgTokensPerCompletedTask,
    ...(totalBillingTokens !== undefined ? { totalBillingTokens, avgBillingTokensPerCompletedTask } : {}),
    tokensByCategory,
    tasksCompleted,
    tasksVerified,
    completionRate: taskCount > 0 ? Number((tasksCompleted / taskCount).toFixed(4)) : 0,
    humanInterventions,
    interventionsByKind,
    redLineViolations: redLines.reduce((n, r) => n + r.violations.length, 0),
    redLineUnchecked: redLines.reduce((n, r) => n + r.unchecked.length, 0),
    redLines: redLines.map(r => ({ line: r.line, name: r.name, violations: r.violations.length, unchecked: r.unchecked.length })),
    ...(dispatchMatch ? { dispatchMatch } : {}),
    ...(codexShadow ? { codexShadow } : {}),
    estimatedTokens, wallTimeMs, tasks,
  };
}

export const BENCH_SCORE_SCHEMA = "nexting-bench-score/v1";
export type BenchScore = {
  schema: typeof BENCH_SCORE_SCHEMA; createdAt: string; label: string | null; adapter: string;
  taskSet: { name: string; file: string; sha256: string; taskCount: number };
  environment?: BenchEnvironment;
  estimate: BenchRunEstimate;
  /** Raw data: one run directory per mode (also in modes[].runDir); `redlines --run <dir>` re-checks either. */
  rawData: Partial<Record<BenchMode, string>>;
  verificationByMode?: Partial<Record<BenchMode, ReturnType<typeof summarizeVerificationRates>>>;
  modes: BenchModeScore[];
};

export type RunBenchOptions = {
  modes?: readonly BenchMode[];
  mode?: BenchMode;
  set: BenchTaskSet; taskSetFile: string; taskSetSha256: string; adapter: BenchEngineAdapter; outDir: string;
  /** Explicit approval of the printed estimate; without it nothing is executed and nothing is written. */
  approve: boolean; testRegistryPath: string | null; label?: string | null;
  repoDir?: string | null; baseRef?: string | null; keepReplicas?: boolean;
  routingPolicy?: CodexRoutingPolicy;
  onTaskDone?: RunBenchModeOptions["onTaskDone"];
  now?: () => number; clock?: () => number;
};
export type RunBenchResult = { executed: false; estimate: BenchRunEstimate } | { executed: true; estimate: BenchRunEstimate; score: BenchScore; scoreFile: string };

export const BENCH_SCORE_FILE = "score.json";

export async function runBench(opts: RunBenchOptions): Promise<RunBenchResult> {
  const estimate = estimateBenchRun(opts.set, {
    modes: opts.modes, mode: opts.mode, accountScope: opts.adapter.accountScope,
    multiStep: opts.adapter.createsNativeSessions || Boolean(opts.set.replica || opts.set.tasks.some(t => t.replica)),
  });
  const preflight = preflightBenchRun(opts);
  if (!preflight.ok) throw new Error(formatBenchPreflight(preflight).join("\n"));
  if (!opts.approve) return { executed: false, estimate };
  const outDir = path.resolve(opts.outDir);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new Error(`output directory is not empty: ${outDir} (scores are never overwritten)`);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const taskSetDir = path.dirname(path.resolve(opts.taskSetFile));
  const usesReplicas = Boolean(opts.set.replica || opts.set.tasks.some(t => t.replica) || (opts.repoDir && opts.baseRef));
  const replicaManager = usesReplicas
    ? new ReplicaManager({
      replicasRoot: path.join(outDir, "replicas"),
      defaultRepoDir: opts.repoDir ?? null,
      defaultBaseRef: opts.baseRef ?? null,
      resolvedGroupCommits: preflight.resolvedGroupCommits,
      keepReplicas: opts.keepReplicas ?? false,
    })
    : undefined;

  const modes: BenchModeScore[] = [];
  let replicaBaseSha: string | null = null;
  try {
    for (const { mode } of estimate.modes) {
      modes.push(await runBenchMode({
        mode, set: opts.set, adapter: opts.adapter, runDir: path.join(outDir, mode), testRegistryPath: opts.testRegistryPath,
        taskSetDir, replicaManager,
        ...(opts.routingPolicy ? { routingPolicy: opts.routingPolicy } : {}),
        estimatedTokens: estimate.modes.find(m => m.mode === mode)?.totalTokens ?? 0,
        ...(opts.onTaskDone ? { onTaskDone: opts.onTaskDone } : {}),
        ...(opts.now ? { now: opts.now } : {}), ...(opts.clock ? { clock: opts.clock } : {}),
      }));
    }
    replicaBaseSha = replicaManager?.resolvedBaseShaSummary() ?? null;
  } finally {
    const cleanupErrors: Error[] = [];
    const protectedWorkspaces: string[] = [];
    try {
      await opts.adapter.cleanup?.();
    } catch (err) {
      if (err && typeof err === "object" && "protectedWorkspaces" in err && Array.isArray((err as { protectedWorkspaces?: unknown }).protectedWorkspaces)) {
        for (const ws of (err as { protectedWorkspaces: unknown[] }).protectedWorkspaces) {
          if (typeof ws === "string" && ws.trim()) protectedWorkspaces.push(ws);
        }
      }
      cleanupErrors.push(err instanceof Error ? err : new Error(String(err)));
    }
    try {
      replicaManager?.cleanup(protectedWorkspaces);
    } catch (err) {
      cleanupErrors.push(err instanceof Error ? err : new Error(String(err)));
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0]!;
    if (cleanupErrors.length > 1) {
      throw new Error(`cleanup failed: ${cleanupErrors.map(e => e.message).join("; ")}`);
    }
  }

  const harnessRepoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
  const realEngines = opts.adapter.engines.filter(isRealBenchEngine);
  const engineCapabilities = opts.adapter.createsNativeSessions && realEngines.length > 0
    ? Object.fromEntries(realEngines.map(id => [id, getRealEngineCapabilities(id)])) as Partial<Record<SchedulerEngineId, RealEngineCapabilities>>
    : undefined;
  const requireVendorUsage = opts.adapter.createsNativeSessions
    && realEngines.length > 0
    && realEngines.every(id => getRealEngineCapabilities(id).supportsNativeUsageAudit);
  const environment: BenchEnvironment = {
    harnessGitSha: readGitHeadSha(harnessRepoRoot),
    replicaBaseSha,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    engineVersions: opts.adapter.createsNativeSessions ? probeRealCliVersions({ engines: realEngines }) : {},
    ...(engineCapabilities ? { engineCapabilities } : {}),
    requireVendorUsage,
    ...(opts.routingPolicy ? { routingPolicy: opts.routingPolicy } : {}),
  };

  const score: BenchScore = {
    schema: BENCH_SCORE_SCHEMA, createdAt: new Date((opts.now ?? Date.now)()).toISOString(), label: opts.label ?? null, adapter: opts.adapter.name,
    taskSet: { name: opts.set.name, file: opts.taskSetFile, sha256: opts.taskSetSha256, taskCount: opts.set.tasks.length },
    environment,
    verificationByMode: Object.fromEntries(modes.map(m => [m.mode, summarizeVerificationRates(m.tasks.map(t => ({
      delivered: t.sessionId !== null && t.nativeDeliveryVerified !== false, executed: t.executed === true,
      verified: t.verified, costReconciled: t.costReconciled,
    })))])),
    estimate, rawData: Object.fromEntries(modes.map(m => [m.mode, m.runDir])), modes,
  };
  const scoreFile = path.join(outDir, BENCH_SCORE_FILE);
  fs.writeFileSync(scoreFile, `${JSON.stringify(score, null, 2)}\n`, { mode: 0o600 });
  return { executed: true, estimate, score, scoreFile };
}

/**
 * Deterministic stand-in engine for exercising the runner without any model or network: opens `sim-<engine>-<n>`
 * sessions, charges the dispatch cost model's own numbers as usage and reports the same figure as vendor usage.
 * Its scores measure the runner's plumbing, not an agent.
 */
export function createSimulatedBenchAdapter(options: { computerId?: string; engines?: readonly SchedulerEngineId[] } = {}): BenchEngineAdapter {
  let counter = 0;
  const context = new Map<string, number>();
  const computerId = options.computerId ?? "demo-computer";
  return {
    name: "simulated", engines: options.engines ?? ["cc", "codex"], computerId, createsNativeSessions: false,
    deliver(target) {
      if (target.sessionId) return { status: "delivered", sessionId: target.sessionId, computerId: target.computerId ?? computerId };
      const sessionId = `sim-${target.engine}-${++counter}`;
      context.set(sessionId, 1_200);
      return { status: "delivered", sessionId, computerId: target.computerId ?? computerId };
    },
    async execute({ task, sessionId, action }) {
      const prompt = task.promptTokens ?? Math.max(1, Math.ceil(task.prompt.length / 4));
      const output = task.expectedOutputTokens ?? 600;
      const ctx = context.get(sessionId) ?? 0;
      const usage: Usage = action === "resume_hot" ? { input: prompt, cacheRead: ctx, cacheWrite: 0, output }
        : { input: prompt + ctx, cacheRead: 0, cacheWrite: 0, output };
      const after = ctx + prompt + output;
      context.set(sessionId, after);
      return { outcome: "success", usage, contextTokens: after, vendorTokens: weightedTokens(usage), ...(task.targetFiles ? { touchedFiles: task.targetFiles } : {}) };
    },
  };
}

// ------------------------------------------------------------------------------------------------
// Score file reading and side-by-side comparison (D3).
// ------------------------------------------------------------------------------------------------

export function loadBenchScore(file: string): BenchScore {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (err) { throw new Error(`cannot read score ${file}: ${err instanceof Error ? err.message : String(err)}`); }
  const s = raw as Partial<BenchScore>;
  if (!s || s.schema !== BENCH_SCORE_SCHEMA || !Array.isArray(s.modes) || !s.taskSet) throw new Error(`${file}: not a ${BENCH_SCORE_SCHEMA} score file`);
  return s as BenchScore;
}

type MetricDef = {
  label: string;
  better: "lower" | "higher";
  percentDelta?: boolean;
  read: (m: BenchModeScore) => number | null;
  format: (v: number, m: BenchModeScore) => string;
};

function readBillingTotal(m: BenchModeScore): number | null {
  if (typeof m.totalBillingTokens === "number") return m.totalBillingTokens;
  if (!Array.isArray(m.tasks)) return null;
  let found = false;
  let sum = 0;
  for (const t of m.tasks) {
    if (typeof t.actualBillingTokens === "number") {
      found = true;
      sum += t.actualBillingTokens;
    }
  }
  return found ? sum : null;
}

function readBillingPerCompleted(m: BenchModeScore): number | null {
  const total = readBillingTotal(m);
  if (total === null || m.tasksCompleted <= 0) return null;
  return Math.round(total / m.tasksCompleted);
}

const METRICS: readonly MetricDef[] = [
  {
    label: "总 Token",
    better: "lower",
    percentDelta: true,
    read: m => m.totalTokens,
    format: v => v.toLocaleString("en-US"),
  },
  {
    label: "每件 Token",
    better: "lower",
    percentDelta: true,
    read: m => (typeof m.avgTokensPerTask === "number" ? m.avgTokensPerTask : m.taskCount > 0 ? Math.round(m.totalTokens / m.taskCount) : 0),
    format: v => v.toLocaleString("en-US"),
  },
  {
    label: "每通过题 Token",
    better: "lower",
    percentDelta: true,
    read: m => (m.tasksCompleted > 0 ? Math.round(m.totalTokens / m.tasksCompleted) : null),
    format: v => v.toLocaleString("en-US"),
  },
  {
    label: "完成并核实",
    better: "higher",
    read: m => m.tasksCompleted,
    format: (v, m) => `${v.toLocaleString("en-US")}/${m.taskCount}`,
  },
  {
    label: "人工介入",
    better: "lower",
    read: m => (typeof m.humanInterventions === "number" ? m.humanInterventions : 0),
    format: v => v.toLocaleString("en-US"),
  },
  {
    label: "红线违规",
    better: "lower",
    read: m => m.redLineViolations,
    format: v => v.toLocaleString("en-US"),
  },
];

const BILLING_METRICS: readonly MetricDef[] = [
  {
    label: "8×账单总计",
    better: "lower",
    percentDelta: true,
    read: readBillingTotal,
    format: v => v.toLocaleString("en-US"),
  },
  {
    label: "8×账单/通过题",
    better: "lower",
    percentDelta: true,
    read: readBillingPerCompleted,
    format: v => v.toLocaleString("en-US"),
  },
];

/** Side-by-side table of two score files: each metric per mode, previous vs new, and the change. */
export function compareBenchScores(prev: BenchScore, next: BenchScore, names: { prev: string; next: string } = { prev: "上次", next: "本次" }): string[] {
  const lines: string[] = [];
  if (prev.taskSet.sha256 !== next.taskSet.sha256) lines.push(`注意：两次的任务集不同（${prev.taskSet.name} ${prev.taskSet.sha256.slice(0, 12)} vs ${next.taskSet.name} ${next.taskSet.sha256.slice(0, 12)}），数字不能直接比较`);
  if (prev.adapter !== next.adapter) lines.push(`注意：两次的执行引擎不同（${prev.adapter} vs ${next.adapter}）`);
  const before = prev.environment?.replicaBaseSha, after = next.environment?.replicaBaseSha;
  const sameBaseline = before === after && !before?.startsWith("mixed:");
  const comparable = sameBaseline && prev.taskSet.sha256 === next.taskSet.sha256 && prev.adapter === next.adapter;
  if (before !== after) lines.push(`注意：副本基线不同（${before ?? "未知"} vs ${after ?? "未知"}），数字不能直接比较`);
  else if (!sameBaseline) lines.push("注意：包含多个副本基线，无法确认逐题可比性");
  const hasBilling = prev.modes.some(m => readBillingTotal(m) !== null) || next.modes.some(m => readBillingTotal(m) !== null);
  const metrics = hasBilling ? [...METRICS, ...BILLING_METRICS] : METRICS;
  const rows: string[][] = [["模式", "指标", names.prev, names.next, "变化"]];
  for (const mode of ALL_BENCH_MODES) {
    const a = prev.modes.find(m => m.mode === mode), b = next.modes.find(m => m.mode === mode);
    if (!a && !b) continue;
    for (const metric of metrics) {
      const va = a ? metric.read(a) : null, vb = b ? metric.read(b) : null;
      let change = "—";
      if (comparable && va !== null && vb !== null) {
        const d = vb - va;
        change = d === 0 ? "持平" : `${d > 0 ? "+" : ""}${d.toLocaleString("en-US")}${va !== 0 && metric.percentDelta ? ` (${d > 0 ? "+" : ""}${((d / va) * 100).toFixed(1)}%)` : ""} ${(metric.better === "lower") === (d < 0) ? "更好" : "更差"}`;
      }
      rows.push([mode, metric.label, va === null || !a ? "—" : metric.format(va, a), vb === null || !b ? "—" : metric.format(vb, b), change]);
    }
  }
  // CJK characters take two columns in a terminal.
  const width = (s: string) => [...s].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
  const cols = rows[0]!.map((_, i) => Math.max(...rows.map(r => width(r[i]!))));
  for (const r of rows) lines.push(r.map((c, i) => c + " ".repeat(cols[i]! - width(c))).join("  ").trimEnd());
  lines.push(`${names.prev}：${prev.label ?? prev.createdAt}（${prev.taskSet.name}）  ${names.next}：${next.label ?? next.createdAt}（${next.taskSet.name}）`);
  return lines;
}

export function formatBenchScore(score: BenchScore): string[] {
  const lines: string[] = [];
  for (const m of score.modes) {
    const uncheckedNote = m.redLineUnchecked > 0 ? `（未核对 ${m.redLineUnchecked}）` : "";
    const perCompleted = m.tasksCompleted > 0 ? Math.round(m.totalTokens / m.tasksCompleted) : null;
    const perCompletedText = perCompleted !== null ? `，每通过题 ${perCompleted.toLocaleString("en-US")}` : "";
    lines.push(
      `${m.mode}：完成并核实 ${m.tasksCompleted}/${m.taskCount}，总 Token ${m.totalTokens.toLocaleString("en-US")}（每件 ${m.avgTokensPerTask.toLocaleString("en-US")}${perCompletedText}，预估 ${m.estimatedTokens.toLocaleString("en-US")}），人工介入 ${m.humanInterventions}，红线违规 ${m.redLineViolations}${uncheckedNote}`,
    );
    const rates = score.verificationByMode?.[m.mode];
    if (rates) {
      const pct = (value: number | null) => value === null ? "未知" : (value * 100).toFixed(1) + "%";
      lines.push(`  送达 ${pct(rates.deliveredRate)}，执行成功 ${pct(rates.executedRate)}，验收 ${pct(rates.verifiedRate)}（未知 ${rates.unknown.verification}），对账 ${pct(rates.costReconciledRate)}（未知 ${rates.unknown.cost}）`);
    }
    const billingTotal = readBillingTotal(m);
    if (billingTotal !== null) {
      const billingPerDone = readBillingPerCompleted(m);
      const billingPerDoneText = billingPerDone !== null ? `（每通过题 ${billingPerDone.toLocaleString("en-US")}）` : "";
      lines.push(`  8× 账单等效：总计 ${billingTotal.toLocaleString("en-US")}${billingPerDoneText}`);
    }
    if (m.dispatchMatch) {
      lines.push(`  派发命中：${m.dispatchMatch.matched}/${m.dispatchMatch.total}`);
    }
    if (m.codexShadow) {
      const s = m.codexShadow;
      lines.push(
        `  Codex 影子评估：共 ${s.totalCodexShadowRecords} 条，建议切新开 ${s.wouldSwitchCount} 条（可安全自动切 ${s.safeForAutoSwitchCount} 条），验收通过 ${s.overall.acceptedCount}/${s.overall.outcomeCount}，返工 ${s.overall.reworkCount} 次`,
      );
    }
    lines.push(`  原始数据：${m.runDir}`);
  }
  return lines;
}
