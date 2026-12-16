// Local isolated disk store for auto-evolution consent, desensitized attribution logs,
// project-scoped preferences, pending stats batch queue, and controlled Track B recipes.
// Zero cloud endpoints; strict atomic writes with 0600 file permissions and retention pruning on load.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attributeEarliestFault,
  type DecisionAuditBundle,
  type NodeAttributionReport,
} from "./portable/attribution.js";
import {
  applyConsentSelection,
  applyOrgEvolutionPolicy,
  createEmptyConsentState,
  evaluateConsentGate,
  formatConsentScopeKey,
  getAccountConsent,
  initializeOrUpgradeAccountConsent,
  requireNoticeReconsent,
  setAccountAllowedProjects,
  type ConsentScopeKey,
  type ConsentSelectionInput,
  type ConsentSelectionResult,
  type ConsentState,
  type LegacyConsentFlags,
  type OrgEvolutionPolicy,
} from "./portable/consent.js";
import {
  clearLocalPreferenceData,
  createEmptyLocalPreferenceState,
  createLocalPreferenceReadPort,
  pruneLocalPreferenceState,
  recordLocalSample,
  recordVerifiedCorrection,
  revokeLocalCorrection,
  type LocalPreferenceReadPort,
  type LocalPreferenceStoreState,
  type PreferenceScopeKey,
  type RecordCorrectionInput,
} from "./portable/local-preference.js";
import {
  createControlledRecipeState,
  evaluateLocalAutoApplyGate,
  manualRollbackLocalScope,
  type ControlledRecipeState,
  type LocalAutoApplyThresholds,
  type LocalGateEvaluationResult,
  type ShadowPairedSummary,
  type ShadowRedLineEvent,
} from "./portable/shadow-eval.js";
import {
  buildDeletionTransparencyReport,
  createEmptyStatsQueue,
  enqueueStatsBatch,
  listSendableStatsBatches,
  pruneExpiredStatsBatches,
  voidDisallowedProjectStatsBatches,
  voidPendingStatsBatches,
  type DeletionTransparencyReport,
  type LocalStatsQueueState,
  type PendingStatsBatch,
  type PolicyVersionPair,
  type RemoteWithdrawalStatus,
} from "./portable/stats-envelope.js";

export const EVOLUTION_STORE_VERSION = "evolution-store-v1" as const;
const MAX_ATTRIBUTION_RECORDS = 500;

export type LocalEvolutionDiskState = Readonly<{
  version: typeof EVOLUTION_STORE_VERSION;
  consent: ConsentState;
  preferences: LocalPreferenceStoreState;
  statsQueue: LocalStatsQueueState;
  recipes: ControlledRecipeState;
  attributions: readonly NodeAttributionReport[];
}>;

export function defaultEvolutionStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.NEXTING_HARNESS_EVOLUTION_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".nexting-harness", "evolution");
}

function createEmptyDiskState(): LocalEvolutionDiskState {
  return Object.freeze({
    version: EVOLUTION_STORE_VERSION,
    consent: createEmptyConsentState(),
    preferences: createEmptyLocalPreferenceState(),
    statsQueue: createEmptyStatsQueue(),
    recipes: createControlledRecipeState(),
    attributions: Object.freeze([]),
  });
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export class LocalEvolutionStore {
  readonly stateFile: string;
  private readonly now: () => number;
  private state: LocalEvolutionDiskState;

  constructor(options: Readonly<{ dir?: string; stateFile?: string; now?: () => number; env?: NodeJS.ProcessEnv }> = {}) {
    const dir = options.dir ? path.resolve(options.dir) : defaultEvolutionStoreDir(options.env);
    this.stateFile = options.stateFile ? path.resolve(options.stateFile) : path.join(dir, "state.json");
    this.now = options.now ?? Date.now;
    this.state = this.loadAndPrune();
  }

  private loadAndPrune(): LocalEvolutionDiskState {
    if (!fs.existsSync(this.stateFile)) return createEmptyDiskState();
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Partial<LocalEvolutionDiskState>;
      const base: LocalEvolutionDiskState = {
        version: EVOLUTION_STORE_VERSION,
        consent: raw.consent ?? createEmptyConsentState(),
        preferences: raw.preferences ?? createEmptyLocalPreferenceState(),
        statsQueue: raw.statsQueue ?? createEmptyStatsQueue(),
        recipes: raw.recipes ?? createControlledRecipeState(),
        attributions: Array.isArray(raw.attributions) ? raw.attributions : [],
      };
      const nowMs = this.now();
      const prunedPrefs = pruneLocalPreferenceState(base.preferences, nowMs);
      let prunedQueue = pruneExpiredStatsBatches(base.statsQueue, nowMs);
      for (const acct of Object.values(base.consent.accounts)) {
        if (acct.tier !== "share_stats") {
          prunedQueue = voidPendingStatsBatches(prunedQueue, acct.accountScopeId);
        } else if (acct.allowedProjectScopes.length > 0) {
          prunedQueue = voidDisallowedProjectStatsBatches(prunedQueue, acct.accountScopeId, acct.allowedProjectScopes);
        }
      }
      const changed =
        prunedPrefs.samples.length !== base.preferences.samples.length ||
        prunedPrefs.corrections.length !== base.preferences.corrections.length ||
        JSON.stringify(prunedQueue) !== JSON.stringify(base.statsQueue);
      const next: LocalEvolutionDiskState = Object.freeze({
        ...base,
        preferences: prunedPrefs,
        statsQueue: prunedQueue,
      });
      if (changed) atomicWriteJson(this.stateFile, next);
      return next;
    } catch {
      return createEmptyDiskState();
    }
  }

  private persist(next: LocalEvolutionDiskState): void {
    this.state = next;
    atomicWriteJson(this.stateFile, next);
  }

  snapshot(): LocalEvolutionDiskState {
    return this.state;
  }

  initializeAccount(accountScopeId: string, legacyFlags?: LegacyConsentFlags): ConsentState {
    const nextConsent = initializeOrUpgradeAccountConsent(this.state.consent, accountScopeId, this.now(), legacyFlags);
    if (nextConsent !== this.state.consent) {
      this.persist(Object.freeze({ ...this.state, consent: nextConsent }));
    }
    return this.state.consent;
  }

  selectConsent(input: Omit<ConsentSelectionInput, "nowMs"> & { nowMs?: number }): ConsentSelectionResult {
    const nowMs = input.nowMs ?? this.now();
    const res = applyConsentSelection(this.state.consent, { ...input, nowMs });
    if (res.accepted) {
      let nextQueue = this.state.statsQueue;
      if (res.voidPendingStatsBatches) {
        nextQueue = voidPendingStatsBatches(nextQueue, input.accountScopeId);
      } else {
        const acct = getAccountConsent(res.state, input.accountScopeId);
        if (acct && acct.allowedProjectScopes.length > 0) {
          nextQueue = voidDisallowedProjectStatsBatches(nextQueue, input.accountScopeId, acct.allowedProjectScopes);
        }
      }
      this.persist(Object.freeze({ ...this.state, consent: res.state, statsQueue: nextQueue }));
    }
    return res;
  }

  setAllowedProjects(accountScopeId: string, projects: readonly ConsentScopeKey[], nowMs = this.now()): ConsentState {
    const nextConsent = setAccountAllowedProjects(this.state.consent, accountScopeId, projects, nowMs);
    const acct = getAccountConsent(nextConsent, accountScopeId);
    const nextQueue =
      acct && acct.allowedProjectScopes.length > 0
        ? voidDisallowedProjectStatsBatches(this.state.statsQueue, accountScopeId, acct.allowedProjectScopes)
        : this.state.statsQueue;
    this.persist(Object.freeze({ ...this.state, consent: nextConsent, statsQueue: nextQueue }));
    return nextConsent;
  }

  requireReconsent(accountScopeId: string, newNoticeVersion: string, nowMs = this.now()): ConsentState {
    const nextConsent = requireNoticeReconsent(this.state.consent, accountScopeId, newNoticeVersion, nowMs);
    this.persist(Object.freeze({ ...this.state, consent: nextConsent }));
    return nextConsent;
  }

  applyOrgPolicy(accountScopeId: string, policy: OrgEvolutionPolicy | null, nowMs = this.now()): ConsentState {
    const res = applyOrgEvolutionPolicy(this.state.consent, accountScopeId, policy, nowMs);
    const nextQueue = res.voidPendingStatsBatches
      ? voidPendingStatsBatches(this.state.statsQueue, accountScopeId)
      : this.state.statsQueue;
    this.persist(Object.freeze({ ...this.state, consent: res.state, statsQueue: nextQueue }));
    return res.state;
  }

  recordSample(input: Readonly<{
    sampleId: string;
    scope: PreferenceScopeKey;
    dispatchId: string;
    snapshotDigest: string;
    featureTokens: readonly string[];
    selectedSlotId: string | null;
    labeled: boolean;
    recordedAtMs?: number;
  }>): Readonly<{ recorded: boolean; reason: string }> {
    const res = recordLocalSample(this.state.preferences, this.state.consent, {
      ...input,
      recordedAtMs: input.recordedAtMs ?? this.now(),
    });
    if (res.recorded) {
      this.persist(Object.freeze({ ...this.state, preferences: res.state }));
    }
    return Object.freeze({ recorded: res.recorded, reason: res.reason });
  }

  recordAttributionAndCorrection(input: Readonly<{
    scope: PreferenceScopeKey;
    bundle: DecisionAuditBundle;
    correctionId?: string;
    preferredSessionFeatures?: readonly string[];
    rejectedSessionFeatures?: readonly string[];
    preferredFileHints?: readonly string[];
    rejectedFileHints?: readonly string[];
    taskFeatures?: readonly string[];
  }>): Readonly<{ report: NodeAttributionReport; correctionAccepted: boolean; correctionReason: string }> {
    const gate = evaluateConsentGate(this.state.consent, {
      channel: "local_learning",
      scope: input.scope,
      eventAtMs: input.bundle.capturedAtMs,
    });
    const report = attributeEarliestFault(input.bundle, gate);
    let nextPrefs = this.state.preferences;
    let correctionAccepted = false;
    let correctionReason = report.learningAdmission.blockedReasons[0] ?? "not_submitted";

    if (
      report.learningAdmission.eligibleForTrackA &&
      input.correctionId &&
      input.preferredSessionFeatures &&
      input.rejectedSessionFeatures &&
      input.taskFeatures
    ) {
      const corrInput: RecordCorrectionInput = {
        correctionId: input.correctionId,
        scope: input.scope,
        attribution: report,
        preferredSessionFeatures: input.preferredSessionFeatures,
        rejectedSessionFeatures: input.rejectedSessionFeatures,
        ...(input.preferredFileHints ? { preferredFileHints: input.preferredFileHints } : {}),
        ...(input.rejectedFileHints ? { rejectedFileHints: input.rejectedFileHints } : {}),
        taskFeatures: input.taskFeatures,
        recordedAtMs: input.bundle.capturedAtMs,
      };
      const corrRes = recordVerifiedCorrection(nextPrefs, this.state.consent, corrInput);
      nextPrefs = corrRes.state;
      correctionAccepted = corrRes.accepted;
      correctionReason = corrRes.reason;
    }

    // Only persist attribution records when local learning consent is allowed for this scope.
    // Tag with accountScopeId + scopeKey and cap retention per account so one account never evicts or clears another.
    const cleanAccountId = input.scope.accountScopeId.trim();
    const taggedReport: NodeAttributionReport = Object.freeze({
      ...report,
      accountScopeId: cleanAccountId,
      scopeKey: formatConsentScopeKey(input.scope),
    });
    let nextAttrs = this.state.attributions;
    if (gate.allowed) {
      const otherAccounts = this.state.attributions.filter(a => a.accountScopeId !== cleanAccountId);
      const sameAccount = [...this.state.attributions.filter(a => a.accountScopeId === cleanAccountId), taggedReport].slice(
        -MAX_ATTRIBUTION_RECORDS,
      );
      nextAttrs = Object.freeze([...otherAccounts, ...sameAccount]);
    }

    if (gate.allowed || correctionAccepted) {
      this.persist(Object.freeze({ ...this.state, preferences: nextPrefs, attributions: nextAttrs }));
    }
    return Object.freeze({ report: taggedReport, correctionAccepted, correctionReason });
  }

  revokeCorrection(scope: PreferenceScopeKey, correctionId: string): boolean {
    const res = revokeLocalCorrection(this.state.preferences, scope, correctionId);
    if (res.removed) {
      this.persist(Object.freeze({ ...this.state, preferences: res.state }));
    }
    return res.removed;
  }

  evaluateAutoApplyGate(input: Readonly<{
    scope: ConsentScopeKey;
    candidatePolicyVersion: string;
    summary: ShadowPairedSummary;
    redLines?: readonly ShadowRedLineEvent[];
    thresholds?: Partial<LocalAutoApplyThresholds>;
    nowMs?: number;
  }>): LocalGateEvaluationResult {
    const nowMs = input.nowMs ?? this.now();
    const gate = evaluateConsentGate(this.state.consent, {
      channel: "local_learning",
      scope: input.scope,
      eventAtMs: nowMs,
    });
    const res = evaluateLocalAutoApplyGate({
      state: this.state.preferences,
      scope: input.scope,
      localLearningAllowed: gate.allowed,
      candidatePolicyVersion: input.candidatePolicyVersion,
      summary: input.summary,
      ...(input.redLines ? { redLines: input.redLines } : {}),
      ...(input.thresholds ? { thresholds: input.thresholds } : {}),
      nowMs,
    });
    this.persist(Object.freeze({ ...this.state, preferences: res.state }));
    return res;
  }

  rollbackScope(scope: ConsentScopeKey, reason: string, nowMs = this.now()) {
    const res = manualRollbackLocalScope(this.state.preferences, scope, reason, nowMs);
    this.persist(Object.freeze({ ...this.state, preferences: res.state }));
    return res.activation;
  }

  enqueueStatsBatch(input: Readonly<{
    batchId: string;
    scope: ConsentScopeKey;
    envelope: unknown;
    eventAtMs?: number;
    ttlMs?: number;
    approvedVersionPairs?: readonly PolicyVersionPair[];
    extraCanaries?: readonly string[];
  }>) {
    const nowMs = input.eventAtMs ?? this.now();
    const gate = evaluateConsentGate(this.state.consent, {
      channel: "stats_sharing",
      scope: input.scope,
      eventAtMs: nowMs,
    });
    const scopeKey = formatConsentScopeKey(input.scope);
    const res = enqueueStatsBatch(this.state.statsQueue, {
      batchId: input.batchId,
      accountScopeId: input.scope.accountScopeId,
      scopeKey,
      deviceScopeId: input.scope.deviceScopeId,
      projectScopeId: input.scope.projectScopeId,
      envelope: input.envelope,
      consentGate: gate,
      nowMs,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.approvedVersionPairs ? { approvedVersionPairs: input.approvedVersionPairs } : {}),
      ...(input.extraCanaries ? { extraCanaries: input.extraCanaries } : {}),
    });
    if (res.accepted) {
      this.persist(Object.freeze({ ...this.state, statsQueue: res.queue }));
    }
    return res;
  }

  listSendableBatches(scope: ConsentScopeKey, nowMs = this.now()): readonly PendingStatsBatch[] {
    const acct = getAccountConsent(this.state.consent, scope.accountScopeId);
    let pruned = pruneExpiredStatsBatches(this.state.statsQueue, nowMs);
    if (acct && acct.allowedProjectScopes.length > 0) {
      pruned = voidDisallowedProjectStatsBatches(pruned, scope.accountScopeId, acct.allowedProjectScopes);
    }
    if (JSON.stringify(pruned) !== JSON.stringify(this.state.statsQueue)) {
      this.persist(Object.freeze({ ...this.state, statsQueue: pruned }));
    }
    const gate = evaluateConsentGate(this.state.consent, {
      channel: "stats_sharing",
      scope,
      eventAtMs: nowMs,
    });
    return listSendableStatsBatches(this.state.statsQueue, scope.accountScopeId, gate, nowMs, {
      scopeKey: formatConsentScopeKey(scope),
      ...(acct ? { allowedProjectScopes: acct.allowedProjectScopes } : {}),
    });
  }

  /**
   * Clears local learning data, voids pending stats batches, disables active preferences,
   * and returns an honest 5-category transparency report (EV10).
   */
  clearLearningData(input: Readonly<{
    accountScopeId: string;
    requestId: string;
    remoteWithdrawalStatus?: RemoteWithdrawalStatus;
    remoteDetail?: string;
    nowMs?: number;
  }>): DeletionTransparencyReport {
    const nowMs = input.nowMs ?? this.now();
    const cleanId = input.accountScopeId.trim();
    const pendingBefore = this.state.statsQueue.batches.filter(
      b => b.accountScopeId === cleanId && b.status === "pending",
    ).length;

    const clearedPrefs = clearLocalPreferenceData(this.state.preferences, { accountScopeId: cleanId });
    const voidedQueue = voidPendingStatsBatches(this.state.statsQueue, cleanId);
    const consentDisable = applyConsentSelection(this.state.consent, {
      accountScopeId: cleanId,
      action: "disable_all",
      nowMs,
    });
    const remainingPending = voidedQueue.batches.filter(
      b => b.accountScopeId === cleanId && b.status === "pending",
    ).length;

    // Preserve attribution records belonging to other accounts; remove only target account (and legacy untagged records).
    const retainedAttributions = Object.freeze(
      this.state.attributions.filter(a => Boolean(a.accountScopeId) && a.accountScopeId !== cleanId),
    );

    this.persist(
      Object.freeze({
        ...this.state,
        consent: consentDisable.state,
        preferences: clearedPrefs.state,
        statsQueue: voidedQueue,
        attributions: retainedAttributions,
      }),
    );

    return buildDeletionTransparencyReport({
      requestId: input.requestId,
      removedSamples: clearedPrefs.removedSamples,
      removedCorrections: clearedPrefs.removedCorrections,
      removedPreferences: clearedPrefs.removedScopeModes,
      voidedPendingBatches: pendingBefore - remainingPending,
      remainingPendingBatches: remainingPending,
      remoteWithdrawalStatus: input.remoteWithdrawalStatus ?? "not_applicable",
      ...(input.remoteDetail ? { remoteDetail: input.remoteDetail } : {}),
    });
  }

  createPreferenceReadPort(options: Readonly<{ maxAbsDelta?: number; decayHalfLifeMs?: number }> = {}): LocalPreferenceReadPort {
    return createLocalPreferenceReadPort(
      () => this.state.preferences,
      () => this.state.consent,
      options,
    );
  }
}
