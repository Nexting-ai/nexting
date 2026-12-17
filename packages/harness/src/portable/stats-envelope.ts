// Pure zero-I/O allowlisted aggregate statistics envelope, strict unknown-field rejection,
// offline revocation batch voiding, and local reproducible k-anonymity / differencing guardrails.
// Contains zero commercial endpoints and zero network I/O.

import type { ConsentGateDecision } from "./consent.js";

export const STATS_ENVELOPE_SCHEMA_VERSION = "stats-v1" as const;
export const DEFAULT_STATS_BATCH_TTL_MS = 7 * 86_400_000;
export const DEFAULT_MIN_AGGREGATE_PARTICIPANTS = 20;
export const DEFAULT_MAX_CONTRIBUTION_PER_PARTICIPANT = 25;
export const DEFAULT_MIN_ADJACENT_PERIOD_CHURN = 3;

export type StatsCountFields = Readonly<{
  eligibleTasks: number;
  labeledTasks: number;
  bothRight: number;
  candidateOnlyRight: number;
  baselineOnlyRight: number;
  bothWrong: number;
  unlabeled: number;
  insufficientEvidence: number;
  duplicateSends: number;
  wrongDispatches: number;
}>;

export type PolicyVersionPair = Readonly<{
  baseline: string;
  candidate: string;
}>;

export type StatsBatchEnvelope = Readonly<{
  schemaVersion: typeof STATS_ENVELOPE_SCHEMA_VERSION;
  batchNonce: string;
  periodBucket: string;
  policyVersionPair: PolicyVersionPair;
  evalRuleVersion: string;
  counts: StatsCountFields;
}>;

export type StatsValidationIssue = Readonly<{
  code:
    | "not_an_object"
    | "unknown_field_rejected"
    | "invalid_schema_version"
    | "invalid_batch_nonce"
    | "invalid_period_bucket"
    | "invalid_policy_version_pair"
    | "invalid_eval_rule_version"
    | "invalid_count_value"
    | "inconsistent_count_totals"
    | "sensitive_content_detected"
    | "unapproved_version_pair";
  field: string;
  detail: string;
}>;

export type StatsValidationResult = Readonly<{
  ok: boolean;
  envelope: StatsBatchEnvelope | null;
  issues: readonly StatsValidationIssue[];
}>;

export type PendingStatsBatch = Readonly<{
  batchId: string;
  accountScopeId: string;
  /** Full canonical scopeKey ("account::device::project") for project-level allowlist isolation. */
  scopeKey?: string;
  deviceScopeId?: string;
  projectScopeId?: string;
  createdAtMs: number;
  expiresAtMs: number;
  status: "pending" | "voided_revoked" | "voided_expired" | "confirmed";
  envelope: StatsBatchEnvelope;
}>;

export type LocalStatsQueueState = Readonly<{
  batches: readonly PendingStatsBatch[];
}>;

const TOP_LEVEL_ALLOWLIST = new Set([
  "schemaVersion",
  "batchNonce",
  "periodBucket",
  "policyVersionPair",
  "evalRuleVersion",
  "counts",
]);

const VERSION_PAIR_ALLOWLIST = new Set(["baseline", "candidate"]);

const COUNT_FIELD_ALLOWLIST = new Set<keyof StatsCountFields>([
  "eligibleTasks",
  "labeledTasks",
  "bothRight",
  "candidateOnlyRight",
  "baselineOnlyRight",
  "bothWrong",
  "unlabeled",
  "insufficientEvidence",
  "duplicateSends",
  "wrongDispatches",
]);

// Strict scalar formats: block free text, exact timestamps, file paths, emails, and user/session IDs.
const SAFE_NONCE_RE = /^[a-zA-Z0-9_-]{12,64}$/;
const SAFE_PERIOD_RE = /^20\d{2}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const SAFE_VERSION_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/;

const SENSITIVE_PATTERNS: readonly Readonly<{ code: string; re: RegExp }>[] = Object.freeze([
  { code: "unix_path", re: /(?:^|[\s"'`])\/(?:Users|home|var|etc|opt|Volumes|tmp)\/[^\s"'`]+/i },
  { code: "windows_path", re: /[A-Za-z]:\\[^\s"'`]+/ },
  { code: "email_address", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { code: "exact_iso_timestamp", re: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/ },
  { code: "auth_bearer", re: /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|api[_-]?key\s*[:=]\s*\S+)/i },
  { code: "provider_secret_key", re: /\b(?:sk-(?:(?:proj|ant|live)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{20,})|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/ },
  { code: "hex_long_hash", re: /\b[0-9a-f]{40,}\b/i },
  { code: "code_snippet", re: /\b(?:function\s+\w+\(|import\s+.+\s+from\s+|SELECT\s+.+\s+FROM\s+)\b/i },
]);

export function scanSensitiveText(
  text: string,
  extraCanaries: readonly string[] = [],
): readonly string[] {
  const hits: string[] = [];
  for (const p of SENSITIVE_PATTERNS) {
    if (p.re.test(text)) hits.push(p.code);
  }
  const lower = text.toLowerCase();
  for (const canary of extraCanaries) {
    const trimmed = canary.trim();
    if (trimmed.length >= 4 && lower.includes(trimmed.toLowerCase())) {
      hits.push(`canary:${trimmed.slice(0, 12)}`);
    }
  }
  return Object.freeze([...new Set(hits)]);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function nonNegInt(val: unknown): number | null {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 1_000_000 ? val : null;
}

/**
 * Shared client & receiver strict allowlist validator.
 * Any unknown field anywhere in the envelope causes whole-packet rejection.
 */
export function validateStatsBatchEnvelope(
  raw: unknown,
  options: Readonly<{
    approvedVersionPairs?: readonly PolicyVersionPair[];
    extraCanaries?: readonly string[];
  }> = {},
): StatsValidationResult {
  const issues: StatsValidationIssue[] = [];
  if (!isPlainRecord(raw)) {
    return Object.freeze({
      ok: false,
      envelope: null,
      issues: Object.freeze([Object.freeze({ code: "not_an_object" as const, field: "$", detail: "Envelope must be a plain object." })]),
    });
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_ALLOWLIST.has(key)) {
      issues.push(Object.freeze({ code: "unknown_field_rejected", field: key, detail: `Unknown top-level field "${key}" rejected.` }));
    }
  }

  if (raw.schemaVersion !== STATS_ENVELOPE_SCHEMA_VERSION) {
    issues.push(Object.freeze({ code: "invalid_schema_version", field: "schemaVersion", detail: `Expected ${STATS_ENVELOPE_SCHEMA_VERSION}.` }));
  }

  const batchNonce = typeof raw.batchNonce === "string" ? raw.batchNonce : "";
  if (!SAFE_NONCE_RE.test(batchNonce)) {
    issues.push(Object.freeze({ code: "invalid_batch_nonce", field: "batchNonce", detail: "batchNonce must be 12-64 URL-safe chars." }));
  }

  const periodBucket = typeof raw.periodBucket === "string" ? raw.periodBucket : "";
  if (!SAFE_PERIOD_RE.test(periodBucket)) {
    issues.push(Object.freeze({ code: "invalid_period_bucket", field: "periodBucket", detail: "periodBucket must be coarse ISO week YYYY-Www." }));
  }

  const evalRuleVersion = typeof raw.evalRuleVersion === "string" ? raw.evalRuleVersion : "";
  if (!SAFE_VERSION_RE.test(evalRuleVersion)) {
    issues.push(Object.freeze({ code: "invalid_eval_rule_version", field: "evalRuleVersion", detail: "Invalid evalRuleVersion format." }));
  }

  let pair: PolicyVersionPair | null = null;
  if (!isPlainRecord(raw.policyVersionPair)) {
    issues.push(Object.freeze({ code: "invalid_policy_version_pair", field: "policyVersionPair", detail: "policyVersionPair must be an object." }));
  } else {
    for (const k of Object.keys(raw.policyVersionPair)) {
      if (!VERSION_PAIR_ALLOWLIST.has(k)) {
        issues.push(Object.freeze({ code: "unknown_field_rejected", field: `policyVersionPair.${k}`, detail: `Unknown version pair key "${k}".` }));
      }
    }
    const baseline = typeof raw.policyVersionPair.baseline === "string" ? raw.policyVersionPair.baseline : "";
    const candidate = typeof raw.policyVersionPair.candidate === "string" ? raw.policyVersionPair.candidate : "";
    if (!SAFE_VERSION_RE.test(baseline) || !SAFE_VERSION_RE.test(candidate)) {
      issues.push(Object.freeze({ code: "invalid_policy_version_pair", field: "policyVersionPair", detail: "Version identifiers must match safe slug format." }));
    } else {
      pair = Object.freeze({ baseline, candidate });
      if (
        options.approvedVersionPairs &&
        !options.approvedVersionPairs.some(p => p.baseline === baseline && p.candidate === candidate)
      ) {
        issues.push(Object.freeze({ code: "unapproved_version_pair", field: "policyVersionPair", detail: "Policy version pair is not in the approved list." }));
      }
    }
  }

  const parsedCounts: Record<string, number> = {};
  if (!isPlainRecord(raw.counts)) {
    issues.push(Object.freeze({ code: "invalid_count_value", field: "counts", detail: "counts must be an object." }));
  } else {
    for (const k of Object.keys(raw.counts)) {
      if (!COUNT_FIELD_ALLOWLIST.has(k as keyof StatsCountFields)) {
        issues.push(Object.freeze({ code: "unknown_field_rejected", field: `counts.${k}`, detail: `Unknown count key "${k}".` }));
      }
    }
    for (const key of COUNT_FIELD_ALLOWLIST) {
      const n = nonNegInt(raw.counts[key]);
      if (n === null) {
        issues.push(Object.freeze({ code: "invalid_count_value", field: `counts.${key}`, detail: `counts.${key} must be a non-negative integer.` }));
      } else {
        parsedCounts[key] = n;
      }
    }
    if (Object.keys(parsedCounts).length === COUNT_FIELD_ALLOWLIST.size) {
      const c = parsedCounts as unknown as StatsCountFields;
      const pairedSum = c.bothRight + c.candidateOnlyRight + c.baselineOnlyRight + c.bothWrong;
      if (pairedSum !== c.labeledTasks) {
        issues.push(Object.freeze({
          code: "inconsistent_count_totals",
          field: "counts.labeledTasks",
          detail: `paired sum (${pairedSum}) must equal labeledTasks (${c.labeledTasks}).`,
        }));
      }
      if (c.labeledTasks + c.unlabeled + c.insufficientEvidence > c.eligibleTasks) {
        issues.push(Object.freeze({
          code: "inconsistent_count_totals",
          field: "counts.eligibleTasks",
          detail: "labeledTasks + unlabeled + insufficientEvidence cannot exceed eligibleTasks.",
        }));
      }
    }
  }

  // Deep scan serialized payload for any sensitive content or canary markers.
  const serialized = JSON.stringify(raw);
  const sensitiveHits = scanSensitiveText(serialized, options.extraCanaries);
  for (const hit of sensitiveHits) {
    issues.push(Object.freeze({ code: "sensitive_content_detected", field: "$", detail: `Sensitive pattern detected: ${hit}` }));
  }

  if (issues.length > 0 || !pair) {
    return Object.freeze({ ok: false, envelope: null, issues: Object.freeze(issues) });
  }

  const envelope: StatsBatchEnvelope = Object.freeze({
    schemaVersion: STATS_ENVELOPE_SCHEMA_VERSION,
    batchNonce,
    periodBucket,
    policyVersionPair: pair,
    evalRuleVersion,
    counts: Object.freeze({
      eligibleTasks: parsedCounts.eligibleTasks!,
      labeledTasks: parsedCounts.labeledTasks!,
      bothRight: parsedCounts.bothRight!,
      candidateOnlyRight: parsedCounts.candidateOnlyRight!,
      baselineOnlyRight: parsedCounts.baselineOnlyRight!,
      bothWrong: parsedCounts.bothWrong!,
      unlabeled: parsedCounts.unlabeled!,
      insufficientEvidence: parsedCounts.insufficientEvidence!,
      duplicateSends: parsedCounts.duplicateSends!,
      wrongDispatches: parsedCounts.wrongDispatches!,
    }),
  });
  return Object.freeze({ ok: true, envelope, issues: Object.freeze([]) });
}

/**
 * Ensures error/diagnostic outputs never echo raw prompt, code, or rejected payload bodies.
 */
export function sanitizeStatsErrorCode(rawError: unknown): Readonly<{ errorCode: string; safeMessage: string }> {
  if (typeof rawError === "string") {
    const code = rawError.replace(/[^a-z0-9_:-]/gi, "").slice(0, 48) || "stats_rejected";
    return Object.freeze({ errorCode: code, safeMessage: `Aggregate stats request failed (${code}).` });
  }
  if (rawError && typeof rawError === "object" && "code" in rawError && typeof (rawError as { code: unknown }).code === "string") {
    const code = ((rawError as { code: string }).code).replace(/[^a-z0-9_:-]/gi, "").slice(0, 48) || "stats_rejected";
    return Object.freeze({ errorCode: code, safeMessage: `Aggregate stats request failed (${code}).` });
  }
  return Object.freeze({ errorCode: "stats_rejected", safeMessage: "Aggregate stats request failed (stats_rejected)." });
}

export function createEmptyStatsQueue(): LocalStatsQueueState {
  return Object.freeze({ batches: Object.freeze([]) });
}

export function enqueueStatsBatch(
  queue: LocalStatsQueueState,
  input: Readonly<{
    batchId: string;
    accountScopeId: string;
    scopeKey?: string;
    deviceScopeId?: string;
    projectScopeId?: string;
    envelope: unknown;
    consentGate: ConsentGateDecision;
    nowMs: number;
    ttlMs?: number;
    approvedVersionPairs?: readonly PolicyVersionPair[];
    extraCanaries?: readonly string[];
  }>,
): Readonly<{ queue: LocalStatsQueueState; accepted: boolean; reason: string; issues: readonly StatsValidationIssue[] }> {
  if (!input.consentGate.allowed) {
    return Object.freeze({ queue, accepted: false, reason: `consent_blocked:${input.consentGate.reasonCode}`, issues: Object.freeze([]) });
  }
  const validated = validateStatsBatchEnvelope(input.envelope, {
    ...(input.approvedVersionPairs ? { approvedVersionPairs: input.approvedVersionPairs } : {}),
    ...(input.extraCanaries ? { extraCanaries: input.extraCanaries } : {}),
  });
  if (!validated.ok || !validated.envelope) {
    return Object.freeze({ queue, accepted: false, reason: "envelope_rejected", issues: validated.issues });
  }
  const ttlMs = input.ttlMs ?? DEFAULT_STATS_BATCH_TTL_MS;
  const entry: PendingStatsBatch = Object.freeze({
    batchId: input.batchId,
    accountScopeId: input.accountScopeId.trim(),
    ...(input.scopeKey ? { scopeKey: input.scopeKey.trim() } : {}),
    ...(input.deviceScopeId ? { deviceScopeId: input.deviceScopeId.trim() } : {}),
    ...(input.projectScopeId ? { projectScopeId: input.projectScopeId.trim() } : {}),
    createdAtMs: input.nowMs,
    expiresAtMs: input.nowMs + ttlMs,
    status: "pending",
    envelope: validated.envelope,
  });
  return Object.freeze({
    queue: Object.freeze({ batches: Object.freeze([...queue.batches, entry]) }),
    accepted: true,
    reason: "enqueued",
    issues: Object.freeze([]),
  });
}

/**
 * Voids all pending/unsent batches for an account immediately upon sharing revocation or disablement.
 * Ensures offline revocation never backfills old batches after restart or reconnection.
 */
export function voidPendingStatsBatches(
  queue: LocalStatsQueueState,
  accountScopeId: string,
): LocalStatsQueueState {
  const cleanId = accountScopeId.trim();
  const next = queue.batches.map(b =>
    b.accountScopeId === cleanId && b.status === "pending"
      ? Object.freeze({ ...b, status: "voided_revoked" as const })
      : b,
  );
  return Object.freeze({ batches: Object.freeze(next) });
}

/**
 * Voids pending batches for an account whose project scopeKey is no longer in the active allowlist.
 * Fail-closed: legacy pending batches lacking a scopeKey are also voided whenever a project allowlist is active.
 */
export function voidDisallowedProjectStatsBatches(
  queue: LocalStatsQueueState,
  accountScopeId: string,
  allowedProjectScopes: readonly string[],
): LocalStatsQueueState {
  if (allowedProjectScopes.length === 0) return queue;
  const cleanId = accountScopeId.trim();
  const allowedSet = new Set(allowedProjectScopes.map(s => s.trim()));
  let changed = false;
  const next = queue.batches.map(b => {
    if (b.accountScopeId !== cleanId || b.status !== "pending") return b;
    if (b.scopeKey && allowedSet.has(b.scopeKey)) return b;
    changed = true;
    return Object.freeze({ ...b, status: "voided_revoked" as const });
  });
  return changed ? Object.freeze({ batches: Object.freeze(next) }) : queue;
}

export function pruneExpiredStatsBatches(queue: LocalStatsQueueState, nowMs: number): LocalStatsQueueState {
  const next = queue.batches.map(b =>
    b.status === "pending" && nowMs >= b.expiresAtMs
      ? Object.freeze({ ...b, status: "voided_expired" as const })
      : b,
  );
  return Object.freeze({ batches: Object.freeze(next) });
}

export function listSendableStatsBatches(
  queue: LocalStatsQueueState,
  accountScopeId: string,
  consentGate: ConsentGateDecision,
  nowMs: number,
  options?: Readonly<{
    scopeKey?: string;
    allowedProjectScopes?: readonly string[];
  }>,
): readonly PendingStatsBatch[] {
  if (!consentGate.allowed) return Object.freeze([]);
  const cleanId = accountScopeId.trim();
  const targetScopeKey = options?.scopeKey?.trim();
  const allowedSet =
    options?.allowedProjectScopes && options.allowedProjectScopes.length > 0
      ? new Set(options.allowedProjectScopes.map(s => s.trim()))
      : null;
  return Object.freeze(
    queue.batches.filter(b => {
      if (b.accountScopeId !== cleanId || b.status !== "pending" || nowMs >= b.expiresAtMs) return false;
      if (targetScopeKey && b.scopeKey !== targetScopeKey) return false;
      if (allowedSet && (!b.scopeKey || !allowedSet.has(b.scopeKey))) return false;
      return true;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Reproducible local aggregate release guardrails (k-anonymity, contribution bounding,
// retry idempotency, nonce unlinkability, and adjacent-period differencing protection).
// ---------------------------------------------------------------------------------------------

export type AggregateSubmission = Readonly<{
  /** Ephemeral test/simulation participant slot used solely to verify k-anonymity thresholds; never stored in released output. */
  participantSlot: string;
  envelope: StatsBatchEnvelope;
}>;

export type AggregateReleaseConfig = Readonly<{
  minParticipants?: number;
  maxContributionPerParticipant?: number;
  minAdjacentPeriodChurn?: number;
  previousPeriodParticipantSlots?: readonly string[];
  previousPeriodNonces?: readonly string[];
  aggregatorAvailable?: boolean;
}>;

export type AggregateReleaseResult = Readonly<{
  released: boolean;
  reason:
    | "released"
    | "aggregator_unavailable_no_fallback"
    | "below_participant_threshold"
    | "adjacent_period_differencing_risk"
    | "nonce_cross_period_reuse_blocked"
    | "subgroup_suppressed";
  uniqueParticipants: number;
  deduplicatedBatches: number;
  duplicateRetriesIgnored: number;
  clippedParticipants: number;
  totals: StatsCountFields | null;
}>;

function emptyCounts(): Record<keyof StatsCountFields, number> {
  return {
    eligibleTasks: 0,
    labeledTasks: 0,
    bothRight: 0,
    candidateOnlyRight: 0,
    baselineOnlyRight: 0,
    bothWrong: 0,
    unlabeled: 0,
    insufficientEvidence: 0,
    duplicateSends: 0,
    wrongDispatches: 0,
  };
}

function clipContribution(c: StatsCountFields, cap: number): { counts: StatsCountFields; clipped: boolean } {
  if (c.eligibleTasks <= cap) return { counts: c, clipped: false };
  const scale = cap / c.eligibleTasks;
  const bothRight = Math.floor(c.bothRight * scale);
  const candidateOnlyRight = Math.floor(c.candidateOnlyRight * scale);
  const baselineOnlyRight = Math.floor(c.baselineOnlyRight * scale);
  const bothWrong = Math.floor(c.bothWrong * scale);
  const labeledTasks = bothRight + candidateOnlyRight + baselineOnlyRight + bothWrong;
  const remaining = Math.max(0, cap - labeledTasks);
  const unlabeled = Math.min(remaining, Math.floor(c.unlabeled * scale));
  const insufficientEvidence = Math.min(Math.max(0, remaining - unlabeled), Math.floor(c.insufficientEvidence * scale));
  return {
    clipped: true,
    counts: Object.freeze({
      eligibleTasks: cap,
      labeledTasks,
      bothRight,
      candidateOnlyRight,
      baselineOnlyRight,
      bothWrong,
      unlabeled,
      insufficientEvidence,
      duplicateSends: Math.min(cap, c.duplicateSends),
      wrongDispatches: Math.min(cap, c.wrongDispatches),
    }),
  };
}

/**
 * Evaluates whether a set of allowlisted aggregate submissions can be safely released as group stats.
 * Never falls back to per-event upload if the aggregator is unavailable.
 */
export function evaluateAggregateRelease(
  submissions: readonly AggregateSubmission[],
  config: AggregateReleaseConfig = {},
): AggregateReleaseResult {
  if (config.aggregatorAvailable === false) {
    return Object.freeze({
      released: false,
      reason: "aggregator_unavailable_no_fallback",
      uniqueParticipants: 0,
      deduplicatedBatches: 0,
      duplicateRetriesIgnored: 0,
      clippedParticipants: 0,
      totals: null,
    });
  }

  const minParticipants = config.minParticipants ?? DEFAULT_MIN_AGGREGATE_PARTICIPANTS;
  const maxContrib = config.maxContributionPerParticipant ?? DEFAULT_MAX_CONTRIBUTION_PER_PARTICIPANT;
  const minChurn = config.minAdjacentPeriodChurn ?? DEFAULT_MIN_ADJACENT_PERIOD_CHURN;
  const prevNonces = new Set(config.previousPeriodNonces ?? []);

  // Deduplicate retries by batchNonce (idempotent retry) and block cross-period nonce reuse.
  const seenNonces = new Set<string>();
  let duplicateRetriesIgnored = 0;
  const uniqueSubs: AggregateSubmission[] = [];
  for (const sub of submissions) {
    const check = validateStatsBatchEnvelope(sub.envelope);
    if (!check.ok) continue;
    if (prevNonces.has(sub.envelope.batchNonce)) {
      return Object.freeze({
        released: false,
        reason: "nonce_cross_period_reuse_blocked",
        uniqueParticipants: 0,
        deduplicatedBatches: uniqueSubs.length,
        duplicateRetriesIgnored,
        clippedParticipants: 0,
        totals: null,
      });
    }
    if (seenNonces.has(sub.envelope.batchNonce)) {
      duplicateRetriesIgnored += 1;
      continue;
    }
    seenNonces.add(sub.envelope.batchNonce);
    uniqueSubs.push(sub);
  }

  // Group by participant slot so 1 user submitting 100 tasks counts as 1 participant, never 100.
  const byParticipant = new Map<string, StatsCountFields>();
  for (const sub of uniqueSubs) {
    const prev = byParticipant.get(sub.participantSlot);
    const cur = sub.envelope.counts;
    if (!prev) {
      byParticipant.set(sub.participantSlot, cur);
    } else {
      byParticipant.set(
        sub.participantSlot,
        Object.freeze({
          eligibleTasks: prev.eligibleTasks + cur.eligibleTasks,
          labeledTasks: prev.labeledTasks + cur.labeledTasks,
          bothRight: prev.bothRight + cur.bothRight,
          candidateOnlyRight: prev.candidateOnlyRight + cur.candidateOnlyRight,
          baselineOnlyRight: prev.baselineOnlyRight + cur.baselineOnlyRight,
          bothWrong: prev.bothWrong + cur.bothWrong,
          unlabeled: prev.unlabeled + cur.unlabeled,
          insufficientEvidence: prev.insufficientEvidence + cur.insufficientEvidence,
          duplicateSends: prev.duplicateSends + cur.duplicateSends,
          wrongDispatches: prev.wrongDispatches + cur.wrongDispatches,
        }),
      );
    }
  }

  const uniqueParticipants = byParticipant.size;
  if (uniqueParticipants < minParticipants) {
    return Object.freeze({
      released: false,
      reason: "below_participant_threshold",
      uniqueParticipants,
      deduplicatedBatches: uniqueSubs.length,
      duplicateRetriesIgnored,
      clippedParticipants: 0,
      totals: null,
    });
  }

  // Adjacent-period differencing check: block releasing if symmetric difference with previous period
  // is small enough (e.g., 1-2 people joined/left) to isolate an individual by subtraction.
  if (config.previousPeriodParticipantSlots && config.previousPeriodParticipantSlots.length > 0) {
    const prevSet = new Set(config.previousPeriodParticipantSlots);
    const curSet = new Set(byParticipant.keys());
    let symDiff = 0;
    for (const p of curSet) if (!prevSet.has(p)) symDiff += 1;
    for (const p of prevSet) if (!curSet.has(p)) symDiff += 1;
    if (symDiff > 0 && symDiff < minChurn) {
      return Object.freeze({
        released: false,
        reason: "adjacent_period_differencing_risk",
        uniqueParticipants,
        deduplicatedBatches: uniqueSubs.length,
        duplicateRetriesIgnored,
        clippedParticipants: 0,
        totals: null,
      });
    }
  }

  // Subgroup check: if submissions span multiple policyVersionPairs, every non-empty subgroup
  // must independently satisfy minParticipants or the sliced release is suppressed.
  const pairParticipants = new Map<string, Set<string>>();
  for (const sub of uniqueSubs) {
    const key = `${sub.envelope.policyVersionPair.baseline}::${sub.envelope.policyVersionPair.candidate}`;
    let set = pairParticipants.get(key);
    if (!set) {
      set = new Set();
      pairParticipants.set(key, set);
    }
    set.add(sub.participantSlot);
  }
  for (const set of pairParticipants.values()) {
    if (set.size < minParticipants) {
      return Object.freeze({
        released: false,
        reason: "subgroup_suppressed",
        uniqueParticipants,
        deduplicatedBatches: uniqueSubs.length,
        duplicateRetriesIgnored,
        clippedParticipants: 0,
        totals: null,
      });
    }
  }

  const totals = emptyCounts();
  let clippedParticipants = 0;
  for (const rawCounts of byParticipant.values()) {
    const { counts, clipped } = clipContribution(rawCounts, maxContrib);
    if (clipped) clippedParticipants += 1;
    for (const k of COUNT_FIELD_ALLOWLIST) {
      totals[k] += counts[k];
    }
  }

  return Object.freeze({
    released: true,
    reason: "released",
    uniqueParticipants,
    deduplicatedBatches: uniqueSubs.length,
    duplicateRetriesIgnored,
    clippedParticipants,
    totals: Object.freeze(totals),
  });
}

// ---------------------------------------------------------------------------------------------
// Transparent 5-category deletion receipt contract (EV10).
// ---------------------------------------------------------------------------------------------

export type RemoteWithdrawalStatus = "not_applicable" | "pending" | "confirmed" | "failed";

export type DeletionTransparencyReport = Readonly<{
  requestId: string;
  allDeleted: boolean;
  localLearningData: Readonly<{ cleared: boolean; removedSamples: number; removedCorrections: number; removedPreferences: number }>;
  pendingStatsBatches: Readonly<{ voidedCount: number; remainingPending: number }>;
  remoteUnaggregatedContribution: Readonly<{ status: RemoteWithdrawalStatus; retryable: boolean; detail: string }>;
  irreversiblePublishedAggregates: Readonly<{ retained: true; notice: string }>;
  replayReceiptsAndNativeHistory: Readonly<{ managedSeparately: true; notice: string }>;
}>;

export function buildDeletionTransparencyReport(input: Readonly<{
  requestId: string;
  removedSamples: number;
  removedCorrections: number;
  removedPreferences: number;
  voidedPendingBatches: number;
  remainingPendingBatches: number;
  remoteWithdrawalStatus: RemoteWithdrawalStatus;
  remoteDetail?: string;
}>): DeletionTransparencyReport {
  const localCleared = input.remainingPendingBatches === 0;
  const remoteDone =
    input.remoteWithdrawalStatus === "not_applicable" ||
    input.remoteWithdrawalStatus === "confirmed";
  return Object.freeze({
    requestId: input.requestId,
    // Never claim full deletion while remote withdrawal is pending or failed.
    allDeleted: localCleared && remoteDone,
    localLearningData: Object.freeze({
      cleared: true,
      removedSamples: input.removedSamples,
      removedCorrections: input.removedCorrections,
      removedPreferences: input.removedPreferences,
    }),
    pendingStatsBatches: Object.freeze({
      voidedCount: input.voidedPendingBatches,
      remainingPending: input.remainingPendingBatches,
    }),
    remoteUnaggregatedContribution: Object.freeze({
      status: input.remoteWithdrawalStatus,
      retryable: input.remoteWithdrawalStatus === "pending" || input.remoteWithdrawalStatus === "failed",
      detail:
        input.remoteDetail ??
        (input.remoteWithdrawalStatus === "confirmed"
          ? "Unaggregated server-side contributions confirmed withdrawn."
          : input.remoteWithdrawalStatus === "not_applicable"
            ? "No remote aggregate contributions were sent."
            : "Remote withdrawal not yet confirmed; retry with the same requestId."),
    }),
    irreversiblePublishedAggregates: Object.freeze({
      retained: true,
      notice: "Already-published anonymous group totals cannot be split back to an individual and remain in historical version reports.",
    }),
    replayReceiptsAndNativeHistory: Object.freeze({
      managedSeparately: true,
      notice: "Dispatch replay/dedup receipts and native agent session histories are stored separately with their own retention and cleanup controls.",
    }),
  });
}
