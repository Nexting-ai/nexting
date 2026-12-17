// Pure zero-I/O Track A local project-scoped session-ranking preference learner and read-only port for Node 05.
// Enforces account/device/project isolation, bounded soft score deltas, anti-overfitting compound features,
// no sessionId pinning, time decay, exact per-correction revocation, and zero hard-constraint overrides.

import { evaluateConsentGate, formatConsentScopeKey, type ConsentScopeKey, type ConsentState } from "./consent.js";
import type { NodeAttributionReport } from "./attribution.js";

export const LOCAL_PREFERENCE_VERSION = "local-pref-v1" as const;
export const DEFAULT_MAX_ABS_SCORE_DELTA = 15;
export const DEFAULT_DECAY_HALF_LIFE_MS = 30 * 86_400_000;
export const DEFAULT_SAMPLE_RETENTION_MS = 30 * 86_400_000;
export const DEFAULT_CORRECTION_RETENTION_MS = 90 * 86_400_000;
export const DEFAULT_MAX_LOCAL_SAMPLES = 500;
export const DEFAULT_MAX_LOCAL_CORRECTIONS = 500;

export type PreferenceScopeKey = ConsentScopeKey;

export type FrozenTaskFeatureSummary = Readonly<{
  snapshotDigest: string;
  featureTokens: readonly string[];
  fileScopeHints: readonly string[];
  workItemPrefix: string | null;
  hasExplicitTarget: boolean;
}>;

export type EligibleCandidateView = Readonly<{
  candidateSlotId: string;
  engine: string;
  cacheState: "hot" | "cold";
  baseScore: number;
  matchedFeatureTokens: readonly string[];
  matchedFileHints: readonly string[];
  idleMs: number;
}>;

export type CandidateScoreDelta = Readonly<{
  candidateSlotId: string;
  scoreDelta: number;
  contributingCorrectionIds: readonly string[];
  explanationCode: "project_feature_preference" | "none";
}>;

export type LocalPreferenceMode = "disabled" | "shadow_only" | "active_local";

export type LocalPreferenceAdjustmentResult = Readonly<{
  applied: boolean;
  mode: LocalPreferenceMode;
  policyVersion: string;
  maxAbsDelta: number;
  adjustments: readonly CandidateScoreDelta[];
  shadowPreferredSlotId: string | null;
}>;

/**
 * Read-only port injected by Node 10 into Node 05 (DispatchDecisionEngine).
 * Never mutates state, never performs I/O, never receives a deliver callback,
 * and is skipped completely whenever explicit targetSessionId/engine pinning applies.
 */
export interface LocalPreferenceReadPort {
  evaluateAdjustments(input: Readonly<{
    scope: PreferenceScopeKey;
    taskFeatures: FrozenTaskFeatureSummary;
    eligibleCandidates: readonly EligibleCandidateView[];
    nowMs: number;
  }>): LocalPreferenceAdjustmentResult;
}

export type StoredCorrectionRecord = Readonly<{
  correctionId: string;
  scopeKey: string;
  dispatchId: string;
  attributionId: string;
  recordedAtMs: number;
  /** Features unique to the preferred session vs the rejected session (never raw text or sessionId). */
  preferredFeatures: readonly string[];
  rejectedFeatures: readonly string[];
  preferredFileHints: readonly string[];
  rejectedFileHints: readonly string[];
  taskFeatures: readonly string[];
}>;

export type StoredLocalSample = Readonly<{
  sampleId: string;
  scopeKey: string;
  dispatchId: string;
  recordedAtMs: number;
  snapshotDigest: string;
  featureTokens: readonly string[];
  selectedSlotId: string | null;
  labeled: boolean;
}>;

export type ScopeActivationState = Readonly<{
  mode: LocalPreferenceMode;
  policyVersion: string;
  lastKnownGoodVersion: string;
  lockedSafeAfterRollback: boolean;
  rollbackReason: string | null;
  updatedAtMs: number;
}>;

export type LocalPreferenceStoreState = Readonly<{
  schemaVersion: typeof LOCAL_PREFERENCE_VERSION;
  samples: readonly StoredLocalSample[];
  corrections: readonly StoredCorrectionRecord[];
  scopeModes: Readonly<Record<string, ScopeActivationState>>;
}>;

// Bilingual concept canonicalization to prevent R29 paraphrase & R30 cross-language misses while keeping
// distinct sub-domains separated (e.g., "order progress" vs "order shipping").
const CONCEPT_PATTERNS: readonly Readonly<{ concept: string; re: RegExp }>[] = Object.freeze([
  { concept: "c:refund", re: /退款|退货|返款|撤单|refunds?|chargebacks?|reimburse/gi },
  { concept: "c:login", re: /登录|登入|鉴权|认证|口令|密码|login|signin|sign-in|auth|oauth|session-token/gi },
  { concept: "c:shipping", re: /发货|物流|配送|快递|运单|履约|shipping|shipment|dispatch-parcel|fulfillment|delivery-track/gi },
  { concept: "c:progress", re: /进度|状态查询|排期|里程碑|阶段状态|progress|status-check|milestone|eta/gi },
  { concept: "c:invoice", re: /发票|开票|税票|账单|结算|invoice|billing|receipt-tax|checkout|settlement/gi },
  { concept: "c:order", re: /订单|工单|采购单|orders?/gi },
  { concept: "c:payment", re: /支付|收款|扣款|付款|payment|paywall|stripe|charge/gi },
  { concept: "c:inventory", re: /库存|备货|仓储|sku|inventory|warehouse|stock/gi },
  { concept: "c:report", re: /报表|统计|导出|汇总|report|export|csv|summary|analytics/gi },
  { concept: "c:notification", re: /推送|通知|提醒|告警|push|apns|notification|alert/gi },
  { concept: "c:search", re: /搜索|检索|索引|查询|search|index|query/gi },
  { concept: "c:ui", re: /界面|样式|布局|弹窗|按钮|卡片|ui|layout|css|modal|card|theme/gi },
]);

// High-frequency broad domain nouns that must NOT by themselves swing ranking when paired with
// distinct actions (prevents "订单进度" from colliding with "订单发货").
const GENERIC_BROAD_TOKENS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "fix", "update", "check", "add", "change",
  "task", "work", "issue", "file", "code", "test", "bug", "error", "help", "please",
  "订单", "问题", "处理", "修复", "更新", "修改", "检查", "一下", "这个", "那个", "继续", "帮忙",
  "c:order",
]);

function normalizeFileHint(filePath: string): string | null {
  const clean = filePath.replace(/\\/g, "/").trim().toLowerCase();
  if (!clean) return null;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const tail = parts.slice(-2).join("/");
  // Strip any leading absolute root markers; keep only relative module/file hint.
  return `f:${tail.replace(/^[^a-z0-9_.-]+/, "")}`;
}

export function extractWorkItemPrefix(workItemId?: string | null): string | null {
  if (!workItemId) return null;
  const match = workItemId.trim().match(/^([A-Za-z]{1,8})[-_]?(\d+)/);
  return match ? `w:${match[1]!.toLowerCase()}` : null;
}

/**
 * Extracts desensitized feature tokens (bilingual canonical concepts + compound pairs + relative file hints)
 * designed to generalize across paraphrases/languages while resisting broad single-word collisions.
 */
export function extractDesensitizedFeatures(input: Readonly<{
  text: string;
  files?: readonly string[];
  workItemId?: string | null;
}>): Readonly<{ featureTokens: readonly string[]; fileScopeHints: readonly string[]; workItemPrefix: string | null }> {
  const raw = input.text ?? "";
  const lower = raw.toLowerCase();
  const concepts: string[] = [];
  for (const entry of CONCEPT_PATTERNS) {
    entry.re.lastIndex = 0;
    if (entry.re.test(raw)) concepts.push(entry.concept);
  }

  const tokens = new Set<string>();
  const specificConcepts = concepts.filter(c => !GENERIC_BROAD_TOKENS.has(c));
  for (const c of specificConcepts) tokens.add(c);

  // Add ordered compound concept pairs (e.g., "c:order+c:progress" vs "c:order+c:shipping")
  // so shared broad domain nouns require action agreement to match strongly.
  const sortedConcepts = [...new Set(concepts)].sort();
  for (let i = 0; i < sortedConcepts.length; i++) {
    for (let j = i + 1; j < sortedConcepts.length; j++) {
      tokens.add(`${sortedConcepts[i]}+${sortedConcepts[j]}`);
    }
  }

  // English lexical tokens (length >= 3, excluding generic stopwords).
  const enMatches = lower.match(/[a-z][a-z0-9_-]{2,24}/g) ?? [];
  for (const w of enMatches) {
    if (!GENERIC_BROAD_TOKENS.has(w) && !/^(?:slot|session|task|user|project)\d*$/.test(w)) {
      tokens.add(`en:${w}`);
    }
  }

  // Specific Chinese 2-to-4-char terms (excluding generic broad words).
  const zhRuns = raw.match(/[\u4e00-\u9fff]{2,8}/g) ?? [];
  for (const run of zhRuns) {
    if (run.length <= 4 && !GENERIC_BROAD_TOKENS.has(run)) {
      tokens.add(`zh:${run}`);
    } else if (run.length > 4) {
      // Split long Chinese runs into non-generic 2-char and 4-char windows without emitting generic nouns.
      for (let i = 0; i + 2 <= run.length; i += 2) {
        const sub = run.slice(i, i + 2);
        if (!GENERIC_BROAD_TOKENS.has(sub)) tokens.add(`zh:${sub}`);
      }
      if (run.length >= 4) {
        const tail4 = run.slice(-4);
        if (!GENERIC_BROAD_TOKENS.has(tail4)) tokens.add(`zh:${tail4}`);
      }
    }
  }

  const fileHints = new Set<string>();
  for (const f of input.files ?? []) {
    const h = normalizeFileHint(f);
    if (h) fileHints.add(h);
  }
  const workItemPrefix = extractWorkItemPrefix(input.workItemId);
  if (workItemPrefix) tokens.add(workItemPrefix);

  return Object.freeze({
    featureTokens: Object.freeze([...tokens].slice(0, 40)),
    fileScopeHints: Object.freeze([...fileHints].slice(0, 16)),
    workItemPrefix,
  });
}

export function createEmptyLocalPreferenceState(): LocalPreferenceStoreState {
  return Object.freeze({
    schemaVersion: LOCAL_PREFERENCE_VERSION,
    samples: Object.freeze([]),
    corrections: Object.freeze([]),
    scopeModes: Object.freeze({}),
  });
}

export function pruneLocalPreferenceState(
  state: LocalPreferenceStoreState,
  nowMs: number,
  options: Readonly<{
    sampleRetentionMs?: number;
    correctionRetentionMs?: number;
    maxSamples?: number;
    maxCorrections?: number;
  }> = {},
): LocalPreferenceStoreState {
  const sampleTtl = options.sampleRetentionMs ?? DEFAULT_SAMPLE_RETENTION_MS;
  const corrTtl = options.correctionRetentionMs ?? DEFAULT_CORRECTION_RETENTION_MS;
  const maxSamples = options.maxSamples ?? DEFAULT_MAX_LOCAL_SAMPLES;
  const maxCorr = options.maxCorrections ?? DEFAULT_MAX_LOCAL_CORRECTIONS;

  const keptSamples = state.samples
    .filter(s => nowMs - s.recordedAtMs <= sampleTtl)
    .slice(-maxSamples);
  const keptCorrections = state.corrections
    .filter(c => nowMs - c.recordedAtMs <= corrTtl)
    .slice(-maxCorr);

  return Object.freeze({
    ...state,
    samples: Object.freeze(keptSamples),
    corrections: Object.freeze(keptCorrections),
  });
}

export function recordLocalSample(
  state: LocalPreferenceStoreState,
  consentState: ConsentState,
  input: Readonly<{
    sampleId: string;
    scope: PreferenceScopeKey;
    dispatchId: string;
    recordedAtMs: number;
    snapshotDigest: string;
    featureTokens: readonly string[];
    selectedSlotId: string | null;
    labeled: boolean;
  }>,
): Readonly<{ state: LocalPreferenceStoreState; recorded: boolean; reason: string }> {
  const gate = evaluateConsentGate(consentState, {
    channel: "local_learning",
    scope: input.scope,
    eventAtMs: input.recordedAtMs,
  });
  if (!gate.allowed) {
    return Object.freeze({ state, recorded: false, reason: gate.reasonCode });
  }
  const scopeKey = formatConsentScopeKey(input.scope);
  const sample: StoredLocalSample = Object.freeze({
    sampleId: input.sampleId,
    scopeKey,
    dispatchId: input.dispatchId,
    recordedAtMs: input.recordedAtMs,
    snapshotDigest: input.snapshotDigest,
    featureTokens: Object.freeze([...new Set(input.featureTokens)]),
    selectedSlotId: input.selectedSlotId,
    labeled: input.labeled,
  });
  const next = pruneLocalPreferenceState(
    Object.freeze({ ...state, samples: Object.freeze([...state.samples, sample]) }),
    input.recordedAtMs,
  );
  return Object.freeze({ state: next, recorded: true, reason: "recorded" });
}

export type RecordCorrectionInput = Readonly<{
  correctionId: string;
  scope: PreferenceScopeKey;
  attribution: NodeAttributionReport;
  preferredSessionFeatures: readonly string[];
  rejectedSessionFeatures: readonly string[];
  preferredFileHints?: readonly string[];
  rejectedFileHints?: readonly string[];
  taskFeatures: readonly string[];
  recordedAtMs: number;
}>;

/**
 * Records a verified pairwise correction ONLY if Node 09's learningAdmission.eligibleForTrackA is true
 * and current local_learning consent gate allows this account/device/project scope.
 * Computes symmetric difference between preferred and rejected session features so shared broad nouns
 * cancel out and never cause shallow single-word collision overfitting.
 */
export function recordVerifiedCorrection(
  state: LocalPreferenceStoreState,
  consentState: ConsentState,
  input: RecordCorrectionInput,
): Readonly<{ state: LocalPreferenceStoreState; accepted: boolean; reason: string }> {
  const gate = evaluateConsentGate(consentState, {
    channel: "local_learning",
    scope: input.scope,
    eventAtMs: input.recordedAtMs,
  });
  if (!gate.allowed) {
    return Object.freeze({ state, accepted: false, reason: `consent:${gate.reasonCode}` });
  }
  if (!input.attribution.learningAdmission.eligibleForTrackA) {
    return Object.freeze({
      state,
      accepted: false,
      reason: input.attribution.learningAdmission.blockedReasons[0] ?? "not_eligible_for_track_a",
    });
  }

  const scopeKey = formatConsentScopeKey(input.scope);
  const prefSet = new Set(input.preferredSessionFeatures.filter(t => !GENERIC_BROAD_TOKENS.has(t)));
  const rejSet = new Set(input.rejectedSessionFeatures.filter(t => !GENERIC_BROAD_TOKENS.has(t)));
  const prefFiles = new Set(input.preferredFileHints ?? []);
  const rejFiles = new Set(input.rejectedFileHints ?? []);

  // Cancel out shared features between preferred and rejected sessions to prevent broad-word overfitting.
  const distinctPreferred = [...prefSet].filter(f => !rejSet.has(f));
  const distinctRejected = [...rejSet].filter(f => !prefSet.has(f));
  const distinctPrefFiles = [...prefFiles].filter(f => !rejFiles.has(f));
  const distinctRejFiles = [...rejFiles].filter(f => !prefFiles.has(f));

  if (distinctPreferred.length === 0 && distinctPrefFiles.length === 0 && distinctRejected.length === 0 && distinctRejFiles.length === 0) {
    return Object.freeze({ state, accepted: false, reason: "no_discriminative_features" });
  }

  const rec: StoredCorrectionRecord = Object.freeze({
    correctionId: input.correctionId,
    scopeKey,
    dispatchId: input.attribution.dispatchId,
    attributionId: input.attribution.attributionId,
    recordedAtMs: input.recordedAtMs,
    preferredFeatures: Object.freeze(distinctPreferred),
    rejectedFeatures: Object.freeze(distinctRejected),
    preferredFileHints: Object.freeze(distinctPrefFiles),
    rejectedFileHints: Object.freeze(distinctRejFiles),
    taskFeatures: Object.freeze([...new Set(input.taskFeatures.filter(t => !GENERIC_BROAD_TOKENS.has(t)))]),
  });

  const existingMode = state.scopeModes[scopeKey];
  const nextScopeModes = existingMode
    ? state.scopeModes
    : Object.freeze({
        ...state.scopeModes,
        [scopeKey]: Object.freeze({
          mode: "shadow_only" as const,
          policyVersion: `${LOCAL_PREFERENCE_VERSION}:shadow`,
          lastKnownGoodVersion: "generic",
          lockedSafeAfterRollback: false,
          rollbackReason: null,
          updatedAtMs: input.recordedAtMs,
        }),
      });

  const pruned = pruneLocalPreferenceState(
    Object.freeze({
      ...state,
      corrections: Object.freeze([...state.corrections.filter(c => c.correctionId !== input.correctionId), rec]),
      scopeModes: nextScopeModes,
    }),
    input.recordedAtMs,
  );
  return Object.freeze({ state: pruned, accepted: true, reason: "correction_recorded" });
}

export function setScopeActivationState(
  state: LocalPreferenceStoreState,
  scope: PreferenceScopeKey,
  next: ScopeActivationState,
): LocalPreferenceStoreState {
  const scopeKey = formatConsentScopeKey(scope);
  return Object.freeze({
    ...state,
    scopeModes: Object.freeze({ ...state.scopeModes, [scopeKey]: Object.freeze({ ...next }) }),
  });
}

export function revokeLocalCorrection(
  state: LocalPreferenceStoreState,
  scope: PreferenceScopeKey,
  correctionId: string,
): Readonly<{ state: LocalPreferenceStoreState; removed: boolean }> {
  const scopeKey = formatConsentScopeKey(scope);
  const before = state.corrections.length;
  const filtered = state.corrections.filter(c => !(c.scopeKey === scopeKey && c.correctionId === correctionId));
  return Object.freeze({
    state: Object.freeze({ ...state, corrections: Object.freeze(filtered) }),
    removed: filtered.length < before,
  });
}

export function clearLocalPreferenceData(
  state: LocalPreferenceStoreState,
  filter?: Readonly<{ accountScopeId?: string; scope?: PreferenceScopeKey }>,
): Readonly<{
  state: LocalPreferenceStoreState;
  removedSamples: number;
  removedCorrections: number;
  removedScopeModes: number;
}> {
  if (!filter || (!filter.accountScopeId && !filter.scope)) {
    return Object.freeze({
      state: createEmptyLocalPreferenceState(),
      removedSamples: state.samples.length,
      removedCorrections: state.corrections.length,
      removedScopeModes: Object.keys(state.scopeModes).length,
    });
  }
  const match = (key: string): boolean => {
    if (filter.scope) return key === formatConsentScopeKey(filter.scope);
    if (filter.accountScopeId) return key.startsWith(`${filter.accountScopeId.trim()}::`);
    return false;
  };
  const nextSamples = state.samples.filter(s => !match(s.scopeKey));
  const nextCorrections = state.corrections.filter(c => !match(c.scopeKey));
  const nextModes: Record<string, ScopeActivationState> = {};
  let removedModes = 0;
  for (const [k, v] of Object.entries(state.scopeModes)) {
    if (match(k)) removedModes += 1;
    else nextModes[k] = v;
  }
  return Object.freeze({
    state: Object.freeze({
      ...state,
      samples: Object.freeze(nextSamples),
      corrections: Object.freeze(nextCorrections),
      scopeModes: Object.freeze(nextModes),
    }),
    removedSamples: state.samples.length - nextSamples.length,
    removedCorrections: state.corrections.length - nextCorrections.length,
    removedScopeModes: removedModes,
  });
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function computeDecayFactor(ageMs: number, halfLifeMs: number): number {
  if (ageMs <= 0) return 1;
  return Math.pow(0.5, ageMs / halfLifeMs);
}

/**
 * Pure scoring evaluator for Node 05. Never alters eligibility or hard constraints;
 * strictly scoped by accountScopeId::deviceScopeId::projectScopeId; bounded within [-maxAbsDelta, +maxAbsDelta].
 */
export function evaluateLocalPreferenceAdjustments(
  state: LocalPreferenceStoreState,
  consentState: ConsentState,
  input: Readonly<{
    scope: PreferenceScopeKey;
    taskFeatures: FrozenTaskFeatureSummary;
    eligibleCandidates: readonly EligibleCandidateView[];
    nowMs: number;
  }>,
  options: Readonly<{ maxAbsDelta?: number; decayHalfLifeMs?: number }> = {},
): LocalPreferenceAdjustmentResult {
  const maxAbsDelta = options.maxAbsDelta ?? DEFAULT_MAX_ABS_SCORE_DELTA;
  const halfLifeMs = options.decayHalfLifeMs ?? DEFAULT_DECAY_HALF_LIFE_MS;

  const disabledResult = (): LocalPreferenceAdjustmentResult =>
    Object.freeze({
      applied: false,
      mode: "disabled",
      policyVersion: "generic",
      maxAbsDelta,
      adjustments: Object.freeze([]),
      shadowPreferredSlotId: null,
    });

  // Hard constraint: explicit target pinning ALWAYS bypasses preference learning.
  if (input.taskFeatures.hasExplicitTarget || input.eligibleCandidates.length === 0) {
    return disabledResult();
  }

  const gate = evaluateConsentGate(consentState, {
    channel: "local_learning",
    scope: input.scope,
    eventAtMs: input.nowMs,
  });
  if (!gate.allowed) return disabledResult();

  const scopeKey = formatConsentScopeKey(input.scope);
  const scopeActivation = state.scopeModes[scopeKey];
  if (!scopeActivation || scopeActivation.mode === "disabled" || scopeActivation.lockedSafeAfterRollback) {
    return disabledResult();
  }

  // Filter corrections strictly to this exact account/device/project scope and within retention window.
  const scopeCorrections = state.corrections
    .filter(c => c.scopeKey === scopeKey && c.recordedAtMs <= input.nowMs && input.nowMs - c.recordedAtMs <= DEFAULT_CORRECTION_RETENTION_MS)
    .sort((a, b) => a.recordedAtMs - b.recordedAtMs);

  if (scopeCorrections.length === 0) {
    return Object.freeze({
      applied: false,
      mode: scopeActivation.mode,
      policyVersion: scopeActivation.policyVersion,
      maxAbsDelta,
      adjustments: Object.freeze([]),
      shadowPreferredSlotId: null,
    });
  }

  const taskTokenSet = new Set(input.taskFeatures.featureTokens.filter(t => !GENERIC_BROAD_TOKENS.has(t)));
  const taskFileSet = new Set(input.taskFeatures.fileScopeHints);
  const adjustments: CandidateScoreDelta[] = [];

  for (const cand of input.eligibleCandidates) {
    const candTokens = new Set(cand.matchedFeatureTokens.filter(t => !GENERIC_BROAD_TOKENS.has(t)));
    const candFiles = new Set(cand.matchedFileHints);
    let rawDelta = 0;
    const contributors: string[] = [];

    for (let idx = 0; idx < scopeCorrections.length; idx++) {
      const corr = scopeCorrections[idx]!;
      // Task relevance & conflict conservatism check:
      // 1. Require specific (non-generic) overlap with the correction context.
      // 2. When the incoming task ALSO carries distinct features of the rejected session:
      //    - If rejected evidence ties or beats positive evidence, or positive evidence does not
      //      clearly dominate by >= 2 hits, abstain conservatively (delta = 0) instead of over-swinging.
      //    - Even when positive dominates strongly despite a conflicting clue, dampen weight by 0.5.
      // 3. When only a single weak lexical token matches a multi-token history (>= 3 task features)
      //    without any canonical concept (c:*) or file-scope hint (f:*) anchor, abstain conservatively
      //    so one shared technical word (e.g. "partition", "schema", "index") cannot hijack another domain.
      const taskFeatureSet = new Set(corr.taskFeatures);
      const positiveContextTokens = new Set([...corr.taskFeatures, ...corr.preferredFeatures]);
      const matchedPosTokens = [...positiveContextTokens].filter(t => taskTokenSet.has(t));
      const taskPosFileHits = corr.preferredFileHints.filter(pf => taskFileSet.has(pf)).length;
      const taskPosScore = matchedPosTokens.length + taskPosFileHits * 1.5;
      if (taskPosScore <= 0) continue;

      const taskRejTokenHits = corr.rejectedFeatures.filter(
        rf => !taskFeatureSet.has(rf) && taskTokenSet.has(rf),
      ).length;
      const taskRejFileHits = corr.rejectedFileHints.filter(rf => taskFileSet.has(rf)).length;
      const taskRejScore = taskRejTokenHits + taskRejFileHits * 1.5;

      if (taskRejScore > 0 && (taskRejScore >= taskPosScore || taskPosScore - taskRejScore < 2)) {
        continue;
      }

      const hasStrongAnchor =
        taskPosFileHits > 0 || matchedPosTokens.some(t => t.startsWith("c:") || t.startsWith("w:"));
      if (taskPosScore <= 1 && !hasStrongAnchor && taskFeatureSet.size >= 3) {
        continue;
      }

      const conflictDamping = taskRejScore > 0 ? 0.5 : 1;
      const decay = computeDecayFactor(input.nowMs - corr.recordedAtMs, halfLifeMs);
      // Newer corrections on overlapping features naturally carry higher recency weight (supports preference flip X05).
      const recencyBoost = 1 + idx * 0.15;
      const weight = 6 * decay * recencyBoost * conflictDamping;

      const prefTokenHits = corr.preferredFeatures.filter(f => candTokens.has(f)).length;
      const prefFileHits = corr.preferredFileHints.filter(f => candFiles.has(f)).length;
      const rejTokenHits = corr.rejectedFeatures.filter(f => candTokens.has(f)).length;
      const rejFileHits = corr.rejectedFileHints.filter(f => candFiles.has(f)).length;

      const posHits = prefTokenHits + prefFileHits * 1.5;
      const negHits = rejTokenHits + rejFileHits * 1.5;

      if (posHits > 0 || negHits > 0) {
        const contribution = (posHits - negHits) * weight;
        if (Math.abs(contribution) > 0.01) {
          rawDelta += contribution;
          contributors.push(corr.correctionId);
        }
      }
    }

    const bounded = Math.round(clamp(rawDelta, -maxAbsDelta, maxAbsDelta) * 100) / 100;
    adjustments.push(
      Object.freeze({
        candidateSlotId: cand.candidateSlotId,
        scoreDelta: bounded,
        contributingCorrectionIds: Object.freeze([...new Set(contributors)]),
        explanationCode: bounded !== 0 ? "project_feature_preference" : "none",
      }),
    );
  }

  // Determine shadow-preferred candidate slot without changing actual ranking when mode === "shadow_only".
  const deltaBySlot = new Map(adjustments.map(a => [a.candidateSlotId, a.scoreDelta]));
  const rankedWithPref = [...input.eligibleCandidates].sort((a, b) => {
    const scoreA = a.baseScore + (deltaBySlot.get(a.candidateSlotId) ?? 0);
    const scoreB = b.baseScore + (deltaBySlot.get(b.candidateSlotId) ?? 0);
    return scoreB - scoreA;
  });
  const shadowPreferredSlotId = rankedWithPref[0]?.candidateSlotId ?? null;
  const anyNonZero = adjustments.some(a => a.scoreDelta !== 0);

  return Object.freeze({
    applied: scopeActivation.mode === "active_local" && anyNonZero,
    mode: scopeActivation.mode,
    policyVersion: scopeActivation.policyVersion,
    maxAbsDelta,
    adjustments: Object.freeze(adjustments),
    shadowPreferredSlotId,
  });
}

export function createLocalPreferenceReadPort(
  getPreferenceState: () => LocalPreferenceStoreState,
  getConsentState: () => ConsentState,
  options: Readonly<{ maxAbsDelta?: number; decayHalfLifeMs?: number }> = {},
): LocalPreferenceReadPort {
  return {
    evaluateAdjustments(input) {
      try {
        return evaluateLocalPreferenceAdjustments(getPreferenceState(), getConsentState(), input, options);
      } catch {
        // Fail-safe fallback to generic policy on any internal error.
        return Object.freeze({
          applied: false,
          mode: "disabled",
          policyVersion: "generic",
          maxAbsDelta: options.maxAbsDelta ?? DEFAULT_MAX_ABS_SCORE_DELTA,
          adjustments: Object.freeze([]),
          shadowPreferredSlotId: null,
        });
      }
    },
  };
}
