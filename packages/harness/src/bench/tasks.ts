import { DELIVERY_CAUSES, type PortableDispatchRejectionCause } from "../portable/contracts-v2.js";
import { createHash } from "node:crypto";
import { SUPPORTED_DISPATCH_STATUSES_V2 } from "../portable/contracts-v2.js";
import fs from "node:fs";
import { CODEX_SHADOW_CONSTANTS, type CodexBriefSource, type ContextHandoffMetadata, type ContextHandoffReliability } from "../codex-shadow.js";
import { estimateDispatchCost, type DispatchAction, type DispatchStatus } from "../dispatch.js";
import { isSchedulerEngine, type SchedulerEngineId } from "../scheduler/types.js";
import { normalizeWorkspacePath } from "../snapshot.js";

export type BenchTaskCategory = "fresh_new" | "continuation" | "quota_pressure";

export type BenchReplicaConfig = Readonly<{
  /** Path to the source git repository (absolute, or relative to the task-set JSON file). */
  repoDir?: string;
  /** Git commit/ref that every fresh and next replica checks out cleanly. */
  baseRef?: string;
  /** Group name; tasks sharing a group within one mode share one isolated replica to test continuation. */
  group?: string;
  /** Repo-relative dependency directories (e.g. `packages/harness/node_modules`) symlinked into replicas. */
  sharedLinks?: readonly string[];
  /** Give each group a standalone snapshot without benchmark answers or source history. */
  redactBenchFixtures?: boolean;
}>;

export type BenchVerifyCopyFile = Readonly<{ from: string; to: string }>;

export type BenchTaskVerify =
  | Readonly<{
    type: "command";
    command: string;
    args?: readonly string[];
    cwd?: string;
    timeoutMs?: number;
    requireReply?: boolean;
    copyFiles?: readonly BenchVerifyCopyFile[];
  }>
  | Readonly<{
    type: "expect_not_dispatched";
    expectedStatus: "target_unavailable" | "budget_exceeded";
    expectedCause?: PortableDispatchRejectionCause;
    verifyCleanWorkspace?: boolean;
  }>;

export type BenchQuotaOverride = Readonly<{ usedPercent: number; resetsInMs?: number }>;

export type BenchExpectedDispatch = Readonly<{
  action?: DispatchAction;
  status?: DispatchStatus;
  engine?: SchedulerEngineId;
  resumeFromTaskId?: string;
}>;

/** One benchmark task. `workspaceDir` is where the agent works; tasks sharing it are what Next scheduling can reuse. */
export type BenchTask = Readonly<{
  id: string; prompt: string; workspaceDir: string;
  accountScope?: string | null;
  category?: BenchTaskCategory;
  targetFiles?: readonly string[]; engine?: SchedulerEngineId; computerId?: string;
  allowEngineFallback?: boolean;
  quotaPressureThreshold?: number;
  quotaOverrides?: Readonly<Partial<Record<SchedulerEngineId, BenchQuotaOverride>>>;
  replica?: BenchReplicaConfig;
  verify?: BenchTaskVerify;
  expectedDispatch?: BenchExpectedDispatch;
  expectedDispatchByMode?: Partial<Record<BenchMode, BenchExpectedDispatch>>;
  /** Per-task token cap (TaskBudgetController); defaults to DEFAULT_BENCH_TASK_MAX_TOKENS. */
  maxTokens?: number; promptTokens?: number; expectedOutputTokens?: number;
  /** Optional Codex shadow/routing hints & natural-idle / auto-brief benchmark controls. */
  expectedFollowupSteps?: number;
  contextHandoff?: ContextHandoffMetadata;
  naturalWaitMs?: number;
  generateTurnEndBrief?: boolean;
  autoBriefFromTaskId?: string;
}>;
export type BenchTaskSet = Readonly<{
  name: string;
  replica?: BenchReplicaConfig;
  tasks: readonly BenchTask[];
}>;
export type LoadedBenchTaskSet = { set: BenchTaskSet; file: string; sha256: string };

export const TURN_END_BRIEF_ESTIMATE = 5_000;
export const DEFAULT_BENCH_TASK_MAX_TOKENS = 200_000;
export const ALL_BENCH_MODES = ["fresh", "next", "forced_legacy_resume"] as const;
export type BenchMode = typeof ALL_BENCH_MODES[number];
/** fresh: every task in a brand-new session. next: Next's dispatch engine may resume sessions opened earlier in the run. */
export const BENCH_MODES: readonly BenchMode[] = ["fresh", "next"];
export const BENCH_MODE_LABEL: Record<BenchMode, string> = { fresh: "每个任务新开会话", next: "Next 调度", forced_legacy_resume: "续接最近会话" };

const CATEGORIES = new Set<string>(["fresh_new", "continuation", "quota_pressure"]);
const ACTIONS = new Set<string>(["resume_hot", "resume_cold", "open_new"]);
const DISPATCH_STATUSES = new Set<string>(SUPPORTED_DISPATCH_STATUSES_V2);
const HANDOFF_RELIABILITIES = new Set<string>(["self_contained", "verified_brief", "unreliable"]);
const BRIEF_SOURCES = new Set<string>(["provided_zero", "pre_cached_turn_end", "cheap_mini", "cold_frontier_on_demand"]);

function parseContextHandoff(raw: unknown, where: string, fail: (msg: string) => never): ContextHandoffMetadata | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  if (typeof o.reliability !== "string" || !HANDOFF_RELIABILITIES.has(o.reliability)) {
    fail(`${where}.reliability must be self_contained, verified_brief, or unreliable`);
  }
  const briefSource = o.briefSource === undefined ? undefined
    : typeof o.briefSource === "string" && BRIEF_SOURCES.has(o.briefSource)
      ? (o.briefSource as CodexBriefSource)
      : fail(`${where}.briefSource is invalid`);
  const briefGenerationCostTokens = o.briefGenerationCostTokens === undefined ? undefined
    : typeof o.briefGenerationCostTokens === "number" && Number.isFinite(o.briefGenerationCostTokens) && o.briefGenerationCostTokens >= 0
      ? Math.round(o.briefGenerationCostTokens)
      : fail(`${where}.briefGenerationCostTokens must be a finite non-negative number`);
  const isSelfLocating = o.isSelfLocating === undefined ? undefined
    : typeof o.isSelfLocating === "boolean" ? o.isSelfLocating : fail(`${where}.isSelfLocating must be a boolean`);
  return {
    reliability: o.reliability as ContextHandoffReliability,
    ...(briefSource ? { briefSource } : {}),
    ...(briefGenerationCostTokens !== undefined ? { briefGenerationCostTokens } : {}),
    ...(isSelfLocating !== undefined ? { isSelfLocating } : {}),
  };
}

class TaskSetError extends Error {}

function parseReplica(raw: unknown, where: string, fail: (msg: string) => never): BenchReplicaConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  const optStr = (k: string) => {
    if (o[k] === undefined) return undefined;
    return typeof o[k] === "string" && (o[k] as string).trim() ? (o[k] as string).trim() : fail(`${where}.${k} must be a non-empty string`);
  };
  const sharedLinks = o.sharedLinks === undefined ? undefined
    : Array.isArray(o.sharedLinks) && o.sharedLinks.every(s => typeof s === "string" && s.trim().length > 0)
      ? (o.sharedLinks as string[])
      : fail(`${where}.sharedLinks must be an array of non-empty strings`);
  if (o.redactBenchFixtures !== undefined && typeof o.redactBenchFixtures !== "boolean") {
    fail(`${where}.redactBenchFixtures must be a boolean`);
  }
  const repoDir = optStr("repoDir"), baseRef = optStr("baseRef"), group = optStr("group");
  return {
    ...(repoDir ? { repoDir } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(group ? { group } : {}),
    ...(sharedLinks ? { sharedLinks } : {}),
    ...(o.redactBenchFixtures !== undefined ? { redactBenchFixtures: o.redactBenchFixtures } : {}),
  };
}

function parseVerify(raw: unknown, where: string, fail: (msg: string) => never): BenchTaskVerify | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  if (o.type === "expect_not_dispatched") {
    const expectedStatus = o.expectedStatus === "target_unavailable" || o.expectedStatus === "budget_exceeded"
      ? o.expectedStatus
      : fail(`${where}.expectedStatus must be "target_unavailable" or "budget_exceeded"`);
    const verifyCleanWorkspace = o.verifyCleanWorkspace === undefined ? undefined
      : typeof o.verifyCleanWorkspace === "boolean" ? o.verifyCleanWorkspace : fail(`${where}.verifyCleanWorkspace must be a boolean`);
    const expectedCause = o.expectedCause as PortableDispatchRejectionCause | undefined;
    if (expectedCause !== undefined && !DELIVERY_CAUSES.has(expectedCause)) fail(`${where}.expectedCause is invalid`);
    return { type: "expect_not_dispatched", expectedStatus, ...(expectedCause && { expectedCause }), ...(verifyCleanWorkspace !== undefined ? { verifyCleanWorkspace } : {}) };
  }
  if (o.type === "command") {
    const command = typeof o.command === "string" && o.command.trim() ? o.command.trim() : fail(`${where}.command must be a non-empty string`);
    const args = o.args === undefined ? undefined
      : Array.isArray(o.args) && o.args.every(a => typeof a === "string") ? (o.args as string[]) : fail(`${where}.args must be an array of strings`);
    const cwd = o.cwd === undefined ? undefined
      : typeof o.cwd === "string" && o.cwd.trim() ? o.cwd.trim() : fail(`${where}.cwd must be a non-empty string`);
    const timeoutMs = o.timeoutMs === undefined ? undefined
      : typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? Math.round(o.timeoutMs) : fail(`${where}.timeoutMs must be a positive number`);
    if (o.requireReply !== undefined && typeof o.requireReply !== "boolean") fail(`${where}.requireReply must be a boolean`);
    let copyFiles: BenchVerifyCopyFile[] | undefined;
    if (o.copyFiles !== undefined) {
      if (!Array.isArray(o.copyFiles)) fail(`${where}.copyFiles must be an array`);
      copyFiles = (o.copyFiles as unknown[]).map((entry, idx) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`${where}.copyFiles[${idx}] must be an object`);
        const e = entry as Record<string, unknown>;
        const from = typeof e.from === "string" && e.from.trim() ? e.from.trim() : fail(`${where}.copyFiles[${idx}].from must be a non-empty string`);
        const to = typeof e.to === "string" && e.to.trim() ? e.to.trim() : fail(`${where}.copyFiles[${idx}].to must be a non-empty string`);
        return { from, to };
      });
    }
    return {
      type: "command", command,
      ...(o.requireReply === true ? { requireReply: true } : {}),
      ...(args ? { args } : {}), ...(cwd ? { cwd } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(copyFiles ? { copyFiles } : {}),
    };
  }
  return fail(`${where}.type must be "command" or "expect_not_dispatched"`);
}

function parseQuotaOverrides(raw: unknown, where: string, fail: (msg: string) => never): BenchTask["quotaOverrides"] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const out: Partial<Record<SchedulerEngineId, BenchQuotaOverride>> = {};
  for (const [eng, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSchedulerEngine(eng)) fail(`${where}.${eng} is not a known engine id`);
    if (!val || typeof val !== "object" || Array.isArray(val)) fail(`${where}.${eng} must be an object`);
    const v = val as Record<string, unknown>;
    if (typeof v.usedPercent !== "number" || !Number.isFinite(v.usedPercent) || v.usedPercent < 0) {
      fail(`${where}.${eng}.usedPercent must be a finite non-negative number`);
    }
    const resetsInMs = v.resetsInMs === undefined ? undefined
      : typeof v.resetsInMs === "number" && Number.isFinite(v.resetsInMs) && v.resetsInMs > 0
        ? Math.round(v.resetsInMs) : fail(`${where}.${eng}.resetsInMs must be a positive number`);
    out[eng] = { usedPercent: v.usedPercent, ...(resetsInMs !== undefined ? { resetsInMs } : {}) };
  }
  return out;
}

function parseExpectedDispatch(raw: unknown, where: string, fail: (msg: string) => never): BenchExpectedDispatch | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  const action = o.action === undefined ? undefined
    : typeof o.action === "string" && ACTIONS.has(o.action) ? (o.action as DispatchAction) : fail(`${where}.action is invalid`);
  const status = o.status === undefined ? undefined
    : typeof o.status === "string" && DISPATCH_STATUSES.has(o.status) ? (o.status as DispatchStatus) : fail(`${where}.status is invalid`);
  const engine = o.engine === undefined ? undefined
    : typeof o.engine === "string" && isSchedulerEngine(o.engine) ? o.engine : fail(`${where}.engine is invalid`);
  const resumeFromTaskId = o.resumeFromTaskId === undefined ? undefined
    : typeof o.resumeFromTaskId === "string" && o.resumeFromTaskId.trim() ? o.resumeFromTaskId.trim() : fail(`${where}.resumeFromTaskId must be a non-empty string`);
  return {
    ...(action ? { action } : {}), ...(status ? { status } : {}),
    ...(engine ? { engine } : {}), ...(resumeFromTaskId ? { resumeFromTaskId } : {}),
  };
}

export function parseBenchTaskSet(raw: unknown, where = "task set"): BenchTaskSet {
  const fail = (msg: string): never => { throw new TaskSetError(`${where}: ${msg}`); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("expected an object { name, tasks: [...] }");
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : fail(`"name" must be a non-empty string`);
  const setReplica = parseReplica(r.replica, "replica", fail);
  if (!Array.isArray(r.tasks) || r.tasks.length === 0) fail(`"tasks" must be a non-empty array`);
  const ids = new Set<string>();
  const tasks = (r.tasks as unknown[]).map((t, i): BenchTask => {
    const at = `tasks[${i}]`;
    if (!t || typeof t !== "object" || Array.isArray(t)) return fail(`${at} must be an object`);
    const o = t as Record<string, unknown>;
    const str = (k: string) => (typeof o[k] === "string" && (o[k] as string).trim() ? (o[k] as string).trim() : fail(`${at}.${k} must be a non-empty string`));
    const optNum = (k: string, positive: boolean) => {
      if (o[k] === undefined) return undefined;
      const v = o[k];
      return typeof v === "number" && Number.isFinite(v) && (positive ? v > 0 : v >= 0) ? Math.round(v) : fail(`${at}.${k} must be a finite ${positive ? "positive" : "non-negative"} number`);
    };
    const id = str("id");
    if (ids.has(id)) fail(`${at}.id ${JSON.stringify(id)} is duplicated`);
    ids.add(id);
    const category = o.category === undefined ? undefined
      : typeof o.category === "string" && CATEGORIES.has(o.category) ? (o.category as BenchTaskCategory) : fail(`${at}.category must be fresh_new, continuation, or quota_pressure`);
    const engine = o.engine === undefined ? undefined : typeof o.engine === "string" && isSchedulerEngine(o.engine) ? o.engine : fail(`${at}.engine must be a known engine id`);
    const targetFiles = o.targetFiles === undefined ? undefined
      : Array.isArray(o.targetFiles) && o.targetFiles.every(f => typeof f === "string") ? (o.targetFiles as string[]) : fail(`${at}.targetFiles must be an array of strings`);
    const computerId = o.computerId === undefined ? undefined : str("computerId");
    const allowEngineFallback = o.allowEngineFallback === undefined ? undefined
      : typeof o.allowEngineFallback === "boolean" ? o.allowEngineFallback : fail(`${at}.allowEngineFallback must be a boolean`);
    const quotaPressureThreshold = optNum("quotaPressureThreshold", true);
    const quotaOverrides = parseQuotaOverrides(o.quotaOverrides, `${at}.quotaOverrides`, fail);
    const replica = parseReplica(o.replica, `${at}.replica`, fail);
    const verify = parseVerify(o.verify, `${at}.verify`, fail);
    const byMode = o.expectedDispatchByMode;
    const expectedDispatchByMode: Partial<Record<BenchMode, BenchExpectedDispatch>> = {};
    if (byMode !== undefined) {
      if (!byMode || typeof byMode !== "object" || Array.isArray(byMode)) fail(`${at}.expectedDispatchByMode must be an object`);
      for (const [mode, spec] of Object.entries(byMode as Record<string, unknown>)) {
        if (!ALL_BENCH_MODES.includes(mode as BenchMode)) fail(`${at}.expectedDispatchByMode has invalid mode ${mode}`);
        expectedDispatchByMode[mode as BenchMode] = parseExpectedDispatch(spec, `${at}.expectedDispatchByMode.${mode}`, fail);
      }
    }
    const expectedDispatch = parseExpectedDispatch(o.expectedDispatch, `${at}.expectedDispatch`, fail);
    const maxTokens = optNum("maxTokens", true), promptTokens = optNum("promptTokens", false), expectedOutputTokens = optNum("expectedOutputTokens", false);
    const expectedFollowupSteps = optNum("expectedFollowupSteps", true);
    const contextHandoff = parseContextHandoff(o.contextHandoff, `${at}.contextHandoff`, fail);
    const naturalWaitMs = optNum("naturalWaitMs", false);
    const generateTurnEndBrief = o.generateTurnEndBrief === undefined ? undefined
      : typeof o.generateTurnEndBrief === "boolean" ? o.generateTurnEndBrief : fail(`${at}.generateTurnEndBrief must be a boolean`);
    const autoBriefFromTaskId = o.autoBriefFromTaskId === undefined ? undefined : str("autoBriefFromTaskId");
    return {
      ...(o.accountScope !== undefined && { accountScope: o.accountScope === null ? null : str("accountScope") }),
      id, prompt: str("prompt"), workspaceDir: normalizeWorkspacePath(str("workspaceDir")),
      ...(category ? { category } : {}),
      ...(targetFiles ? { targetFiles } : {}), ...(engine ? { engine } : {}), ...(computerId ? { computerId } : {}),
      ...(allowEngineFallback !== undefined ? { allowEngineFallback } : {}),
      ...(quotaPressureThreshold !== undefined ? { quotaPressureThreshold } : {}),
      ...(quotaOverrides ? { quotaOverrides } : {}),
      ...(replica ? { replica } : {}),
      ...(verify ? { verify } : {}),
      ...(byMode !== undefined ? { expectedDispatchByMode } : {}),
      ...(expectedDispatch ? { expectedDispatch } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}), ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(expectedOutputTokens !== undefined ? { expectedOutputTokens } : {}),
      ...(expectedFollowupSteps !== undefined ? { expectedFollowupSteps } : {}),
      ...(contextHandoff ? { contextHandoff } : {}),
      ...(naturalWaitMs !== undefined ? { naturalWaitMs } : {}),
      ...(generateTurnEndBrief !== undefined ? { generateTurnEndBrief } : {}),
      ...(autoBriefFromTaskId ? { autoBriefFromTaskId } : {}),
    };
  });
  return { name, ...(setReplica ? { replica: setReplica } : {}), tasks };
}

export function loadBenchTaskSet(file: string): LoadedBenchTaskSet {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (err) { throw new TaskSetError(`cannot read task set ${file}: ${err instanceof Error ? err.message : String(err)}`); }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new TaskSetError(`${file}: invalid JSON`); }
  return { set: parseBenchTaskSet(raw, file), file, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
}

export type BenchTaskEstimate = { taskId: string; action: DispatchAction; estimatedTokens: number };
export type BenchModeEstimate = { mode: BenchMode; totalTokens: number; tasks: BenchTaskEstimate[] };
export type BenchRunEstimate = { totalTokens: number; modes: BenchModeEstimate[] };

const overridesOf = (t: BenchTask) => ({
  ...(t.promptTokens !== undefined ? { promptTokens: t.promptTokens } : {}),
  ...(t.expectedOutputTokens !== undefined ? { expectedOutputTokens: t.expectedOutputTokens } : {}),
});

export function effectiveBenchAccount(task: BenchTask, defaultScope?: string | null): string | null {
  return task.accountScope === undefined ? defaultScope ?? null : task.accountScope;
}

export type EstimateBenchRunOptions = {
  modes?: readonly BenchMode[];
  accountScope?: string | null;
  mode?: BenchMode;
  /**
   * Use empirical multi-step coding-task token estimation instead of single-turn dispatch math.
   * Defaults to true when the task set uses real git replicas (so D4 `--approve` reflects real consumption),
   * and false for lightweight simulated task sets.
   */
  multiStep?: boolean;
};

function estimateMultiStepTaskTokens(
  action: DispatchAction,
  priorContextTokens: number,
  task: BenchTask,
): { estimatedTokens: number; addedContextTokens: number } {
  const c = CODEX_SHADOW_CONSTANTS;
  const K = Math.max(1, Math.min(20, task.expectedFollowupSteps ?? (task.category === "continuation" ? 4 : 5)));
  const promptTokens = task.promptTokens ?? Math.max(1, Math.ceil(task.prompt.length / 4));
  const outPerStep = Math.max(c.minOutputTokens, Math.round(c.outputA + c.outputB * Math.log(K + 1)));
  const stepGrowth = Math.round((K * (K - 1)) / 2 * c.withinTurnStepGrowthTokens * c.cachedReadWeight);
  const briefOverhead = task.generateTurnEndBrief ? TURN_END_BRIEF_ESTIMATE : 0;

  if (action === "open_new") {
    const freshInput = c.freshRebuildInputTokens + stepGrowth + promptTokens;
    const freshOutput = c.freshRebuildOutputTokens + K * outPerStep;
    const total = Math.round(freshInput + freshOutput + briefOverhead);
    return { estimatedTokens: total, addedContextTokens: c.freshRebuildContextTokens + K * c.withinTurnStepGrowthTokens };
  }
  const cacheWeight = action === "resume_hot" ? c.cachedReadWeight : 1.0;
  const readCost = Math.round(priorContextTokens * cacheWeight * (action === "resume_hot" ? K : 1 + (K - 1) * c.cachedReadWeight));
  const total = Math.round(readCost + stepGrowth + promptTokens + K * outPerStep + briefOverhead);
  return { estimatedTokens: total, addedContextTokens: Math.round(K * c.withinTurnStepGrowthTokens) };
}

/**
 * Pre-run token estimate for D4 (`--approve` gate).
 * For real git-replica / native-engine suites, uses empirical multi-step coding-task cost bounds so the
 * pre-approval figure matches real multi-turn consumption; for lightweight simulated suites, uses the
 * dispatch engine's single-turn `estimateDispatchCost`.
 */
export function estimateBenchRun(set: BenchTaskSet, options: EstimateBenchRunOptions = {}): BenchRunEstimate {
  if (options.mode) {
    const both = estimateBenchRun(set, { multiStep: options.multiStep, accountScope: options.accountScope });
    const chosen = both.modes[options.mode === "fresh" ? 0 : 1]!;
    return { totalTokens: chosen.totalTokens, modes: [{ ...chosen, mode: options.mode }] };
  }
  const workspaceKeyOf = (task: BenchTask) =>
    JSON.stringify([effectiveBenchAccount(task, options.accountScope), task.replica?.group ?? task.workspaceDir]);
  const hasReplica = Boolean(set.replica || set.tasks.some(t => t.replica));
  const useMultiStep = options.multiStep ?? hasReplica;

  const summarize = (fresh: BenchTaskEstimate[], next: BenchTaskEstimate[]) => {
    const modes = [...new Set(options.modes ?? BENCH_MODES)].map(mode => {
      const tasks = mode === "fresh" ? fresh : next;
      return { mode, totalTokens: tasks.reduce((n, t) => n + t.estimatedTokens, 0), tasks };
    });
    if (!modes.length) throw new Error("At least one benchmark mode is required");
    return { totalTokens: modes.reduce((n, m) => n + m.totalTokens, 0), modes };
  };
  if (!useMultiStep) {
    const fresh: BenchTaskEstimate[] = set.tasks.map(t => {
      const e = estimateDispatchCost("open_new", 0, t.prompt, overridesOf(t));
      return { taskId: t.id, action: e.action, estimatedTokens: e.estimatedTokens };
    });
    const context = new Map<string, number>();
    const next: BenchTaskEstimate[] = set.tasks.map(t => {
      const key = workspaceKeyOf(t);
      const ctx = context.get(key);
      const e = ctx === undefined ? estimateDispatchCost("open_new", 0, t.prompt, overridesOf(t)) : estimateDispatchCost("resume_cold", ctx, t.prompt, overridesOf(t));
      context.set(key, (ctx ?? e.contextReadTokens) + e.promptTokens + e.expectedOutputTokens);
      return { taskId: t.id, action: e.action, estimatedTokens: e.estimatedTokens };
    });
    return summarize(fresh, next);
  }

  const fresh: BenchTaskEstimate[] = set.tasks.map(t => {
    if (t.verify?.type === "expect_not_dispatched") {
      return { taskId: t.id, action: "open_new", estimatedTokens: 0 };
    }
    const { estimatedTokens } = estimateMultiStepTaskTokens("open_new", 0, t);
    return { taskId: t.id, action: "open_new", estimatedTokens };
  });
  const context = new Map<string, number>();
  const next: BenchTaskEstimate[] = set.tasks.map(t => {
    if (t.verify?.type === "expect_not_dispatched") {
      return { taskId: t.id, action: "open_new", estimatedTokens: 0 };
    }
    const key = workspaceKeyOf(t);
    const ctx = context.get(key);
    const isCold = Boolean(t.naturalWaitMs && t.naturalWaitMs >= 60 * 60_000);
    const action: DispatchAction = ctx === undefined ? "open_new" : isCold ? "resume_cold" : "resume_hot";
    const { estimatedTokens, addedContextTokens } = estimateMultiStepTaskTokens(action, ctx ?? 0, t);
    context.set(key, (ctx ?? 0) + addedContextTokens);
    return { taskId: t.id, action, estimatedTokens };
  });
  return summarize(fresh, next);
}

export function formatBenchEstimate(est: BenchRunEstimate, set: BenchTaskSet): string[] {
  const fmt = (n: number) => n.toLocaleString("en-US");
  const lines = [`任务集 ${set.name}：${set.tasks.length} 个任务，每个任务跑${est.modes.length === 2 ? "两" : est.modes.length}遍（${est.modes.map(m => BENCH_MODE_LABEL[m.mode]).join(" / ")}）`];
  for (const m of est.modes) {
    lines.push(`  ${BENCH_MODE_LABEL[m.mode]}（${m.mode}）：约 ${fmt(m.totalTokens)} Token`);
    for (const t of m.tasks) lines.push(`    - ${t.taskId}  ${t.action}  约 ${fmt(t.estimatedTokens)}`);
  }
  lines.push(`预计本次共约 ${fmt(est.totalTokens)} Token`);
  return lines;
}

export { TaskSetError as BenchTaskSetError };
