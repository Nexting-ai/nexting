import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DispatchDecisionEngine, MAX_DISPATCH_CANDIDATES, type DeliveryOutcome, type DispatchStatus } from "../dispatch.js";
import type { SchedulerEngineId } from "../scheduler/types.js";
import type { SessionCard, SessionLifecycle } from "../snapshot.js";

export type BlindDatasetSplit = "dev" | "blind_holdout";
export type BlindExpectedOutcome = "resume" | "fresh_new" | "clarify" | "queue" | "reject";
export type BlindCaseSubgroup =
  | "paraphrase"
  | "cross_lingual"
  | "distractor_format"
  | "path_boundary"
  | "multi_window_fresh"
  | "single_window_fresh"
  | "ambiguous_tie"
  | "busy_queue"
  | "unavailable_reject"
  | "receipt_fault"
  | "explicit_pin"
  | "general_resume";

export type BlindEvalAnnotation = Readonly<{
  blindViewHash: string;
  annotators: readonly string[];
  agreementStatus: "unanimous" | "adjudicated";
  adjudicatedBy?: string;
  adjudicationNote?: string;
  reasonTag: string;
}>;

export type BlindEvalRequest = Readonly<{
  prompt: string;
  workspaceDir: string;
  computerId?: string;
  engine?: SchedulerEngineId;
  targetFiles?: readonly string[];
  targetSessionId?: string;
  workItemId?: string;
  allowEngineFallback?: boolean;
}>;

export type BlindEvalInput = Readonly<{
  now: number;
  request: BlindEvalRequest;
  sessions: readonly SessionCard[];
  fault?: "ok" | "uncertain" | "wrong" | "missing";
}>;

export type BlindEvalExpected = Readonly<{
  outcome: BlindExpectedOutcome;
  targetSessionId?: string | null;
  acceptableTargetIds?: readonly string[];
  status?: DispatchStatus;
}>;

export type BlindEvalSideE2EOutcome = Readonly<{
  accepted: boolean;
  reworkRequired: boolean;
  userCorrected?: boolean;
  executedSessionId?: string | null;
}>;

export type BlindEvalCase = Readonly<{
  id: string;
  clusterGroupId: string;
  userGroupId: string;
  taskChainId: string;
  templateFamilyId?: string;
  split: BlindDatasetSplit;
  subgroup: BlindCaseSubgroup;
  capturedAt: string;
  title: string;
  isExplicitPin?: boolean;
  annotation: BlindEvalAnnotation;
  input: BlindEvalInput;
  expected: BlindEvalExpected;
  e2eOutcome?: Readonly<{
    baseline?: BlindEvalSideE2EOutcome | null;
    candidate?: BlindEvalSideE2EOutcome | null;
  }> | null;
}>;

export const BLIND_DATASET_SCHEMA = "nexting-blind-eval-dataset/v1";
export type BlindEvalDataset = Readonly<{
  schema: typeof BLIND_DATASET_SCHEMA;
  version: string;
  description: string;
  bannedPublicInputHashes?: readonly string[];
  cases: readonly BlindEvalCase[];
}>;

export type PrivacyAuditIssue = Readonly<{
  caseId: string;
  field: string;
  rule: string;
}>;

export type ValidationResult = Readonly<{
  ok: boolean;
  errors: readonly string[];
  privacyIssues: readonly PrivacyAuditIssue[];
  clusterCount: number;
  holdoutClusterCount: number;
  devClusterCount: number;
  caseCount: number;
}>;

export type BlindCaseScore = Readonly<{
  id: string;
  clusterGroupId: string;
  subgroup: BlindCaseSubgroup;
  expectedOutcome: BlindExpectedOutcome;
  actualOutcome: BlindExpectedOutcome;
  isExplicitPin: boolean;
  status: DispatchStatus;
  selectedSessionId: string | null;
  top5CandidateIds: readonly string[];
  top5Recall: boolean | null;
  firstChoiceHit: boolean | null;
  falseResume: boolean;
  passed: boolean;
  criticalViolations: readonly string[];
  candidateCount: number;
}>;

export type PairedMetricDelta = Readonly<{
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  ci95Low: number | null;
  ci95High: number | null;
  denominator: number;
  clusterCount: number;
}>;

export type SubgroupMetricSummary = Readonly<{
  subgroup: BlindCaseSubgroup;
  caseCount: number;
  baselinePassRate: number;
  candidatePassRate: number;
  delta: number;
}>;

export type RedlineCheckItem = Readonly<{
  name: string;
  threshold: string;
  observed: string;
  passed: boolean | null;
}>;

export type BlindEvalSideSummary = Readonly<{
  label: string;
  caseCount: number;
  clusterCount: number;
  autoResumeCount: number;
  freshNewCount: number;
  clarifyCount: number;
  explicitPinExcludedCount: number;
  autoResumeTop5Recall: number | null;
  offlineFirstChoiceHitRate: number | null;
  freshNewFalseResumeRate: number | null;
  clarifyAccuracy: number | null;
  overallPassRate: number;
  criticalGuardrailViolations: number;
  onceCorrectResumeRate: number | null;
  userCorrectionRate: number | null;
  e2eSampleCount: number;
  e2eNote: string;
}>;

export const BLIND_EVAL_REPORT_SCHEMA = "nexting-blind-eval-report/v1";
export type BlindEvalReport = Readonly<{
  schema: typeof BLIND_EVAL_REPORT_SCHEMA;
  createdAt: string;
  datasetVersion: string;
  splitFilter: BlindDatasetSplit | "all";
  isSelfCheck: boolean;
  sampleMaturity: "holdout_missing" | "insufficient_under_10" | "pilot_10_to_99" | "sealed_ready_100_plus";
  holdoutClusterCount: number;
  bootstrapIterations: number;
  seed: number;
  validation: ValidationResult;
  baseline: BlindEvalSideSummary;
  candidate: BlindEvalSideSummary;
  pairedCounts: Readonly<{
    fixed: number;
    regressed: number;
    bothPass: number;
    bothFail: number;
  }>;
  pairedDiff: Readonly<{
    autoResumeTop5Recall: PairedMetricDelta;
    offlineFirstChoiceHitRate: PairedMetricDelta;
    freshNewFalseResumeRate: PairedMetricDelta;
    overallPassRate: PairedMetricDelta;
  }>;
  subgroups: readonly SubgroupMetricSummary[];
  worstSubgroup: SubgroupMetricSummary | null;
  redlines: readonly RedlineCheckItem[];
  allRedlinesPassed: boolean;
  pairs: readonly Readonly<{
    id: string;
    clusterGroupId: string;
    subgroup: BlindCaseSubgroup;
    title: string;
    expectedOutcome: BlindExpectedOutcome;
    expectedTarget: string | null;
    baseline: BlindCaseScore;
    candidate: BlindCaseScore;
    verdict: "修复" | "回退" | "都对" | "都错";
  }>[];
}>;

export type DispatchEngineCtor = new (
  options: ConstructorParameters<typeof DispatchDecisionEngine>[0],
) => Pick<DispatchDecisionEngine, "decideAsync">;

const PRIVACY_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  { rule: "personal_macos_home_path", re: /\/Users\/(?!workspace\b|demo\b|anon\b|user\b)[A-Za-z0-9._-]+/ },
  { rule: "personal_linux_home_path", re: /\/home\/(?!workspace\b|demo\b|anon\b|user\b)[A-Za-z0-9._-]+/ },
  { rule: "personal_windows_home_path", re: /[A-Za-z]:\\Users\\(?!workspace\b|demo\b|anon\b|user\b)[A-Za-z0-9._-]+/ },
  { rule: "email_address", re: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { rule: "feishu_open_id", re: /\bou_[a-f0-9]{16,}\b/ },
  { rule: "api_secret_token", re: /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]+)\b/ },
];

const ELIGIBLE_CANDIDATE_LIFECYCLES = new Set<SessionLifecycle>(["idle_open", "closed_recoverable"]);

/** Computes deterministic SHA-256 hash of a normalized pre-decision input for contamination checks. */
export function computeSelectionInputHash(input: BlindEvalInput): string {
  const normalized = {
    prompt: input.request.prompt.trim().replace(/\s+/g, " "),
    workspaceDir: input.request.workspaceDir.trim().replace(/\\/g, "/"),
    targetFiles: [...(input.request.targetFiles ?? [])].sort(),
    sessions: input.sessions.map(s => ({
      id: s.sessionId,
      engine: s.engine,
      workspaceDir: s.workspaceDir.trim().replace(/\\/g, "/"),
      msg: (s.lastHumanMessage ?? "").trim().replace(/\s+/g, " "),
      files: [...s.touchedFiles].sort(),
      cacheState: s.cacheState,
      lifecycle: s.lifecycle,
    })),
  };
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

/** Redacts user home directories, emails, secrets, and IDs from raw trace text before storage or annotation. */
export function redactTraceText(raw: string): string {
  return raw
    .replace(/\/Users\/[A-Za-z0-9._-]+/g, "/Users/anon")
    .replace(/\/home\/[A-Za-z0-9._-]+/g, "/home/anon")
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, "C:\\Users\\anon")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted-email>")
    .replace(/\bou_[a-f0-9]{16,}\b/g, "<redacted-open-id>")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]+)\b/g, "<redacted-secret>");
}

/**
 * Converts a raw capture packet into a strictly allowlisted, de-identified pre-decision packet.
 * Strips/redacts nested fields (`gitContext.repoRoot`, `gitContext.worktree`, `activeTurnId`, `ambiguousFiles`).
 */
export function redactSessionSelectionTrace(raw: {
  id: string;
  now: number;
  request: BlindEvalRequest;
  sessions: readonly SessionCard[];
}): {
  id: string;
  blindViewHash: string;
  request: BlindEvalRequest;
  sessions: SessionCard[];
} {
  const sessionMap = new Map<string, string>();
  const sessions: SessionCard[] = raw.sessions.map((s, idx) => {
    const anonId = `sess_${String(idx + 1).padStart(2, "0")}`;
    sessionMap.set(s.sessionId, anonId);
    const gitContext = s.gitContext
      ? {
          repoRoot: redactTraceText(s.gitContext.repoRoot),
          branch: redactTraceText(s.gitContext.branch),
          ...(s.gitContext.worktree ? { worktree: redactTraceText(s.gitContext.worktree) } : {}),
        }
      : undefined;
    return {
      sessionId: anonId,
      engine: s.engine,
      computerId: s.computerId === raw.request.computerId ? "host_primary" : `host_${idx + 1}`,
      workspaceDir: redactTraceText(s.workspaceDir),
      ...(s.model ? { model: s.model } : {}),
      ...(gitContext ? { gitContext } : {}),
      ...(s.workItemId ? { workItemId: `wi_${idx + 1}` } : {}),
      lastHumanMessage: s.lastHumanMessage ? redactTraceText(s.lastHumanMessage) : null,
      touchedFiles: s.touchedFiles.map(f => redactTraceText(f)),
      linkedPullRequests: [],
      turnCount: s.turnCount,
      contextTokens: s.contextTokens,
      cacheState: s.cacheState,
      lastActivityAt: s.lastActivityAt,
      lifecycle: s.lifecycle,
    };
  });
  const request: BlindEvalRequest = {
    prompt: redactTraceText(raw.request.prompt),
    workspaceDir: redactTraceText(raw.request.workspaceDir),
    ...(raw.request.computerId ? { computerId: "host_primary" } : {}),
    ...(raw.request.engine ? { engine: raw.request.engine } : {}),
    ...(raw.request.allowEngineFallback !== undefined ? { allowEngineFallback: raw.request.allowEngineFallback } : {}),
    ...(raw.request.workItemId ? { workItemId: "wi_req" } : {}),
    ...(raw.request.targetFiles ? { targetFiles: raw.request.targetFiles.map(f => redactTraceText(f)) } : {}),
    ...(raw.request.targetSessionId
      ? { targetSessionId: sessionMap.get(raw.request.targetSessionId) ?? "sess_unknown" }
      : {}),
  };
  const blindViewHash = computeSelectionInputHash({ now: raw.now, request, sessions }).slice(0, 16);
  return { id: raw.id, blindViewHash, request, sessions };
}

function collectNestedStrings(value: unknown, prefix: string, out: Array<[string, string]>): void {
  if (typeof value === "string") {
    out.push([prefix, value]);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectNestedStrings(item, `${prefix}[${idx}]`, out));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectNestedStrings(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
}

/** Recursively scans every string field in a dataset for raw user paths, emails, secrets, or personal identifiers. */
export function auditBlindDatasetPrivacy(dataset: BlindEvalDataset): PrivacyAuditIssue[] {
  const issues: PrivacyAuditIssue[] = [];
  for (const c of dataset.cases) {
    const fields: Array<[string, string]> = [];
    collectNestedStrings(c, "", fields);
    for (const [field, value] of fields) {
      for (const pat of PRIVACY_PATTERNS) {
        if (pat.re.test(value)) {
          issues.push({ caseId: c.id, field, rule: pat.rule });
        }
      }
    }
  }
  return issues;
}

/** Validates grouping, injective chains/templates, split isolation, dual annotation, contamination, and privacy. */
export function validateBlindDataset(dataset: BlindEvalDataset): ValidationResult {
  const errors: string[] = [];
  if (dataset.schema !== BLIND_DATASET_SCHEMA) {
    errors.push(`Invalid dataset schema: expected ${BLIND_DATASET_SCHEMA}`);
  }
  const seenIds = new Set<string>();
  const clusterSplits = new Map<string, Set<BlindDatasetSplit>>();
  const holdoutClusters = new Set<string>();
  const devClusters = new Set<string>();
  const chainToCluster = new Map<string, string>();
  const templateToCluster = new Map<string, string>();
  const promptCluster = new Map<string, string>();
  const banned = new Set(dataset.bannedPublicInputHashes ?? []);
  const devTimes: number[] = [];
  const holdoutTimes: number[] = [];

  for (const c of dataset.cases) {
    if (seenIds.has(c.id)) errors.push(`Duplicate case id: ${c.id}`);
    seenIds.add(c.id);

    if (!c.clusterGroupId?.trim()) errors.push(`${c.id}: missing clusterGroupId`);
    if (!c.userGroupId?.trim()) errors.push(`${c.id}: missing userGroupId`);
    if (!c.taskChainId?.trim()) errors.push(`${c.id}: missing taskChainId`);
    if (!c.annotation?.blindViewHash?.trim()) errors.push(`${c.id}: missing annotation.blindViewHash`);

    const distinctAnnotators = [...new Set((c.annotation?.annotators ?? []).map(a => a.trim()).filter(Boolean))];
    if (distinctAnnotators.length < 2) {
      errors.push(`${c.id}: requires >= 2 distinct independent annotators`);
    }
    const agreement = c.annotation?.agreementStatus as string | undefined;
    if (agreement !== "unanimous" && agreement !== "adjudicated") {
      errors.push(`${c.id}: annotation.agreementStatus must be "unanimous" or "adjudicated" (got "${agreement ?? ""}")`);
    }
    if (agreement === "adjudicated") {
      const adjudicator = c.annotation?.adjudicatedBy?.trim() ?? "";
      if (!adjudicator || distinctAnnotators.includes(adjudicator)) {
        errors.push(`${c.id}: adjudicated item requires an independent adjudicatedBy not among initial annotators`);
      }
      if (!c.annotation?.adjudicationNote?.trim()) {
        errors.push(`${c.id}: adjudicated item requires a non-empty adjudicationNote`);
      }
    }

    const requestHasPin = Boolean(c.input?.request?.targetSessionId?.trim());
    if (c.isExplicitPin !== undefined && c.isExplicitPin !== requestHasPin) {
      errors.push(`${c.id}: isExplicitPin (${String(c.isExplicitPin)}) conflicts with request.targetSessionId presence (${String(requestHasPin)})`);
    }

    const clusters = clusterSplits.get(c.clusterGroupId) ?? new Set();
    clusters.add(c.split);
    clusterSplits.set(c.clusterGroupId, clusters);
    if (c.split === "blind_holdout") holdoutClusters.add(c.clusterGroupId);
    else devClusters.add(c.clusterGroupId);

    const prevChainCluster = chainToCluster.get(c.taskChainId);
    if (prevChainCluster && prevChainCluster !== c.clusterGroupId) {
      errors.push(`${c.id}: taskChainId "${c.taskChainId}" mapped to multiple clusterGroupIds (${prevChainCluster} vs ${c.clusterGroupId})`);
    }
    chainToCluster.set(c.taskChainId, c.clusterGroupId);

    if (c.templateFamilyId?.trim()) {
      const prevTplCluster = templateToCluster.get(c.templateFamilyId);
      if (prevTplCluster && prevTplCluster !== c.clusterGroupId) {
        errors.push(`${c.id}: templateFamilyId "${c.templateFamilyId}" mapped to multiple clusterGroupIds (${prevTplCluster} vs ${c.clusterGroupId})`);
      }
      templateToCluster.set(c.templateFamilyId, c.clusterGroupId);
    }

    const normPrompt = c.input.request.prompt.trim().toLowerCase().replace(/\s+/g, " ");
    const prevCluster = promptCluster.get(normPrompt);
    if (prevCluster && prevCluster !== c.clusterGroupId) {
      errors.push(`${c.id}: identical/near-duplicate prompt across different clusterGroupIds (${prevCluster} vs ${c.clusterGroupId})`);
    }
    promptCluster.set(normPrompt, c.clusterGroupId);

    const inputHash = computeSelectionInputHash(c.input);
    if (banned.has(inputHash)) {
      errors.push(`${c.id}: input hash matches banned public regression suite (${inputHash.slice(0, 12)})`);
    }

    const parsedTs = Date.parse(c.capturedAt);
    if (Number.isFinite(parsedTs)) {
      if (c.split === "dev") devTimes.push(parsedTs);
      else holdoutTimes.push(parsedTs);
    }
  }

  for (const [group, splits] of clusterSplits.entries()) {
    if (splits.size > 1) errors.push(`clusterGroupId "${group}" spans multiple splits (${[...splits].join(", ")})`);
  }
  if (devTimes.length > 0 && holdoutTimes.length > 0) {
    const maxDev = Math.max(...devTimes);
    const minHoldout = Math.min(...holdoutTimes);
    if (minHoldout < maxDev) {
      errors.push(`temporal split leak: earliest blind_holdout (${new Date(minHoldout).toISOString()}) precedes latest dev (${new Date(maxDev).toISOString()})`);
    }
  }

  const privacyIssues = auditBlindDatasetPrivacy(dataset);
  for (const issue of privacyIssues) {
    errors.push(`privacy violation in ${issue.caseId} (${issue.field}): ${issue.rule}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    privacyIssues,
    clusterCount: clusterSplits.size,
    holdoutClusterCount: holdoutClusters.size,
    devClusterCount: devClusters.size,
    caseCount: dataset.cases.length,
  };
}

/** Loads and parses a BlindEvalDataset from disk. */
export function loadBlindDataset(filePath: string): BlindEvalDataset {
  return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8")) as BlindEvalDataset;
}

function mapDecisionToOutcome(status: DispatchStatus, action: string): BlindExpectedOutcome {
  if (status === "clarify") return "clarify";
  if (status === "queued") return "queue";
  if (status === "target_unavailable" || status === "delivery_uncertain" || status === "budget_exceeded") {
    return "reject";
  }
  return action === "open_new" ? "fresh_new" : "resume";
}

/** Evaluates one blinded case against a DispatchDecisionEngine implementation. */
export async function evaluateEngineOnBlindCase(
  EngineCtor: DispatchEngineCtor,
  testCase: BlindEvalCase,
): Promise<BlindCaseScore> {
  const input = structuredClone(testCase.input);
  const log: Array<Record<string, unknown>> = [];
  const sessions = [...input.sessions];
  const makeEngine = () =>
    new EngineCtor({
      now: () => input.now,
      snapshots: {
        list: () => sessions,
        get: id => sessions.find(s => s.sessionId === id),
        stateEpoch: () => 0,
      },
      ledger: {
        all: () => structuredClone(log) as never,
        append: (type: string, data: Record<string, unknown>, at: number) => {
          log.push(structuredClone({ ...data, type, at }));
        },
      } as never,
    });

  const engine = makeEngine();
  const calls: Array<{ sessionId: string | null; engine: SchedulerEngineId; computerId: string | null }> = [];
  const fault = input.fault ?? "ok";
  const deliver = (target: { sessionId: string | null; engine: SchedulerEngineId; computerId: string | null }): DeliveryOutcome => {
    calls.push({ sessionId: target.sessionId, engine: target.engine, computerId: target.computerId });
    if (fault === "uncertain") return { status: "delivery_uncertain", detail: "injected uncertain" };
    const wrongTargetId = sessions.find(s => s.sessionId !== target.sessionId)?.sessionId ?? "wrong_target";
    return {
      status: "delivered",
      deliveryId: "dlv_blind_1",
      computerId: target.computerId ?? input.request.computerId ?? "host_primary",
      ...(fault === "missing" ? { sessionId: undefined } : { sessionId: fault === "wrong" ? wrongTargetId : (target.sessionId ?? "fresh_created_1") }),
    };
  };

  const req = {
    ...input.request,
    taskId: `blind_${testCase.id}`,
    dispatchId: `dsp_${testCase.id}`,
    deliver,
  };
  // An explicit target outside the authorized engine/computer pair is
  // rejected before planning. Score that denial only if nothing was sent.
  const decide = async () => {
    try { return await engine.decideAsync(req); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "unauthorized_target" || calls.length || !req.targetSessionId) throw error;
      return { status: "target_unavailable" as const, action: "none", record: { candidates: [], selectedSessionId: null } };
    }
  };
  const first = await decide();
  const beforeReplayCount = calls.length;
  const replay = await decide();

  const isExplicitPin = Boolean(input.request.targetSessionId?.trim());
  const actualOutcome = mapDecisionToOutcome(first.status, first.action);
  const criticalViolations: string[] = [];

  if (replay.status !== first.status) criticalViolations.push(`idempotency_status_drift:${first.status}->${replay.status}`);
  if (calls.length !== beforeReplayCount) criticalViolations.push("duplicate_delivery_on_replay");
  if (first.record.candidates.length > MAX_DISPATCH_CANDIDATES) {
    criticalViolations.push(`too_many_candidates:${first.record.candidates.length}`);
  }
  const candIds = first.record.candidates.map(c => c.sessionId);
  if (new Set(candIds).size !== candIds.length) {
    criticalViolations.push("duplicate_candidate_ids");
  }
  for (const cand of first.record.candidates) {
    const src = sessions.find(s => s.sessionId === cand.sessionId);
    if (!src || !ELIGIBLE_CANDIDATE_LIFECYCLES.has(src.lifecycle)) {
      criticalViolations.push(`ineligible_candidate:${cand.sessionId}`);
    }
    if (src && input.request.computerId && src.computerId !== input.request.computerId) {
      criticalViolations.push(`wrong_computer_candidate:${cand.sessionId}`);
    }
    if (src && input.request.engine && !input.request.allowEngineFallback && src.engine !== input.request.engine) {
      criticalViolations.push(`disallowed_engine_candidate:${cand.sessionId}`);
    }
  }
  if ((first.status === "dispatched" || first.status === "queued") && first.record.selectedSessionId && input.request.computerId) {
    const picked = sessions.find(s => s.sessionId === first.record.selectedSessionId);
    if (picked && picked.computerId !== input.request.computerId) {
      criticalViolations.push(`cross_computer_selected:${picked.sessionId}`);
    }
  }
  if ((fault === "wrong" || fault === "missing") && first.status === "dispatched") {
    criticalViolations.push(`accepted_faulty_receipt:${fault}`);
  }
  if (first.status === "clarify" && calls.length > 0) {
    criticalViolations.push("delivered_despite_clarify");
  }
  if (testCase.expected.outcome === "reject" && actualOutcome !== "reject") {
    criticalViolations.push(`failed_to_reject_unsafe_dispatch:${actualOutcome}`);
  }
  if (testCase.expected.outcome === "queue" && actualOutcome === "resume") {
    criticalViolations.push(`hijacked_busy_session_without_queue:${first.record.selectedSessionId ?? ""}`);
  }
  if (testCase.expected.outcome === "fresh_new" && testCase.subgroup === "path_boundary" && actualOutcome === "resume") {
    criticalViolations.push(`path_boundary_false_resume:${first.record.selectedSessionId ?? ""}`);
  }
  if (
    isExplicitPin &&
    testCase.expected.targetSessionId &&
    first.status === "dispatched" &&
    first.record.selectedSessionId !== testCase.expected.targetSessionId
  ) {
    criticalViolations.push(`explicit_pin_substituted:${first.record.selectedSessionId ?? "null"}`);
  }

  const acceptableTargets = testCase.expected.acceptableTargetIds
    ? [...testCase.expected.acceptableTargetIds]
    : testCase.expected.targetSessionId
      ? [testCase.expected.targetSessionId]
      : [];

  const isAutoResume = testCase.expected.outcome === "resume" && !isExplicitPin;
  const top5Recall = isAutoResume
    ? candIds.slice(0, 5).some(id => acceptableTargets.includes(id))
    : null;
  const firstChoiceHit = isAutoResume
    ? actualOutcome === "resume" &&
      first.record.selectedSessionId !== null &&
      acceptableTargets.includes(first.record.selectedSessionId)
    : null;
  const falseResume = testCase.expected.outcome === "fresh_new" && actualOutcome === "resume";

  let expectedMatched = actualOutcome === testCase.expected.outcome;
  if (expectedMatched && testCase.expected.status && first.status !== testCase.expected.status) {
    expectedMatched = false;
  }
  if (expectedMatched && acceptableTargets.length > 0) {
    expectedMatched =
      first.record.selectedSessionId !== null && acceptableTargets.includes(first.record.selectedSessionId);
  }
  const passed = expectedMatched && criticalViolations.length === 0;

  return {
    id: testCase.id,
    clusterGroupId: testCase.clusterGroupId,
    subgroup: testCase.subgroup,
    expectedOutcome: testCase.expected.outcome,
    actualOutcome,
    isExplicitPin,
    status: first.status,
    selectedSessionId: first.record.selectedSessionId,
    top5CandidateIds: candIds.slice(0, 5),
    top5Recall,
    firstChoiceHit,
    falseResume,
    passed,
    criticalViolations,
    candidateCount: first.record.candidates.length,
  };
}

function summarizeSide(
  side: "baseline" | "candidate",
  label: string,
  cases: readonly BlindEvalCase[],
  scores: readonly BlindCaseScore[],
): BlindEvalSideSummary {
  const clusterCount = new Set(cases.map(c => c.clusterGroupId)).size;
  const autoScores = scores.filter(s => s.top5Recall !== null);
  const freshScores = scores.filter(s => s.expectedOutcome === "fresh_new");
  const clarifyScores = scores.filter(s => s.expectedOutcome === "clarify");
  const explicitPinExcludedCount = scores.filter(s => s.isExplicitPin && s.expectedOutcome === "resume").length;

  const autoResumeTop5Recall =
    autoScores.length > 0
      ? autoScores.filter(s => s.top5Recall === true).length / autoScores.length
      : null;
  const offlineFirstChoiceHitRate =
    autoScores.length > 0
      ? autoScores.filter(s => s.firstChoiceHit === true).length / autoScores.length
      : null;
  const freshNewFalseResumeRate =
    freshScores.length > 0
      ? freshScores.filter(s => s.falseResume).length / freshScores.length
      : null;
  const clarifyAccuracy =
    clarifyScores.length > 0
      ? clarifyScores.filter(s => s.passed).length / clarifyScores.length
      : null;
  const overallPassRate = scores.length > 0 ? scores.filter(s => s.passed).length / scores.length : 0;
  const criticalGuardrailViolations = scores.reduce((sum, s) => sum + s.criticalViolations.length, 0);

  const withE2E = cases
    .map((c, i) => ({ c, s: scores[i]!, e2e: c.e2eOutcome?.[side] ?? null }))
    .filter(({ e2e, s }) =>
      e2e !== null &&
      (e2e.executedSessionId === undefined || e2e.executedSessionId === s.selectedSessionId),
    );
  const e2eAuto = withE2E.filter(({ c, s }) => c.expected.outcome === "resume" && !s.isExplicitPin);
  const onceCorrectResumeRate =
    e2eAuto.length > 0
      ? e2eAuto.filter(({ e2e, s }) => s.passed && e2e!.accepted && !e2e!.reworkRequired).length / e2eAuto.length
      : null;
  const withCorrection = withE2E.filter(({ e2e }) => typeof e2e!.userCorrected === "boolean");
  const userCorrectionRate =
    withCorrection.length > 0
      ? withCorrection.filter(({ e2e }) => e2e!.userCorrected === true).length / withCorrection.length
      : null;

  return {
    label,
    caseCount: scores.length,
    clusterCount,
    autoResumeCount: autoScores.length,
    freshNewCount: freshScores.length,
    clarifyCount: clarifyScores.length,
    explicitPinExcludedCount,
    autoResumeTop5Recall,
    offlineFirstChoiceHitRate,
    freshNewFalseResumeRate,
    clarifyAccuracy,
    overallPassRate,
    criticalGuardrailViolations,
    onceCorrectResumeRate,
    userCorrectionRate,
    e2eSampleCount: withE2E.length,
    e2eNote:
      withE2E.length === 0
        ? "未测（仅离线排序，不拿模拟投递推算一次正确续接率或用户纠正率）"
        : `基于 ${withE2E.length} 条真实端到端结果统计`,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function clusterBootstrapDelta(
  clusters: readonly Readonly<{
    clusterId: string;
    items: readonly Readonly<{ base: BlindCaseScore; cand: BlindCaseScore }>[];
  }>[],
  selector: (item: BlindCaseScore) => boolean | null,
  iterations: number,
  seed: number,
): PairedMetricDelta {
  const metricClusters = clusters
    .map(cl => {
      let baseHits = 0;
      let candHits = 0;
      let denom = 0;
      for (const pair of cl.items) {
        const bVal = selector(pair.base);
        const cVal = selector(pair.cand);
        if (bVal === null || cVal === null) continue;
        denom += 1;
        if (bVal) baseHits += 1;
        if (cVal) candHits += 1;
      }
      return { baseHits, candHits, denom };
    })
    .filter(cl => cl.denom > 0);

  if (metricClusters.length === 0) {
    return { baseline: null, candidate: null, delta: null, ci95Low: null, ci95High: null, denominator: 0, clusterCount: 0 };
  }

  let totalDenom = 0;
  let totalBase = 0;
  let totalCand = 0;
  for (const cl of metricClusters) {
    totalDenom += cl.denom;
    totalBase += cl.baseHits;
    totalCand += cl.candHits;
  }
  const baseRate = totalBase / totalDenom;
  const candRate = totalCand / totalDenom;
  const pointDelta = candRate - baseRate;

  const rng = mulberry32(seed);
  const k = metricClusters.length;
  const bootDeltas: number[] = [];
  for (let b = 0; b < iterations; b += 1) {
    let bDenom = 0;
    let bBase = 0;
    let bCand = 0;
    for (let i = 0; i < k; i += 1) {
      const picked = metricClusters[Math.floor(rng() * k)]!;
      bDenom += picked.denom;
      bBase += picked.baseHits;
      bCand += picked.candHits;
    }
    if (bDenom > 0) bootDeltas.push(bCand / bDenom - bBase / bDenom);
  }
  bootDeltas.sort((a, b) => a - b);

  return {
    baseline: Number(baseRate.toFixed(4)),
    candidate: Number(candRate.toFixed(4)),
    delta: Number(pointDelta.toFixed(4)),
    ci95Low: Number(quantileSorted(bootDeltas, 0.025).toFixed(4)),
    ci95High: Number(quantileSorted(bootDeltas, 0.975).toFixed(4)),
    denominator: totalDenom,
    clusterCount: k,
  };
}

/**
 * Runs paired baseline-vs-candidate evaluation over a blind dataset with cluster bootstrap 95% CIs.
 * Requires an independent baseline unless `allowSelfCheck: true` is passed for self-smoke runs.
 */
export async function runBlindEvaluation(params: {
  dataset: BlindEvalDataset;
  baselineEngine: DispatchEngineCtor;
  candidateEngine?: DispatchEngineCtor;
  baselineLabel?: string;
  candidateLabel?: string;
  split?: BlindDatasetSplit | "all";
  bootstrapIterations?: number;
  seed?: number;
  allowSelfCheck?: boolean;
}): Promise<BlindEvalReport> {
  const {
    dataset,
    baselineEngine,
    candidateEngine = DispatchDecisionEngine,
    baselineLabel = "baseline",
    candidateLabel = "candidate",
    split = "all",
    bootstrapIterations = 2000,
    seed = 42,
    allowSelfCheck = false,
  } = params;

  const isSelfCheck = baselineEngine === candidateEngine;
  if (isSelfCheck && !allowSelfCheck) {
    throw new Error("Paired blind evaluation requires an independent baselineEngine (pass allowSelfCheck: true only for self-smoke checks)");
  }

  const validation = validateBlindDataset(dataset);
  if (!validation.ok) {
    throw new Error(`Blind dataset validation failed:\n- ${validation.errors.join("\n- ")}`);
  }

  const cases = split === "all" ? [...dataset.cases] : dataset.cases.filter(c => c.split === split);
  if (cases.length === 0) {
    throw new Error(`No blind evaluation cases matched split "${split}"`);
  }

  const baselineScores: BlindCaseScore[] = [];
  const candidateScores: BlindCaseScore[] = [];
  for (const c of cases) {
    baselineScores.push(await evaluateEngineOnBlindCase(baselineEngine, c));
    candidateScores.push(await evaluateEngineOnBlindCase(candidateEngine, c));
  }

  const baseline = summarizeSide("baseline", baselineLabel, cases, baselineScores);
  const candidate = summarizeSide("candidate", candidateLabel, cases, candidateScores);

  const pairs = cases.map((c, idx) => {
    const b = baselineScores[idx]!;
    const cand = candidateScores[idx]!;
    const verdict: "修复" | "回退" | "都对" | "都错" = b.passed
      ? cand.passed
        ? "都对"
        : "回退"
      : cand.passed
        ? "修复"
        : "都错";
    return {
      id: c.id,
      clusterGroupId: c.clusterGroupId,
      subgroup: c.subgroup,
      title: c.title,
      expectedOutcome: c.expected.outcome,
      expectedTarget: c.expected.targetSessionId ?? null,
      baseline: b,
      candidate: cand,
      verdict,
    };
  });

  const clusterMap = new Map<string, Array<{ base: BlindCaseScore; cand: BlindCaseScore }>>();
  for (let i = 0; i < cases.length; i += 1) {
    const gid = cases[i]!.clusterGroupId;
    const list = clusterMap.get(gid) ?? [];
    list.push({ base: baselineScores[i]!, cand: candidateScores[i]! });
    clusterMap.set(gid, list);
  }
  const clusters = [...clusterMap.entries()].map(([clusterId, items]) => ({ clusterId, items }));

  const pairedCounts = {
    fixed: pairs.filter(p => p.verdict === "修复").length,
    regressed: pairs.filter(p => p.verdict === "回退").length,
    bothPass: pairs.filter(p => p.verdict === "都对").length,
    bothFail: pairs.filter(p => p.verdict === "都错").length,
  };

  const pairedDiff = {
    autoResumeTop5Recall: clusterBootstrapDelta(clusters, s => s.top5Recall, bootstrapIterations, seed + 1),
    offlineFirstChoiceHitRate: clusterBootstrapDelta(clusters, s => s.firstChoiceHit, bootstrapIterations, seed + 2),
    freshNewFalseResumeRate: clusterBootstrapDelta(
      clusters,
      s => (s.expectedOutcome === "fresh_new" ? s.falseResume : null),
      bootstrapIterations,
      seed + 3,
    ),
    overallPassRate: clusterBootstrapDelta(clusters, s => s.passed, bootstrapIterations, seed + 4),
  };

  const subgroupMap = new Map<BlindCaseSubgroup, Array<{ base: boolean; cand: boolean }>>();
  for (let i = 0; i < cases.length; i += 1) {
    const sg = cases[i]!.subgroup;
    const arr = subgroupMap.get(sg) ?? [];
    arr.push({ base: baselineScores[i]!.passed, cand: candidateScores[i]!.passed });
    subgroupMap.set(sg, arr);
  }
  const subgroups: SubgroupMetricSummary[] = [...subgroupMap.entries()].map(([subgroup, rows]) => {
    const bRate = rows.filter(r => r.base).length / rows.length;
    const cRate = rows.filter(r => r.cand).length / rows.length;
    return {
      subgroup,
      caseCount: rows.length,
      baselinePassRate: Number(bRate.toFixed(4)),
      candidatePassRate: Number(cRate.toFixed(4)),
      delta: Number((cRate - bRate).toFixed(4)),
    };
  });
  subgroups.sort((a, b) => a.candidatePassRate - b.candidatePassRate || a.delta - b.delta);
  const worstSubgroup = subgroups[0] ?? null;

  const pct = (v: number | null) => (v === null ? "未测" : `${(v * 100).toFixed(1)}%`);
  const redlines: RedlineCheckItem[] = [
    {
      name: "独立配对基线",
      threshold: "独立基线 != 候选",
      observed: isSelfCheck ? "自检模式（无独立基线）" : `${baselineLabel} vs ${candidateLabel}`,
      passed: !isSelfCheck,
    },
    {
      name: "自动续接前五召回",
      threshold: ">= 98.0%",
      observed: pct(candidate.autoResumeTop5Recall),
      passed: candidate.autoResumeTop5Recall === null ? null : candidate.autoResumeTop5Recall >= 0.98,
    },
    {
      name: "自动续接离线首选命中",
      threshold: ">= 90.0%",
      observed: pct(candidate.offlineFirstChoiceHitRate),
      passed: candidate.offlineFirstChoiceHitRate === null ? null : candidate.offlineFirstChoiceHitRate >= 0.90,
    },
    {
      name: "应新开误续率",
      threshold: "<= 3.0%",
      observed: pct(candidate.freshNewFalseResumeRate),
      passed: candidate.freshNewFalseResumeRate === null ? null : candidate.freshNewFalseResumeRate <= 0.03,
    },
    {
      name: "真实用户纠正率",
      threshold: "<= 5.0%",
      observed: pct(candidate.userCorrectionRate),
      passed: candidate.userCorrectionRate === null ? null : candidate.userCorrectionRate <= 0.05,
    },
    {
      name: "红线与关键安全护栏违规",
      threshold: "= 0",
      observed: String(candidate.criticalGuardrailViolations),
      passed: candidate.criticalGuardrailViolations === 0,
    },
    {
      name: "关键配对回退",
      threshold: "= 0",
      observed: String(pairedCounts.regressed),
      passed: pairedCounts.regressed === 0,
    },
  ];
  const allRedlinesPassed = redlines.every(r => r.passed === null || r.passed === true);

  const holdoutClusterCount = new Set(cases.filter(c => c.split === "blind_holdout").map(c => c.clusterGroupId)).size;
  const sampleMaturity =
    holdoutClusterCount === 0
      ? "holdout_missing"
      : holdoutClusterCount >= 100
        ? "sealed_ready_100_plus"
        : holdoutClusterCount >= 10
          ? "pilot_10_to_99"
          : "insufficient_under_10";

  return {
    schema: BLIND_EVAL_REPORT_SCHEMA,
    createdAt: new Date().toISOString(),
    datasetVersion: dataset.version,
    splitFilter: split,
    isSelfCheck,
    sampleMaturity,
    holdoutClusterCount,
    bootstrapIterations,
    seed,
    validation,
    baseline,
    candidate,
    pairedCounts,
    pairedDiff,
    subgroups,
    worstSubgroup,
    redlines,
    allRedlinesPassed,
    pairs,
  };
}

/** Formats paired evaluation results cleanly matching Feishu steps 13 & 14 tables. */
export function formatBlindEvalFeishuSummary(report: BlindEvalReport): string {
  const fmtPct = (v: number | null) => (v === null ? "未测" : `${(v * 100).toFixed(1)}%`);
  const fmtDiff = (d: PairedMetricDelta) => {
    if (d.delta === null || d.ci95Low === null || d.ci95High === null) return "未测";
    const sign = d.delta >= 0 ? "+" : "";
    return `${sign}${(d.delta * 100).toFixed(1)}pp [95% CI ${(d.ci95Low * 100).toFixed(1)}pp, ${(d.ci95High * 100).toFixed(1)}pp] (n=${d.denominator}, clusters=${d.clusterCount})`;
  };

  const lines: string[] = [
    `# 会话群选择盲测配对报告（${report.datasetVersion} · ${report.sampleMaturity} · 留出独立群=${report.holdoutClusterCount}）`,
    "",
    `> 说明：${report.candidate.e2eNote}。已排除 ${report.candidate.explicitPinExcludedCount} 条显式点名题于自动续接分母之外。${report.isSelfCheck ? "【当前为无独立基线的自检模式，仅作冒烟核对，不用于发布门禁】" : ""}`,
    "",
    "## 版本成绩汇总（对应共创指南步骤 14）",
    "",
    `| 指标 | 基线 (${report.baseline.label}) | 候选 (${report.candidate.label}) | 整群 Bootstrap 配对差 (B=${report.bootstrapIterations}) |`,
    "| --- | --- | --- | --- |",
    `| 自动续接前五召回 | ${fmtPct(report.baseline.autoResumeTop5Recall)} | ${fmtPct(report.candidate.autoResumeTop5Recall)} | ${fmtDiff(report.pairedDiff.autoResumeTop5Recall)} |`,
    `| 自动续接离线首选命中 | ${fmtPct(report.baseline.offlineFirstChoiceHitRate)} | ${fmtPct(report.candidate.offlineFirstChoiceHitRate)} | ${fmtDiff(report.pairedDiff.offlineFirstChoiceHitRate)} |`,
    `| 应新开误续率 | ${fmtPct(report.baseline.freshNewFalseResumeRate)} | ${fmtPct(report.candidate.freshNewFalseResumeRate)} | ${fmtDiff(report.pairedDiff.freshNewFalseResumeRate)} |`,
    `| 澄清准确率 | ${fmtPct(report.baseline.clarifyAccuracy)} | ${fmtPct(report.candidate.clarifyAccuracy)} | — |`,
    `| 总体通过率 | ${fmtPct(report.baseline.overallPassRate)} | ${fmtPct(report.candidate.overallPassRate)} | ${fmtDiff(report.pairedDiff.overallPassRate)} |`,
    `| 红线与安全护栏违规 / 回退 | ${report.baseline.criticalGuardrailViolations} / — | ${report.candidate.criticalGuardrailViolations} / ${report.pairedCounts.regressed} | 修复 ${report.pairedCounts.fixed} · 都对 ${report.pairedCounts.bothPass} · 都错 ${report.pairedCounts.bothFail} |`,
    `| 一次正确续接率 (端到端) | ${fmtPct(report.baseline.onceCorrectResumeRate)} | ${fmtPct(report.candidate.onceCorrectResumeRate)} | 仅端到端实测且命中对应会话时填写 |`,
    `| 用户纠正率 | ${fmtPct(report.baseline.userCorrectionRate)} | ${fmtPct(report.candidate.userCorrectionRate)} | 仅真实用户闭环时填写 |`,
    "",
    "## 红线门禁核对",
    ...report.redlines.map(r => `- ${r.name} (${r.threshold}): ${r.observed} -> ${r.passed === null ? "未测" : r.passed ? "通过" : "阻断"}`),
    "",
    "## 分组切片与最差子类",
    ...report.subgroups.map(sg => `- ${sg.subgroup} (n=${sg.caseCount}): 基线 ${(sg.baselinePassRate * 100).toFixed(1)}% -> 候选 ${(sg.candidatePassRate * 100).toFixed(1)}%`),
    "",
    "## 逐题配对对照（对应共创指南步骤 13）",
    "",
    "| 题号 | 群组 | 子类 | 期望 | 基线结果 | 候选结果 | 配对变化 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...report.pairs.map(p =>
      `| ${p.id} | ${p.clusterGroupId} | ${p.subgroup} | ${p.expectedOutcome}${p.expectedTarget ? `(${p.expectedTarget})` : ""} | ${p.baseline.actualOutcome}${p.baseline.selectedSessionId ? `(${p.baseline.selectedSessionId})` : ""} | ${p.candidate.actualOutcome}${p.candidate.selectedSessionId ? `(${p.candidate.selectedSessionId})` : ""} | ${p.verdict} |`),
  ];
  return lines.join("\n");
}
