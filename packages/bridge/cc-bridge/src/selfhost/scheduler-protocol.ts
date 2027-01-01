import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { selfHostedComputerName } from "../bridge-profile.js";
import { EnvelopeCodec } from "../e2e/codec.js";
import type { SessionKeyStore } from "../e2e/key-store.js";
import type { GrokE2EKeys } from "../engine/grok/e2e-keys.js";
import { taskCard, type Work } from "../scheduler/index.js";
import { SCHEDULER_CHANNEL } from "./agent-engines.js";
import { SELF_HOSTED_GROK_SESSION } from "./grok-channel.js";
import { SelfHostedPushEndpoint } from "./push-endpoint.js";
import { PUSH_REGISTRATION, type PushFrame } from "./push-protocol.js";
import { SEQUENCE_RECOVERY, type SequenceFrame } from "./sequence-protocol.js";
import { SelfHostedSequenceRecovery } from "./sequence-recovery.js";

export const SCHEDULER_ENGINES = ["cc", "codex", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
export const SchedulerEngineIdSchema = z.enum(SCHEDULER_ENGINES);
export type SchedulerEngineId = z.infer<typeof SchedulerEngineIdSchema>;

export const SchedulerModeSchema = z.enum(["dryrun", "confirm", "auto"]);
export type SchedulerMode = z.infer<typeof SchedulerModeSchema>;

export const SchedulerPrefsSchema = z.strictObject({ order: z.array(SchedulerEngineIdSchema), off: z.array(SchedulerEngineIdSchema) });
export type SchedulerPrefs = z.infer<typeof SchedulerPrefsSchema>;

export const UsageViewSchema = z.strictObject({ input: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number() });
export type UsageView = z.infer<typeof UsageViewSchema>;

export const WorkOrderViewSchema = z.strictObject({
  goal: z.string(), deliverable: z.string(), done: z.array(z.string()), scope: z.array(z.string()), askWhen: z.array(z.string()),
});
export type WorkOrderView = z.infer<typeof WorkOrderViewSchema>;

export const StepKindSchema = z.enum(["plan", "research", "code", "write", "review", "test", "external", "gate"]);
export const StepSizeSchema = z.enum(["S", "M", "L"]);
export const StepStatusSchema = z.enum(["wait", "queued", "run", "done", "failed", "you"]);
export const StepOriginSchema = z.enum(["plan", "gate", "redo", "replan", "next"]);
export const AskReasonSchema = z.enum(["accept", "redo_limit", "budget", "bad_check", "timeout", "scope", "dep"]);

export const StepViewSchema = z.strictObject({
  matterId: z.string().optional(), planId: z.string().optional(), matterRevision: z.number().int().optional(),
  acceptanceDigest: z.string().optional(), fullLength: z.number().optional(), truncated: z.boolean().optional(),
  id: z.string(), i: z.number(), act: z.string(), kind: StepKindSchema, size: StepSizeSchema,
  brief: z.string(), inputs: z.array(z.number()), acceptance: z.string(), status: StepStatusSchema,
  proposed: SchedulerEngineIdSchema.optional(), proposedWhy: z.string().optional(),
  engine: SchedulerEngineIdSchema.optional(), model: z.string().max(192).optional(), why: z.string().optional(),
  live: z.string().optional(), out: z.string().optional(), detail: z.string().optional(), error: z.string().optional(),
  usage: UsageViewSchema.nullable().optional(), costUsd: z.number().nullable().optional(),
  startedAt: z.number().optional(), endedAt: z.number().optional(), queuedUntil: z.number().nullable().optional(),
  holdId: z.string().optional(), origin: StepOriginSchema.optional(), proposedBy: SchedulerEngineIdSchema.optional(),
  round: z.number().optional(),
  check: z.strictObject({ pass: z.boolean(), problems: z.array(z.string()), asks: z.array(z.string()).optional() }).optional(),
  verify: z.strictObject({ ok: z.boolean().nullable(), facts: z.array(z.string()) }).optional(),
  reason: AskReasonSchema.optional(), avoid: z.array(SchedulerEngineIdSchema).optional(),
  retryOn: SchedulerEngineIdSchema.optional(), flaky: z.number().optional(), superseded: z.boolean().optional(),
  changed: z.array(z.string()).optional(), outside: z.array(z.string()).optional(), dep: z.string().optional(),
  followup: z.boolean().optional(), nature: z.enum(["rework", "new_request", "返工", "新要求"]).optional(),
});
export type StepView = z.infer<typeof StepViewSchema>;

export const ChangeKindSchema = z.enum(["reassign", "redo", "replan", "budget", "timeout", "down", "limit", "ask", "owner", "scope", "late", "dep", "pledge"]);
export const WorkChangeViewSchema = z.strictObject({
  at: z.number(), text: z.string(), kind: ChangeKindSchema.optional(),
  by: z.union([z.literal("next"), SchedulerEngineIdSchema]).optional(),
});
export type WorkChangeView = z.infer<typeof WorkChangeViewSchema>;

export const PledgeBreachViewSchema = z.strictObject({ at: z.number(), kind: z.enum(["late", "scope", "check", "you"]), text: z.string() });
export const PledgeRevisionViewSchema = z.strictObject({ at: z.number(), why: z.string(), by: z.string() });
export const PledgeViewSchema = z.strictObject({
  id: z.string(), who: z.string(), workId: z.string().optional(), cwd: z.string(), make: z.string(),
  minutes: z.number().optional(), by: z.number().optional(), touch: z.array(z.string()).optional(),
  given: z.array(z.string()), madeAt: z.number(), madeBy: z.enum(["owner", "next", "you"]),
  status: z.enum(["live", "kept", "dropped"]), breaches: z.array(PledgeBreachViewSchema),
  revisions: z.array(PledgeRevisionViewSchema), keptAt: z.number().optional(), usedMs: z.number().optional(),
});
export type PledgeView = z.infer<typeof PledgeViewSchema>;

export const WorkStatusSchema = z.enum(["planning", "planned", "running", "queued", "waiting_you", "done", "failed", "cancelled"]);
const BillingRouteViewSchema = z.strictObject({
  engine: SchedulerEngineIdSchema,
  label: z.string().min(1).max(120),
  model: z.string().max(192).optional(),
});
export type BillingRouteView = z.infer<typeof BillingRouteViewSchema>;

const BillingRecoverySchema = z.strictObject({
  engine: SchedulerEngineIdSchema,
  phase: z.enum(["plan", "pledge", "step"]),
  code: z.string().max(64),
  stepId: z.string().max(200).optional(),
  act: z.string().max(160).optional(),
  canRetry: z.boolean(),
  original: BillingRouteViewSchema.optional(),
  replacement: z.strictObject({
    route: BillingRouteViewSchema,
    confirmation: z.string().regex(/^[a-f0-9]{64}$/),
  }).optional(),
});

// The card for a piece of work, worked out once by the scheduling core for every interface: an interface draws
// these lines and, for an action, sends back the command it was given. It never works the rules out itself.
const TaskCardCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("go"), workId: z.string() }),
  z.strictObject({ type: z.literal("cancel"), workId: z.string() }),
  z.strictObject({ type: z.literal("follow_up"), workId: z.string(), matterId: z.string().optional(), matterRevision: z.number().int().positive().optional() }),
  z.strictObject({ type: z.literal("give"), workId: z.string(), to: SchedulerEngineIdSchema }),
  z.strictObject({ type: z.literal("rate"), workId: z.string(), rating: z.enum(["up", "down"]).nullable(), want: SchedulerEngineIdSchema.optional() }),
]);
export type TaskCardCommand = z.infer<typeof TaskCardCommandSchema>;
const TaskCardAgent = { id: SchedulerEngineIdSchema, name: z.string().max(60) };
export const TaskCardSchema = z.strictObject({
  workId: z.string(), title: z.string(), status: WorkStatusSchema,
  owner: z.strictObject({ ...TaskCardAgent, why: z.string() }).optional(),
  error: z.string().optional(),
  steps: z.array(z.strictObject({ act: z.string(), state: z.enum(["done", "working", "failed", "waiting"]), live: z.string().optional() })),
  result: z.strictObject({ text: z.string(), changed: z.array(z.string()) }).optional(),
  go: TaskCardCommandSchema.optional(), cancel: TaskCardCommandSchema.optional(), followUp: TaskCardCommandSchema.optional(),
  giveTo: z.array(z.strictObject({ ...TaskCardAgent, command: TaskCardCommandSchema })).max(11),
  rating: z.strictObject({
    value: z.enum(["up", "down"]).optional(), up: TaskCardCommandSchema, down: TaskCardCommandSchema,
    wantChoices: z.array(z.strictObject({ ...TaskCardAgent, chosen: z.boolean(), command: TaskCardCommandSchema })).max(11),
    want: z.strictObject(TaskCardAgent).optional(),
  }).optional(),
});
export type TaskCardView = z.infer<typeof TaskCardSchema>;

export const WorkViewSchema = z.strictObject({
  pendingOperations: z.array(z.strictObject({ operationId: z.string(), dispatchId: z.string() })).optional(),
  pendingReportId: z.string().optional(),
  plannerUsageIncomplete: z.boolean().optional(), executionUsageIncomplete: z.boolean().optional(),
  reportDigest: z.string().optional(), reportLength: z.number().optional(), reportTruncated: z.boolean().optional(),
  matterId: z.string().optional(), matterRevision: z.number().int().positive().optional(),
  clarificationQuestions: z.array(z.string()).optional(),
  report: z.strictObject({ reportId: z.string(), originSessionKey: z.string(), matterId: z.string(), matterRevision: z.number(), text: z.string() }).optional(),
  id: z.string(), text: z.string(), cwd: z.string(), workdir: z.string(), title: z.string(),
  status: WorkStatusSchema, createdAt: z.number(), prefer: z.array(SchedulerEngineIdSchema),
  planner: z.strictObject({ engine: SchedulerEngineIdSchema, why: z.string(), usage: UsageViewSchema.nullable().optional() }).optional(),
  owner: SchedulerEngineIdSchema.optional(), ownerWhy: z.string().optional(), cant: z.array(SchedulerEngineIdSchema).optional(),
  order: WorkOrderViewSchema.optional(), promising: SchedulerEngineIdSchema.optional(), pledge: PledgeViewSchema.optional(),
  go: z.boolean(), used: z.number().nullable().optional(), knownUsedTokens: z.number().optional(), usageIncomplete: z.boolean().optional(),
  budgetGeneration: z.number().optional(),
  pendingBudgetRequest: z.strictObject({ planId: z.string(), matterRevision: z.number(), challengeDigest: z.string(), oldMaxTokens: z.number(), suggestedNewMaxTokens: z.number(), budgetGeneration: z.number() }).optional(),
  budget: z.number().optional(), replans: z.number().optional(),
  acceptedDespiteCheck: z.boolean().optional(), verdict: z.enum(["good", "edit", "redo"]).optional(),
  // Who it was given to, as a decision: written down once, and what the user said about it (thumbs, who they would rather have had).
  decided: z.boolean().optional(), routeRating: z.enum(["up", "down"]).optional(), routeWant: SchedulerEngineIdSchema.optional(),
  replaces: z.string().max(200).optional(), decidedBy: z.string().max(40).optional(),
  model: z.string().max(192).optional(), reviewModel: z.string().max(192).optional(),
  card: TaskCardSchema.optional(),
  error: z.string().optional(), followups: z.array(z.strictObject({ text: z.string(), at: z.number(), n: z.number().optional() })).optional(),
  steps: z.array(StepViewSchema), changes: z.array(WorkChangeViewSchema),
  billingRoutes: z.array(BillingRouteViewSchema).max(8).optional(),
  billingRecovery: BillingRecoverySchema.optional(),
});
export type WorkView = z.infer<typeof WorkViewSchema>;

export const KeepRecordViewSchema = z.strictObject({ total: z.number(), clean: z.number(), late: z.number(), ratio: z.number().nullable() });
export type KeepRecordView = z.infer<typeof KeepRecordViewSchema>;

export const AgentKindFactsViewSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  firstPass: z.number().int().nonnegative(),
  firstPassRate: z.number().min(0).max(1),
});
export const AgentEndToEndFactsViewSchema = z.strictObject({
  completedWorks: z.number().int().nonnegative(),
  reworkedWorks: z.number().int().nonnegative(),
  avgDurationMs: z.number().nonnegative().nullable(),
  avgTotalTokens: z.number().nonnegative().nullable(),
  avgWorkOnlyTokens: z.number().nonnegative().nullable(),
  avgSteps: z.number().nonnegative(),
});
export const AgentFactsViewSchema = z.strictObject({
  byKind: z.partialRecord(z.enum(["plan", "research", "code", "write", "review", "test", "external"]), AgentKindFactsViewSchema),
  endToEnd: AgentEndToEndFactsViewSchema,
});
export type AgentFactsView = z.infer<typeof AgentFactsViewSchema>;

export const QuotaWindowViewSchema = z.strictObject({
  id: z.string(), label: z.string(), usedPercent: z.number().nullable(), resetsAt: z.number().nullable(),
  lengthMinutes: z.number(), remaining: z.number().nullable(), held: z.number(), effective: z.number().nullable(),
  resetsInMs: z.number().nullable(), refilled: z.boolean(),
});
export type QuotaWindowView = z.infer<typeof QuotaWindowViewSchema>;

export const TideHoldViewSchema = z.strictObject({
  id: z.string(), engine: SchedulerEngineIdSchema, stepId: z.string(), size: StepSizeSchema, createdAt: z.number(), endedAt: z.number().nullable(),
});
export type TideHoldView = z.infer<typeof TideHoldViewSchema>;

const QuotaBalanceViewSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: z.string().max(64).regex(/^-?(?:\d+(?:\.\d+)?|\.\d+)$/),
});

export const EngineTideViewSchema = z.strictObject({
  engine: SchedulerEngineIdSchema, plan: z.string().optional(),
  provider: z.string().optional(),
  balances: z.array(QuotaBalanceViewSchema).max(16).optional(),
  sourceMode: z.enum(["subscription", "byok", "unknown"]).optional(),
  freshness: z.enum(["fresh", "stale", "unknown"]),
  observedAt: z.number().nullable(), sourceAt: z.number().nullable(),
  error: z.string().optional(), retryAt: z.number().nullable(), exhaustedUntil: z.number().nullable(),
  windows: z.array(QuotaWindowViewSchema), holds: z.array(TideHoldViewSchema),
});
export type EngineTideView = z.infer<typeof EngineTideViewSchema>;

const BoundedId = z.string().min(1).max(200);
export const SchedulerSnapshotSchema = z.strictObject({
  version: z.literal(1), now: z.number(), mode: SchedulerModeSchema,
  // Present only for explicitly scoped hosts. An empty list is view only.
  scope: z.strictObject({ engines: z.array(SchedulerEngineIdSchema), canPlan: z.boolean() }).optional(),
  prefs: SchedulerPrefsSchema, picked: z.array(SchedulerEngineIdSchema),
  down: z.partialRecord(SchedulerEngineIdSchema, z.strictObject({ until: z.number(), why: z.string() })),
  works: z.array(WorkViewSchema), pledges: z.array(PledgeViewSchema),
  keep: z.record(z.string(), KeepRecordViewSchema),
  agentFacts: z.partialRecord(SchedulerEngineIdSchema, AgentFactsViewSchema).optional(),
  tide: z.array(EngineTideViewSchema),
  nextRise: z.number().nullable(),
  omittedActiveWorks: z.number().int().nonnegative().optional(),
  omittedHistoryWorks: z.number().int().nonnegative().optional(),
  omittedWorks: z.number().int().nonnegative().optional(),
  workIndex: z.strictObject({ ids: z.array(BoundedId).max(200), offset: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
});
export type SchedulerSnapshot = z.infer<typeof SchedulerSnapshotSchema>;

export const SchedulerEventKindSchema = z.enum(["work_updated", "pledge_updated", "tide_updated", "command_receipt", "origin_report"]);
export type SchedulerEventKind = z.infer<typeof SchedulerEventKindSchema>;

const NonEmpty = z.string().min(1);
const PositiveInt = z.number().int().positive();

const OriginTransfer = z.strictObject({
  originSessionKey: BoundedId, reportId: BoundedId, matterId: BoundedId, matterRevision: PositiveInt,
  transferId: BoundedId, chunkIndex: z.number().int().nonnegative(), chunkCount: z.number().int().min(0).max(512),
  totalLength: z.number().int().min(0).max(32 * 1024 * 1024), digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  chunk: z.string().max(65536).optional(), control: z.enum(["commit", "cancel"]).optional(),
});
export type OriginTransferFrame = z.infer<typeof OriginTransfer>;
export const SchedulerOutboundPayloadSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("scheduler_snapshot"), revision: z.number().int().nonnegative(), snapshot: SchedulerSnapshotSchema }),
  z.strictObject({
    type: z.literal("scheduler_event"), revision: z.number().int().nonnegative(), kind: SchedulerEventKindSchema,
    origin: OriginTransfer.optional(),
    requestId: BoundedId.optional(), ok: z.boolean().optional(), error: z.string().optional(),
    page: z.strictObject({ text: z.string(), offset: z.number(), fullLength: z.number(), digest: z.string(), stepId: z.string() }).optional(),
    workId: BoundedId.optional(), snapshot: SchedulerSnapshotSchema.optional(),
  }),
]);
export type SchedulerOutboundPayload = z.infer<typeof SchedulerOutboundPayloadSchema>;

export const SchedulerInboundPayloadSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("scheduler_origin_result"), requestId: BoundedId, originSessionKey: BoundedId,
    reportId: BoundedId, transferId: BoundedId, chunkIndex: z.number().int().nonnegative(),
    actualMessageCountForReportId: z.number().int().nonnegative().optional(), storedDigest: z.string().length(64).optional() }),
  z.strictObject({ type: z.literal("scheduler_get_snapshot"), requestId: BoundedId, workId: BoundedId.optional(), workOffset: z.number().int().nonnegative().optional() }),
  z.strictObject({ type: z.literal("scheduler_poll_origin_report"), requestId: BoundedId, workId: BoundedId, reportId: BoundedId,
    originSessionKey: BoundedId, offset: z.number().int().nonnegative(), limit: PositiveInt.max(16384) }),
  z.strictObject({ type: z.literal("scheduler_read_acceptance"), requestId: BoundedId, workId: BoundedId, stepId: BoundedId,
    acceptanceDigest: BoundedId, offset: z.number().int().nonnegative(), limit: PositiveInt.max(16384) }),
  z.strictObject({ type: z.literal("scheduler_report_recheck"), requestId: BoundedId, workId: BoundedId }),
  z.strictObject({ type: z.literal("scheduler_budget_approve"), requestId: BoundedId, workId: BoundedId,
    expectedPlanId: BoundedId.optional(), expectedMatterRevision: PositiveInt.optional(), expectedChallengeDigest: z.string().length(64).optional(),
    oldMaxTokens: PositiveInt, newMaxTokens: PositiveInt, budgetGeneration: PositiveInt, decision: z.enum(["allow", "deny"]) }),
  z.strictObject({ type: z.literal("scheduler_work_create"), originSessionKey: z.string().trim().min(1).max(200).optional(), requestId: BoundedId, text: NonEmpty, cwd: z.string().optional(), prefer: z.array(SchedulerEngineIdSchema).optional(), budget: PositiveInt.optional() }),
  z.strictObject({ type: z.literal("scheduler_work_go"), requestId: BoundedId, workId: BoundedId }),
  z.strictObject({
    type: z.literal("scheduler_work_approve"),
    requestId: BoundedId,
    workId: BoundedId,
    stepId: BoundedId,
    expectedRevision: z.number().int().nonnegative(),
    expectedReason: AskReasonSchema.optional(), expectedAcceptanceDigest: z.string().max(64).optional(), expectedMatterRevision: PositiveInt.optional(),
    expectedToolBrief: z.string().max(16_384).optional(),
    decision: z.enum(["allow", "deny"]),
    expectedOutside: z.array(z.string()).max(200).optional(),
    expectedScope: z.array(z.string()).max(200).optional(),
  }),
  z.strictObject({
    type: z.literal("scheduler_work_retry"), requestId: BoundedId, workId: BoundedId, stepId: BoundedId.optional(),
    billingConfirmation: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  z.strictObject({ type: z.literal("scheduler_usage_recheck"), requestId: BoundedId, workId: BoundedId }),
  z.strictObject({ type: z.literal("scheduler_review_attest"), requestId: BoundedId, workId: BoundedId, stepId: BoundedId,
    decision: z.enum(["allow", "deny"]).optional(), expectedRevision: z.number().int().nonnegative(), expectedAcceptanceDigest: z.string().length(64),
    expectedMatterRevision: PositiveInt, expectedScope: z.array(z.string()).max(200).optional() }),
  z.strictObject({ type: z.literal("scheduler_review_recheck"), requestId: BoundedId, workId: BoundedId, stepId: BoundedId }),
  z.strictObject({ type: z.literal("scheduler_work_cancel"), requestId: BoundedId, workId: BoundedId }),
  z.strictObject({ type: z.literal("scheduler_work_verdict"), requestId: BoundedId, workId: BoundedId, verdict: z.enum(["good", "edit", "redo"]) }),
  z.strictObject({ type: z.literal("scheduler_work_followup"), requestId: BoundedId, workId: BoundedId, text: NonEmpty, matterId: BoundedId.optional(), matterRevision: z.number().int().positive().optional() }),
  // Thumbs up / down on who the work was given to (null takes it back); with a thumbs down, optionally who the user would rather have had.
  z.strictObject({ type: z.literal("scheduler_work_rate"), requestId: BoundedId, workId: BoundedId, rating: z.enum(["up", "down"]).nullable(), want: SchedulerEngineIdSchema.optional() }),
  // The user hands the work to another agent: what is in hand stops and the same request starts again with them.
  z.strictObject({ type: z.literal("scheduler_work_give"), requestId: BoundedId, workId: BoundedId, to: SchedulerEngineIdSchema }),
  z.strictObject({ type: z.literal("scheduler_set_mode"), requestId: BoundedId, mode: SchedulerModeSchema }),
  z.strictObject({ type: z.literal("scheduler_set_prefs"), requestId: BoundedId, order: z.array(SchedulerEngineIdSchema).optional(), off: z.array(SchedulerEngineIdSchema).optional() }),
  z.strictObject({ type: z.literal("scheduler_set_picked"), requestId: BoundedId, picked: z.array(SchedulerEngineIdSchema) }),
  z.strictObject({ type: z.literal("scheduler_tide_refresh"), requestId: BoundedId, engines: z.array(SchedulerEngineIdSchema).optional() }),
  z.strictObject({ type: z.literal("scheduler_pledge_make"), originSessionKey: BoundedId.optional(), requestId: BoundedId, who: NonEmpty, make: NonEmpty, minutes: PositiveInt, cwd: z.string().optional(), touch: z.array(z.string()).optional(), given: z.array(z.string()).optional() }),
  z.strictObject({ type: z.literal("scheduler_pledge_revise"), requestId: BoundedId, pledgeId: BoundedId, why: NonEmpty, minutes: PositiveInt.optional(), make: NonEmpty.optional(), touch: z.array(z.string()).optional(), given: z.array(z.string()).optional() }),
  z.strictObject({ type: z.literal("scheduler_pledge_keep"), requestId: BoundedId, pledgeId: BoundedId }),
  z.strictObject({ type: z.literal("scheduler_pledge_drop"), requestId: BoundedId, pledgeId: BoundedId, why: z.string().optional() }),
]);
export type SchedulerInboundPayload = z.infer<typeof SchedulerInboundPayloadSchema>;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function parseSchedulerSnapshot(value: unknown): SchedulerSnapshot {
  const parsed = SchedulerSnapshotSchema.safeParse(value);
  if (!parsed.success) throw new Error("selfhost_scheduler_frame_rejected");
  return parsed.data;
}

export function parseSchedulerOutboundPayload(value: unknown): SchedulerOutboundPayload {
  if (!record(value) || typeof value.type !== "string" || !value.type.startsWith("scheduler_")) {
    throw new Error("selfhost_scheduler_frame_rejected");
  }
  const parsed = SchedulerOutboundPayloadSchema.safeParse(value);
  if (!parsed.success) throw new Error("selfhost_scheduler_frame_rejected");
  return parsed.data;
}

export function parseSchedulerInboundPayload(value: unknown): SchedulerInboundPayload {
  if (!record(value) || typeof value.type !== "string" || !value.type.startsWith("scheduler_")) {
    throw new Error("selfhost_scheduler_frame_rejected");
  }
  const parsed = SchedulerInboundPayloadSchema.safeParse(value);
  if (!parsed.success) throw new Error("selfhost_scheduler_frame_rejected");
  return parsed.data;
}

export const MAX_SCHEDULER_WIRE_BYTES = 1_500_000;
const MAX_PLAINTEXT_BYTES = 1_080_000;
const ACTIVE_WORK_STATUSES = new Set<string>(["planning", "planned", "running", "queued", "waiting_you"]);
const STATUS_PRIORITY: Record<string, number> = { waiting_you: 0, failed: 1, running: 2, planning: 3, queued: 4, planned: 5 };
const actionable = (work: WorkView) => !!(work.billingRecovery || work.pendingBudgetRequest || work.pendingReportId || work.steps.some(s => s.status === "you"));
const activeWork = (work: WorkView) => ACTIVE_WORK_STATUSES.has(work.status) || actionable(work);

function trimStr(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function trimId(value: string, max = 200): string {
  const sliced = value.slice(0, max);
  return sliced.length > 0 ? sliced : "_";
}

function preserveGateOutside(items: readonly string[]): string[] {
  return items.slice(0, 200).map(x => trimStr(x, 4096) ?? "");
}

function selectStepsForLevel3(steps: StepView[]): StepView[] {
  if (steps.length <= 12) return steps;
  const chosen = new Set<number>();
  for (let idx = 0; idx < steps.length && chosen.size < 12; idx++) {
    if (steps[idx]!.status === "you") chosen.add(idx);
  }
  for (let idx = 0; idx < steps.length && chosen.size < 12; idx++) {
    if (steps[idx]!.status === "run") chosen.add(idx);
  }
  for (let idx = steps.length - 1; idx >= 0 && chosen.size < 12; idx--) {
    chosen.add(idx);
  }
  return steps.filter((_, idx) => chosen.has(idx));
}

function sanitizeFiniteJson(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (Array.isArray(value)) return value.map(sanitizeFiniteJson);
  if (record(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeFiniteJson(v);
    return out;
  }
  return value;
}

function salvagePledge(raw: unknown): PledgeView | null {
  const direct = PledgeViewSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (!record(raw)) return null;
  const breaches = Array.isArray(raw.breaches) ? raw.breaches.flatMap(b => { const r = PledgeBreachViewSchema.safeParse(b); return r.success ? [r.data] : []; }) : [];
  const revisions = Array.isArray(raw.revisions) ? raw.revisions.flatMap(rv => { const r = PledgeRevisionViewSchema.safeParse(rv); return r.success ? [r.data] : []; }) : [];
  const repaired = PledgeViewSchema.safeParse({ ...raw, breaches, revisions });
  return repaired.success ? repaired.data : null;
}

function salvageEngineTide(raw: unknown): EngineTideView | null {
  const direct = EngineTideViewSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (!record(raw)) return null;
  const windows = Array.isArray(raw.windows) ? raw.windows.flatMap(w => { const r = QuotaWindowViewSchema.safeParse(w); return r.success ? [r.data] : []; }) : [];
  const holds = Array.isArray(raw.holds) ? raw.holds.flatMap(h => { const r = TideHoldViewSchema.safeParse(h); return r.success ? [r.data] : []; }) : [];
  const balances = Array.isArray(raw.balances) ? raw.balances.flatMap(balance => {
    const parsed = QuotaBalanceViewSchema.safeParse(balance);
    return parsed.success ? [parsed.data] : [];
  }).slice(0, 16) : undefined;
  const repaired = EngineTideViewSchema.safeParse({ ...raw, windows, holds, ...(raw.balances === undefined ? {} : { balances }) });
  return repaired.success ? repaired.data : null;
}

function salvageWork(raw: unknown): WorkView | null {
  const direct = WorkViewSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (!record(raw)) return null;
  const changes = Array.isArray(raw.changes) ? raw.changes.flatMap(c => { const r = WorkChangeViewSchema.safeParse(c); return r.success ? [r.data] : []; }) : [];
  const steps = Array.isArray(raw.steps) ? raw.steps.flatMap(s => { const r = StepViewSchema.safeParse(s); return r.success ? [r.data] : []; }) : [];
  const candidate: Record<string, unknown> = { ...raw, changes, steps };
  if (raw.pledge !== undefined) {
    const p = salvagePledge(raw.pledge);
    if (p) candidate.pledge = p;
    else delete candidate.pledge;
  }
  const repaired = WorkViewSchema.safeParse(candidate);
  return repaired.success ? repaired.data : null;
}

export function sanitizeSchedulerSnapshot(raw: unknown): SchedulerSnapshot {
  const base = sanitizeFiniteJson(raw);
  const full = SchedulerSnapshotSchema.safeParse(base);
  if (full.success) return full.data;
  if (!record(base)) throw new Error("selfhost_scheduler_frame_rejected");
  const works = Array.isArray(base.works) ? base.works.flatMap(w => { const r = salvageWork(w); return r ? [r] : []; }) : [];
  const pledges = Array.isArray(base.pledges) ? base.pledges.flatMap(p => { const r = salvagePledge(p); return r ? [r] : []; }) : [];
  const tide = Array.isArray(base.tide) ? base.tide.flatMap(t => { const r = salvageEngineTide(t); return r ? [r] : []; }) : [];
  const repaired = SchedulerSnapshotSchema.safeParse({ ...base, works, pledges, tide });
  if (!repaired.success) throw new Error("selfhost_scheduler_frame_rejected");
  return repaired.data;
}

export function reportPreview(work: Pick<WorkView, "report" | "reportLength" | "reportDigest">, limit = 4096) {
  const report = work.report!;
  const reportLength = work.reportLength ?? report.text.length;
  return { report: { ...report, text: report.text.slice(0, limit) }, reportLength, reportTruncated: reportLength > limit,
    reportDigest: work.reportDigest ?? createHash("sha256").update(report.text).digest("hex") };
}

export function gateDocument(step: StepView, work: WorkView) {
  return JSON.stringify({ workId: work.id, stepId: step.id, reason: step.reason ?? null, act: step.act, brief: step.brief,
    cwd: work.cwd, scope: work.order?.scope ?? [], outside: step.outside ?? [], matterRevision: work.matterRevision ?? null });
}

export function gatePreview(step: StepView, work: WorkView, actLimit: number, briefLimit: number, cwdLimit = Infinity) {
  if (step.reason === "accept") return acceptancePreview(step, briefLimit);
  const document = gateDocument(step, work);
  const clipped = (items?: string[]) => !!items && (items.length > 200 || items.some(item => item.length > 4096));
  const limit = step.id.startsWith("tool-") ? 16384 : briefLimit;
  return { acceptanceDigest: step.acceptanceDigest ?? createHash("sha256").update(document).digest("hex"),
    matterRevision: work.matterRevision, fullLength: step.fullLength ?? document.length,
    truncated: !!step.truncated || step.act.length > actLimit || step.brief.length > limit ||
      work.cwd.length > cwdLimit || clipped(work.order?.scope) || clipped(step.outside), brief: step.brief.slice(0, limit) };
}

export function acceptancePreview(step: StepView, limit = 4096) {
  const fullLength = step.fullLength ?? step.brief.length;
  return { acceptanceDigest: step.acceptanceDigest, matterId: step.matterId, planId: step.planId,
    matterRevision: step.matterRevision, brief: step.brief.slice(0, limit), fullLength, truncated: fullLength > limit };
}

export function compactSchedulerSnapshot(snapshot: SchedulerSnapshot, level = 0, maxWorksCap = Infinity): SchedulerSnapshot {
  const maxHistoryWorks = level === 0 ? 50 : level === 1 ? 15 : 0;
  const maxDetail = level === 0 ? 1200 : level === 1 ? 300 : 0;
  const maxBrief = level === 0 ? 600 : level === 1 ? 240 : level === 2 ? 120 : level === 3 ? 60 : 0;
  const maxOut = level === 0 ? 240 : level <= 2 ? 120 : level === 3 ? 60 : 0;
  const maxText = level === 0 ? 1000 : level === 1 ? 400 : level === 2 ? 160 : level === 3 ? 80 : 16;
  const maxTitle = level <= 1 ? 120 : level === 2 ? 80 : level === 3 ? 48 : 20;
  const maxPath = level <= 1 ? 512 : level === 2 ? 256 : level === 3 ? 160 : 0;
  const maxShort = level <= 1 ? 200 : level === 2 ? 120 : level === 3 ? 60 : 24;
  const maxChanges = level === 0 ? 24 : level === 1 ? 12 : level === 2 ? 4 : 0;
  const maxEndedPledges = level === 0 ? 12 : level === 1 ? 6 : 0;
  const maxPledgeEvents = level === 0 ? 16 : level === 1 ? 8 : level === 2 ? 2 : 0;
  const maxHolds = level === 0 ? 32 : level === 1 ? 16 : level === 2 ? 8 : 0;

  const activeWorks = snapshot.works
    .filter(activeWork)
    .sort((a, b) => Number(actionable(b)) - Number(actionable(a)) || (STATUS_PRIORITY[a.status] ?? 9) - (STATUS_PRIORITY[b.status] ?? 9) || b.createdAt - a.createdAt);
  const endedWorks = snapshot.works.filter(w => !activeWork(w)).slice(0, maxHistoryWorks);
  const candidatePool = [...activeWorks, ...endedWorks];
  const selectedWorks = candidatePool.slice(0, maxWorksCap).sort((a, b) => b.createdAt - a.createdAt);
  const selectedActive = selectedWorks.filter(activeWork).length;
  const omittedActiveWorks = activeWorks.length - selectedActive + (snapshot.omittedActiveWorks ?? 0);
  const omittedHistoryWorks = snapshot.works.length - activeWorks.length - (selectedWorks.length - selectedActive) + (snapshot.omittedHistoryWorks ?? 0);
  const omittedWorks = snapshot.works.length - selectedWorks.length + (snapshot.omittedWorks ?? 0);

  const trimPledge = (p: PledgeView): PledgeView => ({
    ...p,
    id: trimId(p.id, 200),
    who: trimStr(p.who, 60) ?? "",
    ...(p.workId !== undefined ? { workId: trimId(p.workId, 200) } : {}),
    cwd: trimStr(p.cwd, Math.max(maxPath, 64)) ?? "",
    make: trimStr(p.make, level >= 3 ? 80 : 160) ?? "",
    ...(p.touch ? { touch: p.touch.slice(0, level >= 3 ? 8 : 20).map(x => trimStr(x, 120) ?? "") } : {}),
    given: p.given.slice(0, level >= 3 ? 4 : 8).map(x => trimStr(x, 120) ?? ""),
    breaches: maxPledgeEvents > 0 ? p.breaches.slice(-maxPledgeEvents).map(b => ({ ...b, text: trimStr(b.text, 120) ?? "" })) : [],
    revisions: maxPledgeEvents > 0 ? p.revisions.slice(-maxPledgeEvents).map(r => ({ ...r, why: trimStr(r.why, 120) ?? "", by: trimStr(r.by, 40) ?? "" })) : [],
  });
  const livePledges = level >= 4 ? [] : snapshot.pledges.filter(p => p.status === "live").slice(0, level >= 3 ? 64 : 200).map(trimPledge);
  const endedPledges = level >= 4 ? [] : snapshot.pledges.filter(p => p.status !== "live").slice(0, maxEndedPledges).map(trimPledge);

  const down: SchedulerSnapshot["down"] = {};
  for (const [eng, entry] of Object.entries(snapshot.down)) {
    if (entry) down[eng as SchedulerEngineId] = { until: entry.until, why: trimStr(entry.why, maxShort) ?? "" };
  }
  const keep: SchedulerSnapshot["keep"] = {};
  for (const [k, v] of Object.entries(snapshot.keep).slice(0, 24)) {
    keep[k.slice(0, 60)] = v;
  }

  return {
    ...snapshot,
    prefs: { order: snapshot.prefs.order.slice(0, 11), off: snapshot.prefs.off.slice(0, 11) },
    picked: snapshot.picked.slice(0, 11),
    down,
    keep,
    ...(omittedWorks > 0 ? { omittedWorks, omittedActiveWorks, omittedHistoryWorks, workIndex: snapshot.workIndex ?? {
      ids: snapshot.works.slice(0, 200).map(w => trimId(w.id, 200)), offset: 0, total: snapshot.works.length,
    } } : {}),
    works: selectedWorks.map(w => {
      const isActive = activeWork(w);
      if (level >= 4) {
        const gateOnly: StepView[] = w.steps.filter(s => s.status === "you").slice(0, 4).map(s => ({
          id: trimId(s.id, 200),
          i: s.i,
          act: trimStr(s.act, 120) ?? "",
          kind: s.kind,
          size: s.size,
          ...gatePreview(s, w, 120, 240, 200),
          inputs: [],
          acceptance: trimStr(s.acceptance, 80) ?? "",
          status: s.status,
          ...(s.reason ? { reason: s.reason } : {}),
          ...(s.outside ? { outside: preserveGateOutside(s.outside) } : {}),
          ...(s.dep !== undefined ? { dep: trimStr(s.dep, 200) } : {}),
          ...(s.check ? {
            check: {
              pass: s.check.pass,
              problems: s.check.problems.slice(0, 6).map(x => trimStr(x, 120) ?? ""),
              ...(s.check.asks ? { asks: s.check.asks.slice(0, 4).map(x => trimStr(x, 120) ?? "") } : {}),
            },
          } : {}),
        }));
        const needsConfirm = w.status === "waiting_you" || gateOnly.length > 0;
        return {
          id: trimId(w.id, 200),
          title: trimStr(w.title, maxTitle) ?? "",
          text: trimStr(w.text, maxText) ?? "",
          cwd: needsConfirm ? (trimStr(w.cwd, 200) ?? "") : "",
          workdir: needsConfirm ? (trimStr(w.workdir, 200) ?? "") : "",
          status: w.status,
          createdAt: w.createdAt,
          prefer: [],
          go: w.go,
          used: w.used, budget: w.budget, usageIncomplete: w.usageIncomplete, knownUsedTokens: w.knownUsedTokens,
          pendingReportId: w.pendingReportId, pendingBudgetRequest: w.pendingBudgetRequest, budgetGeneration: w.budgetGeneration,
          ...(w.owner ? { owner: w.owner } : {}),
          ...(w.error !== undefined ? { error: trimStr(w.error, 40) } : {}),
          ...(w.billingRecovery ? { billingRecovery: w.billingRecovery } : {}),
          ...(needsConfirm && w.order ? {
            order: {
              goal: trimStr(w.order.goal, 80) ?? "",
              deliverable: trimStr(w.order.deliverable, 80) ?? "",
              done: [],
              scope: w.order.scope.slice(0, 200).map(x => trimStr(x, 4096) ?? ""),
              askWhen: [],
            },
          } : {}),
          steps: gateOnly,
          changes: [],
        };
      }
      const rawSteps = level >= 3 ? selectStepsForLevel3(w.steps) : w.steps;
      const nextWork: WorkView = {
        ...w,
        ...(w.report && reportPreview(w, level ? 512 : 4096)),
        id: trimId(w.id, 200),
        prefer: w.prefer.slice(0, 11),
        ...(w.cant ? { cant: w.cant.slice(0, 11) } : {}),
        title: trimStr(w.title, maxTitle) ?? "",
        text: trimStr(w.text, maxText) ?? "",
        cwd: trimStr(w.cwd, maxPath) ?? "",
        workdir: trimStr(w.workdir, maxPath) ?? "",
        ...(w.error !== undefined ? { error: trimStr(w.error, maxShort) } : {}),
        ...(w.ownerWhy !== undefined ? { ownerWhy: trimStr(w.ownerWhy, maxShort) } : {}),
        ...(w.planner ? { planner: { ...w.planner, why: trimStr(w.planner.why, maxShort) ?? "" } } : {}),
        steps: rawSteps.map(s => {
          const isGate = s.status === "you";
          const detailLimit = isActive ? maxDetail : Math.min(maxDetail, 240);
          const briefLimit = isGate ? Math.max(maxBrief, 240) : isActive ? maxBrief : Math.min(maxBrief, 160);
          const actLimit = isGate ? Math.max(maxShort, 120) : maxShort;
          const nextStep: StepView = {
            ...s,
            id: trimId(s.id, 200),
            act: trimStr(s.act, actLimit) ?? "",
            ...(isGate ? gatePreview(s, w, actLimit, s.reason === "accept" ? (level ? 512 : 4096) : briefLimit, maxPath)
              : { brief: trimStr(s.brief, briefLimit) ?? "" }),
            acceptance: trimStr(s.acceptance, maxShort) ?? "",
            inputs: s.inputs.slice(0, 16),
            ...(s.avoid ? { avoid: s.avoid.slice(0, 11) } : {}),
            ...(s.holdId !== undefined ? { holdId: trimId(s.holdId, 200) } : {}),
            ...(s.dep !== undefined ? { dep: trimStr(s.dep, 120) } : {}),
            ...(s.proposedWhy !== undefined ? { proposedWhy: trimStr(s.proposedWhy, maxShort) } : {}),
            ...(s.why !== undefined ? { why: trimStr(s.why, maxShort) } : {}),
            ...(s.out !== undefined ? { out: trimStr(s.out, maxOut) } : {}),
            ...(s.live !== undefined ? { live: trimStr(s.live, 160) } : {}),
            ...(s.error !== undefined ? { error: trimStr(s.error, maxShort) } : {}),
            ...(s.changed ? { changed: s.changed.slice(0, 30).map(x => trimStr(x, 200) ?? "") } : {}),
            ...(s.outside ? { outside: isGate ? preserveGateOutside(s.outside) : s.outside.slice(0, 32).map(x => trimStr(x, 240) ?? "") } : {}),
            ...(s.check ? {
              check: {
                pass: s.check.pass,
                problems: s.check.problems.slice(0, 12).map(x => trimStr(x, Math.max(maxShort, 120)) ?? ""),
                ...(s.check.asks ? { asks: s.check.asks.slice(0, 6).map(x => trimStr(x, Math.max(maxShort, 120)) ?? "") } : {}),
              },
            } : {}),
            ...(s.verify ? {
              verify: {
                ok: s.verify.ok,
                facts: s.verify.facts.slice(0, 12).map(x => trimStr(x, maxShort) ?? ""),
              },
            } : {}),
          };
          if (detailLimit <= 0 || s.detail === undefined) delete nextStep.detail;
          else nextStep.detail = trimStr(s.detail, detailLimit);
          return nextStep;
        }),
        changes: maxChanges > 0 ? w.changes.slice(-maxChanges).map(c => ({ ...c, text: trimStr(c.text, 160) ?? "" })) : [],
      };
      if (w.order) {
        nextWork.order = {
          goal: trimStr(w.order.goal, maxShort) ?? "",
          deliverable: trimStr(w.order.deliverable, maxShort) ?? "",
          done: w.order.done.slice(0, 12).map(x => trimStr(x, maxShort) ?? ""),
          scope: (w.status === "waiting_you" ? w.order.scope.slice(0, 200).map(x => trimStr(x, 4096) ?? "") : w.order.scope.slice(0, 64).map(x => trimStr(x, 240) ?? "")),
          askWhen: w.order.askWhen.slice(0, 12).map(x => trimStr(x, maxShort) ?? ""),
        };
      }
      if (w.pledge) nextWork.pledge = trimPledge(w.pledge);
      if (w.followups) nextWork.followups = w.followups.slice(level >= 3 ? -2 : -8).map(f => ({ ...f, text: trimStr(f.text, maxShort) ?? "" }));
      // Built from the bounded work above, so the card's own text is bounded the same way.
      delete nextWork.card;
      nextWork.card = taskCard(nextWork as unknown as Work, { prefs: snapshot.prefs, mode: snapshot.mode, canAct: true });
      return nextWork;
    }),
    pledges: [...livePledges, ...endedPledges],
    tide: snapshot.tide.slice(0, 11).map(t => ({
      ...t,
      ...(t.plan !== undefined ? { plan: trimStr(t.plan, 60) } : {}),
      ...(t.provider !== undefined ? { provider: trimStr(t.provider, 60) } : {}),
      ...(t.error !== undefined ? { error: trimStr(t.error, maxShort) } : {}),
      windows: t.windows.slice(0, 8).map(win => ({ ...win, id: trimStr(win.id, 40) ?? "", label: trimStr(win.label, 60) ?? "" })),
      holds: maxHolds > 0 ? t.holds.slice(-maxHolds).map(h => ({ ...h, id: trimId(h.id, 200), stepId: trimId(h.stepId, 200) })) : [],
    })),
  };
}

export function boundOutboundPayload(payload: SchedulerOutboundPayload): SchedulerOutboundPayload {
  const sanitized: SchedulerOutboundPayload = payload.type === "scheduler_event" && payload.error !== undefined
    ? { ...payload, error: trimStr(payload.error, 400) }
    : payload;
  const pageLimit = 80;
  for (const level of [0, 1, 2, 3, 4]) {
    const candidate: SchedulerOutboundPayload = sanitized.type === "scheduler_snapshot"
      ? { ...sanitized, snapshot: compactSchedulerSnapshot(sanitized.snapshot, level, pageLimit) }
      : sanitized.snapshot
        ? { ...sanitized, snapshot: level >= 3 ? undefined : compactSchedulerSnapshot(sanitized.snapshot, level, pageLimit) }
        : sanitized;
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_PLAINTEXT_BYTES) return candidate;
  }
  if (sanitized.type === "scheduler_snapshot") {
    const reordered = sanitized.snapshot;
    let lo = 0, hi = Math.min(pageLimit, reordered.works.length);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const probe: SchedulerOutboundPayload = { ...sanitized, snapshot: compactSchedulerSnapshot(reordered, 4, mid) };
      if (Buffer.byteLength(JSON.stringify(probe), "utf8") <= MAX_PLAINTEXT_BYTES) lo = mid;
      else hi = mid - 1;
    }
    return { ...sanitized, snapshot: compactSchedulerSnapshot(reordered, 4, lo) };
  }
  return { ...sanitized, snapshot: undefined };
}

function gateSignature(reason?: string, outside?: readonly string[], scope?: readonly string[], toolBrief?: string, acceptanceDigest?: string, matterRevision?: number): string {
  return JSON.stringify({
    acceptanceDigest, matterRevision,
    ...(toolBrief === undefined ? {} : { toolBrief }),
    reason: reason ?? null,
    outside: outside ?? [],
    scope: scope ?? [],
  });
}

/** Full-frame E2E channel for scheduler state projection and control requests.
 * Reuses the outer v2 control envelope (`selfhost_grok_event` / `selfhost_grok_request`
 * on `__grok_control__`) while enforcing strict `scheduler_*` inner contracts. */
export class SelfHostedSchedulerChannel {
  private readonly codec: EnvelopeCodec;
  private ready = false;
  private generation = 0;
  private newProcess = true;
  private readonly sequenceRecovery: SelfHostedSequenceRecovery;
  private readonly push: SelfHostedPushEndpoint;
  private readonly deliveredPages = new Map<string, number>();
  private readonly sentGatesByRevision = new Map<number, Map<string, string>>();

  constructor(private readonly keys: GrokE2EKeys, private readonly store: SessionKeyStore, private readonly sender: string) {
    this.codec = new EnvelopeCodec(store, () => true, sender);
    const scope = () => {
      if (!this.ready) return null;
      const directory = keys.sequenceRecoveryDirectory?.();
      return directory?.engine === SCHEDULER_CHANNEL
        ? { ...directory, engine: directory.engine, bridgeId: sender, sourceDeviceId: sender, bridgeEpoch: this.codec.bridgeEpoch() }
        : null;
    };
    this.sequenceRecovery = new SelfHostedSequenceRecovery(store, scope);
    this.push = new SelfHostedPushEndpoint(store, scope, SCHEDULER_CHANNEL);
  }

  hello(): Record<string, unknown> {
    return {
      computerName: selfHostedComputerName(), e2eBridgeEpoch: this.codec.bridgeEpoch(), e2eSenderDeviceId: this.sender,
      sequenceRecovery: SEQUENCE_RECOVERY, pushRegistration: PUSH_REGISTRATION,
      protectedTransport: "selfhost-grok-v2", controlSessionId: SELF_HOSTED_GROK_SESSION,
    };
  }

  pause(): void {
    this.ready = false;
    this.generation += 1;
    this.sentGatesByRevision.clear();
    this.deliveredPages.clear();
  }
  recoverSequence(frame: unknown): SequenceFrame { return this.sequenceRecovery.handle(frame); }
  registerPush(frame: unknown, send: (reply: PushFrame) => void, log: (line: string) => void): void { this.push.respond(frame, send, log); }
  observeControl(frame: unknown): void { this.push.observeControl(frame); }
  readyForRevision(revision: unknown): boolean { return this.ready && revision === this.keys.peerRevision?.(); }
  canApproveGate(
    request: {
      workId: string;
      stepId: string;
      decision?: "allow" | "deny";
      expectedRevision: number;
      expectedReason?: string; expectedAcceptanceDigest?: string; expectedMatterRevision?: number;
      expectedToolBrief?: string;
      expectedOutside?: readonly string[];
      expectedScope?: readonly string[];
    },
    liveExpected: { acceptanceDigest?: string; matterRevision?: number; reason?: string; outside?: readonly string[]; scope?: readonly string[]; toolBrief?: string },
  ): boolean {
    if (!this.ready) return false;
    const revGates = this.sentGatesByRevision.get(request.expectedRevision);
    if (!revGates) return false;
    const deliveredSig = revGates.get(JSON.stringify([request.workId, request.stepId]));
    if (!deliveredSig) return false;
    if (request.decision === "deny") {
      const delivered = JSON.parse(deliveredSig);
      return !!request.expectedAcceptanceDigest && request.expectedAcceptanceDigest === delivered.acceptanceDigest &&
        request.expectedAcceptanceDigest === liveExpected.acceptanceDigest;
    }
    if (JSON.parse(deliveredSig).incomplete) return false;
    const clientSig = gateSignature(request.expectedReason, request.expectedOutside, request.expectedScope, request.expectedToolBrief, request.expectedAcceptanceDigest, request.expectedMatterRevision);
    const clipped = (values?: readonly string[]) => values && preserveGateOutside(values);
    const liveSig = gateSignature(liveExpected.reason, clipped(liveExpected.outside), clipped(liveExpected.scope), liveExpected.toolBrief?.slice(0, 16384), liveExpected.acceptanceDigest, liveExpected.matterRevision);
    return deliveredSig === clientSig && clientSig === liveSig;
  }

  async synchronize(signal?: AbortSignal): Promise<void> {
    const generation = ++this.generation;
    this.ready = false;
    this.sentGatesByRevision.clear();
    this.deliveredPages.clear();
    await this.keys.syncFromCloud(signal);
    signal?.throwIfAborted();
    if (this.newProcess) {
      this.store.rotate(SELF_HOSTED_GROK_SESSION);
      this.newProcess = false;
    }
    await this.keys.ensureSession(SELF_HOSTED_GROK_SESSION, signal);
    signal?.throwIfAborted();
    if (generation !== this.generation) throw new Error("selfhost_scheduler_generation_changed");
    if (!this.keys.hasSession(SELF_HOSTED_GROK_SESSION) || this.keys.peerRevision?.() === undefined) {
      throw new Error("selfhost_scheduler_keys_unavailable");
    }
    this.ready = true;
  }

  prepareOutbound(payload: unknown): { wire: unknown; commitSent: () => void } {
    this.push.observe(payload);
    if (!this.ready) throw new Error("selfhost_scheduler_channel_not_ready");
    const capturedGeneration = this.generation;
    const precleaned = record(payload) && payload.snapshot !== undefined
      ? { ...payload, snapshot: sanitizeSchedulerSnapshot(payload.snapshot) }
      : payload;
    const validated = boundOutboundPayload(parseSchedulerOutboundPayload(precleaned));
    const requestId = validated.type === "scheduler_event" && validated.requestId ? validated.requestId : randomUUID();
    const wire = this.codec.encryptOutbound({
      type: "selfhost_grok_event", sessionId: SELF_HOSTED_GROK_SESSION,
      requestId, e2ePeerRevision: this.keys.peerRevision!(), payload: validated,
    });
    if (Buffer.byteLength(JSON.stringify(wire), "utf8") > MAX_SCHEDULER_WIRE_BYTES) {
      throw new Error("selfhost_scheduler_frame_oversized");
    }
    const snapshot = validated.snapshot;
    const revision = validated.revision;
    let committed = false;
    return {
      wire,
      commitSent: () => {
        if (committed || !this.ready || this.generation !== capturedGeneration) return;
        committed = true;
        if (validated.type === "scheduler_event" && validated.ok && validated.page && validated.workId) {
          const page = validated.page;
          const key = JSON.stringify([validated.workId, page.stepId, page.digest, page.fullLength]);
          if ((this.deliveredPages.get(key) ?? 0) === page.offset) {
            this.deliveredPages.set(key, page.offset + page.text.length);
            if (this.deliveredPages.size > 256) this.deliveredPages.delete(this.deliveredPages.keys().next().value!);
          }
        }
        if (!snapshot) return;
        const gateMap = new Map<string, string>();
        for (const w of snapshot.works) {
          if (w.status !== "waiting_you") continue;
          for (const s of w.steps) {
            if (s.status === "you") {
              const key = JSON.stringify([w.id, s.id, s.acceptanceDigest, s.fullLength]);
              if (s.truncated && (!s.fullLength || this.deliveredPages.get(key) !== s.fullLength)) {
                gateMap.set(JSON.stringify([w.id, s.id]), JSON.stringify({ incomplete: true, acceptanceDigest: s.acceptanceDigest }));
                continue;
              }
              gateMap.set(JSON.stringify([w.id, s.id]), gateSignature(s.reason, s.outside, w.order?.scope, s.id.startsWith("tool-") ? s.brief : undefined, s.acceptanceDigest, s.matterRevision));
            }
          }
        }
        this.sentGatesByRevision.delete(revision);
        this.sentGatesByRevision.set(revision, gateMap);
        while (this.sentGatesByRevision.size > 32) {
          const oldest = this.sentGatesByRevision.keys().next().value;
          if (oldest === undefined) break;
          this.sentGatesByRevision.delete(oldest);
        }
      },
    };
  }

  encrypt(payload: unknown): unknown {
    return this.prepareOutbound(payload).wire;
  }

  decrypt(frame: Record<string, unknown>): SchedulerInboundPayload {
    if (!this.ready || !record(frame) || frame.type !== "selfhost_grok_request" ||
        frame.sessionId !== SELF_HOSTED_GROK_SESSION || frame.e2ePeerRevision !== this.keys.peerRevision!()) {
      throw new Error("selfhost_scheduler_frame_rejected");
    }
    let opened: unknown;
    try { opened = this.codec.decryptInbound(frame); }
    catch { throw new Error("selfhost_scheduler_frame_rejected"); }
    if (!record(opened)) throw new Error("selfhost_scheduler_frame_rejected");
    return parseSchedulerInboundPayload(opened.payload);
  }
}
