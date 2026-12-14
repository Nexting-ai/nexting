// Pure zero-I/O consent and governance state machine for local self-learning and optional aggregate stats sharing.
// Defaults strictly to "off" for both fresh installs and upgrades; never inherits diagnostics, ToS, or model routing consent.

export const CONSENT_SCHEMA_VERSION = "consent-v1" as const;

export type EvolutionConsentTier = "off" | "local_only" | "share_stats";

export type EvolutionChannel = "local_learning" | "stats_sharing" | "case_contribution";

export type ConsentScopeKey = Readonly<{
  accountScopeId: string;
  deviceScopeId: string;
  projectScopeId: string;
}>;

export type ConsentNotice = Readonly<{
  version: string;
  summary: string;
  readScope: string;
  purpose: string;
  recipient: string;
  frequency: string;
  retentionPolicy: string;
  optOutHowTo: string;
  normalDispatchDisclosure: string;
  samplePayload: Readonly<Record<string, unknown>>;
}>;

export type OrgEvolutionPolicy = Readonly<{
  policyId: string;
  disableSharing: boolean;
  disableCaseContribution: boolean;
  disableLocalLearning: boolean;
  reason: string;
  updatedAtMs: number;
}>;

export type ConsentTransitionRecord = Readonly<{
  atMs: number;
  fromTier: EvolutionConsentTier;
  toTier: EvolutionConsentTier;
  action:
    | "init_default_off"
    | "migrate_legacy_off"
    | "user_select"
    | "user_dismiss"
    | "user_decline"
    | "user_disable_sharing"
    | "user_disable_all"
    | "notice_upgrade_pause"
    | "org_policy_applied"
    | "org_policy_lifted"
    | "project_scope_updated";
  noticeVersion: string | null;
  note: string | null;
}>;

export type AccountConsentRecord = Readonly<{
  accountScopeId: string;
  tier: EvolutionConsentTier;
  noticeVersion: string | null;
  pendingNoticeVersion: string | null;
  pendingReconsent: boolean;
  localEffectiveAtMs: number | null;
  sharingEffectiveAtMs: number | null;
  sharingRevokedAtMs: number | null;
  disabledAtMs: number | null;
  allowedProjectScopes: readonly string[];
  orgPolicy: OrgEvolutionPolicy | null;
  history: readonly ConsentTransitionRecord[];
}>;

export type ConsentState = Readonly<{
  schemaVersion: typeof CONSENT_SCHEMA_VERSION;
  accounts: Readonly<Record<string, AccountConsentRecord>>;
}>;

export type LegacyConsentFlags = Readonly<{
  acceptedTermsOfService?: boolean;
  acceptedDiagnosticsUpload?: boolean;
  acceptedModelProviderRouting?: boolean;
}>;

export type ConsentGateDecision = Readonly<{
  allowed: boolean;
  effectiveTier: EvolutionConsentTier;
  reasonCode:
    | "allowed"
    | "consent_off"
    | "sharing_not_enabled"
    | "pending_reconsent"
    | "org_policy_blocked"
    | "project_not_allowed"
    | "event_predates_consent"
    | "invalid_scope";
  detail: string;
}>;

export const DEFAULT_CONSENT_NOTICE_V1: ConsentNotice = Object.freeze({
  version: "notice-v1",
  summary:
    "Let this machine learn from your explicit corrections. If you also enable aggregate stats sharing, only version-level win/loss counts are shared—never your chats, prompts, paths, or code. You can turn sharing or learning off anytime.",
  readScope: "Desensitized pre-decision candidate features, explicit corrections marked 'remember', delivery receipts, and verification results within opted-in local projects.",
  purpose: "Improve local session selection and evaluate version-level scheduler accuracy.",
  recipient: "Local machine only for local learning; optional aggregate stats go to a configured aggregate receiver when explicitly enabled.",
  frequency: "Weekly aggregate batch when sharing is enabled; never uploads per-task events.",
  retentionPolicy: "Local samples kept up to 30 days (max 500); corrections kept up to 90 days (max 500); unsent stat batches expire after 7 days; published aggregates kept 90 days.",
  optOutHowTo: "Settings -> Privacy & Learning -> Auto Evolution (or CLI `nexting-harness consent`).",
  normalDispatchDisclosure: "Normal task execution still sends your task prompt to whichever model or agent provider you chose to run.",
  samplePayload: Object.freeze({
    schemaVersion: "stats-v1",
    periodBucket: "2026-W51",
    policyVersionPair: { baseline: "generic-v1", candidate: "local-pref-v1" },
    evalRuleVersion: "ev-rule-v1",
    counts: {
      eligibleTasks: 24,
      labeledTasks: 20,
      bothRight: 14,
      candidateOnlyRight: 4,
      baselineOnlyRight: 1,
      bothWrong: 1,
      unlabeled: 3,
      insufficientEvidence: 1,
      duplicateSends: 0,
      wrongDispatches: 0,
    },
  }),
});

export function formatConsentScopeKey(scope: ConsentScopeKey): string {
  const a = scope.accountScopeId.trim();
  const d = scope.deviceScopeId.trim();
  const p = scope.projectScopeId.trim();
  if (!a || !d || !p) throw new RangeError("ConsentScopeKey requires non-empty accountScopeId, deviceScopeId, and projectScopeId");
  return `${a}::${d}::${p}`;
}

export function createEmptyConsentState(): ConsentState {
  return Object.freeze({ schemaVersion: CONSENT_SCHEMA_VERSION, accounts: Object.freeze({}) });
}

export function createDefaultAccountConsent(
  accountScopeId: string,
  nowMs: number,
  action: "init_default_off" | "migrate_legacy_off" = "init_default_off",
  note: string | null = null,
): AccountConsentRecord {
  const cleanId = accountScopeId.trim();
  if (!cleanId) throw new RangeError("accountScopeId must be non-empty");
  return Object.freeze({
    accountScopeId: cleanId,
    tier: "off",
    noticeVersion: null,
    pendingNoticeVersion: null,
    pendingReconsent: false,
    localEffectiveAtMs: null,
    sharingEffectiveAtMs: null,
    sharingRevokedAtMs: null,
    disabledAtMs: nowMs,
    allowedProjectScopes: Object.freeze([]),
    orgPolicy: null,
    history: Object.freeze([
      Object.freeze({
        atMs: nowMs,
        fromTier: "off",
        toTier: "off",
        action,
        noticeVersion: null,
        note,
      }),
    ]),
  });
}

/**
 * Fresh installs and legacy upgrades ALWAYS start at tier "off", regardless of prior ToS,
 * crash/diagnostics upload, or model-provider consent flags.
 */
export function initializeOrUpgradeAccountConsent(
  state: ConsentState,
  accountScopeId: string,
  nowMs: number,
  legacyFlags?: LegacyConsentFlags,
): ConsentState {
  const cleanId = accountScopeId.trim();
  if (!cleanId) throw new RangeError("accountScopeId must be non-empty");
  if (state.accounts[cleanId]) return state;
  const hasLegacy = Boolean(
    legacyFlags?.acceptedDiagnosticsUpload ||
    legacyFlags?.acceptedTermsOfService ||
    legacyFlags?.acceptedModelProviderRouting,
  );
  const record = createDefaultAccountConsent(
    cleanId,
    nowMs,
    hasLegacy ? "migrate_legacy_off" : "init_default_off",
    hasLegacy ? "Legacy diagnostics/ToS/model consent is never carried over to auto-evolution." : null,
  );
  return Object.freeze({
    ...state,
    accounts: Object.freeze({ ...state.accounts, [cleanId]: record }),
  });
}

export function getAccountConsent(state: ConsentState, accountScopeId: string): AccountConsentRecord | null {
  const cleanId = accountScopeId.trim();
  if (!cleanId) return null;
  return state.accounts[cleanId] ?? null;
}

export function buildConsentPreview(notice: ConsentNotice = DEFAULT_CONSENT_NOTICE_V1): Readonly<{
  options: readonly Readonly<{ tier: EvolutionConsentTier; label: string; preselected: false }>[];
  notice: ConsentNotice;
}> {
  // Options are presented side-by-side; sharing is never preselected.
  return Object.freeze({
    options: Object.freeze([
      Object.freeze({ tier: "local_only", label: "Local learning only", preselected: false }),
      Object.freeze({ tier: "share_stats", label: "Enable local learning & share aggregate stats", preselected: false }),
      Object.freeze({ tier: "off", label: "Keep off for now", preselected: false }),
    ]),
    notice,
  });
}

export type ConsentSelectionInput = Readonly<{
  accountScopeId: string;
  action: "select_tier" | "dismiss" | "decline" | "disable_sharing" | "disable_all";
  tier?: EvolutionConsentTier;
  noticeVersion?: string;
  projectScopes?: readonly ConsentScopeKey[];
  nowMs: number;
}>;

export type ConsentSelectionResult = Readonly<{
  state: ConsentState;
  accepted: boolean;
  voidPendingStatsBatches: boolean;
  reason: string;
}>;

export function applyConsentSelection(state: ConsentState, input: ConsentSelectionInput): ConsentSelectionResult {
  const cleanId = input.accountScopeId.trim();
  if (!cleanId) {
    return Object.freeze({ state, accepted: false, voidPendingStatsBatches: false, reason: "invalid_account_scope" });
  }
  const baseState = state.accounts[cleanId]
    ? state
    : initializeOrUpgradeAccountConsent(state, cleanId, input.nowMs);
  const cur = baseState.accounts[cleanId]!;
  const scopeKeys = input.projectScopes
    ? Object.freeze([...new Set(input.projectScopes.filter(s => s.accountScopeId.trim() === cleanId).map(formatConsentScopeKey))])
    : cur.allowedProjectScopes;

  // Closing the modal or explicitly declining never grants consent.
  if (input.action === "dismiss" || input.action === "decline") {
    const entry: ConsentTransitionRecord = Object.freeze({
      atMs: input.nowMs,
      fromTier: cur.tier,
      toTier: cur.tier,
      action: input.action === "dismiss" ? "user_dismiss" : "user_decline",
      noticeVersion: cur.noticeVersion,
      note: "No consent granted.",
    });
    const nextRec: AccountConsentRecord = Object.freeze({
      ...cur,
      history: Object.freeze([...cur.history, entry]),
    });
    return Object.freeze({
      state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
      accepted: true,
      voidPendingStatsBatches: false,
      reason: input.action === "dismiss" ? "dismissed_without_consent" : "declined",
    });
  }

  if (input.action === "disable_sharing") {
    const nextTier: EvolutionConsentTier = cur.tier === "share_stats" ? "local_only" : cur.tier;
    const nextRec: AccountConsentRecord = Object.freeze({
      ...cur,
      tier: nextTier,
      sharingRevokedAtMs: input.nowMs,
      pendingReconsent: false,
      pendingNoticeVersion: null,
      history: Object.freeze([
        ...cur.history,
        Object.freeze({
          atMs: input.nowMs,
          fromTier: cur.tier,
          toTier: nextTier,
          action: "user_disable_sharing",
          noticeVersion: cur.noticeVersion,
          note: "Sharing disabled; local learning preserved if active; pending batches voided.",
        }),
      ]),
    });
    return Object.freeze({
      state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
      accepted: true,
      voidPendingStatsBatches: true,
      reason: "sharing_disabled",
    });
  }

  if (input.action === "disable_all") {
    const nextRec: AccountConsentRecord = Object.freeze({
      ...cur,
      tier: "off",
      sharingRevokedAtMs: cur.tier === "share_stats" ? input.nowMs : cur.sharingRevokedAtMs,
      disabledAtMs: input.nowMs,
      pendingReconsent: false,
      pendingNoticeVersion: null,
      history: Object.freeze([
        ...cur.history,
        Object.freeze({
          atMs: input.nowMs,
          fromTier: cur.tier,
          toTier: "off",
          action: "user_disable_all",
          noticeVersion: cur.noticeVersion,
          note: "Auto-evolution fully disabled; pending batches voided.",
        }),
      ]),
    });
    return Object.freeze({
      state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
      accepted: true,
      voidPendingStatsBatches: true,
      reason: "evolution_disabled",
    });
  }

  // action === "select_tier"
  const requestedTier = input.tier ?? "off";
  if (requestedTier === "share_stats" && cur.orgPolicy?.disableSharing) {
    return Object.freeze({
      state: baseState,
      accepted: false,
      voidPendingStatsBatches: false,
      reason: `org_policy_blocked:${cur.orgPolicy.reason}`,
    });
  }
  if (requestedTier !== "off" && cur.orgPolicy?.disableLocalLearning) {
    return Object.freeze({
      state: baseState,
      accepted: false,
      voidPendingStatsBatches: false,
      reason: `org_policy_blocked:${cur.orgPolicy.reason}`,
    });
  }
  if (requestedTier !== "off" && (!input.noticeVersion || !input.noticeVersion.trim())) {
    return Object.freeze({
      state: baseState,
      accepted: false,
      voidPendingStatsBatches: false,
      reason: "notice_version_required",
    });
  }

  const voidBatches = cur.tier === "share_stats" && requestedTier !== "share_stats";
  const noticeVersion = requestedTier === "off" ? cur.noticeVersion : input.noticeVersion!.trim();
  const nextLocalEffectiveAt =
    requestedTier === "off"
      ? cur.localEffectiveAtMs
      : cur.tier === "off" || cur.localEffectiveAtMs === null
        ? input.nowMs
        : cur.localEffectiveAtMs;
  const nextSharingEffectiveAt =
    requestedTier === "share_stats"
      ? cur.tier !== "share_stats" || cur.pendingReconsent || cur.sharingEffectiveAtMs === null
        ? input.nowMs
        : cur.sharingEffectiveAtMs
      : cur.sharingEffectiveAtMs;

  const nextRec: AccountConsentRecord = Object.freeze({
    ...cur,
    tier: requestedTier,
    noticeVersion,
    pendingNoticeVersion: null,
    pendingReconsent: false,
    localEffectiveAtMs: nextLocalEffectiveAt,
    sharingEffectiveAtMs: nextSharingEffectiveAt,
    sharingRevokedAtMs: voidBatches ? input.nowMs : cur.sharingRevokedAtMs,
    disabledAtMs: requestedTier === "off" ? input.nowMs : null,
    allowedProjectScopes: scopeKeys,
    history: Object.freeze([
      ...cur.history,
      Object.freeze({
        atMs: input.nowMs,
        fromTier: cur.tier,
        toTier: requestedTier,
        action: "user_select",
        noticeVersion,
        note: null,
      }),
    ]),
  });

  return Object.freeze({
    state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
    accepted: true,
    voidPendingStatsBatches: voidBatches,
    reason: `tier_set_${requestedTier}`,
  });
}

export function setAccountAllowedProjects(
  state: ConsentState,
  accountScopeId: string,
  projects: readonly ConsentScopeKey[],
  nowMs: number,
): ConsentState {
  const cleanId = accountScopeId.trim();
  if (!cleanId) throw new RangeError("accountScopeId must be non-empty");
  const baseState = state.accounts[cleanId]
    ? state
    : initializeOrUpgradeAccountConsent(state, cleanId, nowMs);
  const cur = baseState.accounts[cleanId]!;
  const keys = Object.freeze([...new Set(projects.filter(s => s.accountScopeId.trim() === cleanId).map(formatConsentScopeKey))]);
  const nextRec: AccountConsentRecord = Object.freeze({
    ...cur,
    allowedProjectScopes: keys,
    history: Object.freeze([
      ...cur.history,
      Object.freeze({
        atMs: nowMs,
        fromTier: cur.tier,
        toTier: cur.tier,
        action: "project_scope_updated",
        noticeVersion: cur.noticeVersion,
        note: `allowed_projects=${keys.length}`,
      }),
    ]),
  });
  return Object.freeze({
    ...baseState,
    accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }),
  });
}

/**
 * When data-use scope expands or notice version changes, pause new aggregate sharing
 * until the user explicitly confirms the updated notice.
 */
export function requireNoticeReconsent(
  state: ConsentState,
  accountScopeId: string,
  newNoticeVersion: string,
  nowMs: number,
): ConsentState {
  const cleanId = accountScopeId.trim();
  const ver = newNoticeVersion.trim();
  if (!cleanId || !ver) throw new RangeError("accountScopeId and newNoticeVersion are required");
  const cur = state.accounts[cleanId];
  if (!cur || cur.noticeVersion === ver) return state;
  const nextRec: AccountConsentRecord = Object.freeze({
    ...cur,
    pendingNoticeVersion: ver,
    pendingReconsent: cur.tier === "share_stats",
    history: Object.freeze([
      ...cur.history,
      Object.freeze({
        atMs: nowMs,
        fromTier: cur.tier,
        toTier: cur.tier,
        action: "notice_upgrade_pause",
        noticeVersion: ver,
        note: "Paused new sharing until updated notice is confirmed.",
      }),
    ]),
  });
  return Object.freeze({
    ...state,
    accounts: Object.freeze({ ...state.accounts, [cleanId]: nextRec }),
  });
}

/**
 * Applies or updates an organization policy override.
 * - Organization bans always override individual sharing/contribution switches.
 * - Lifting a ban NEVER silently restores sharing (stays at local_only or off).
 */
export function applyOrgEvolutionPolicy(
  state: ConsentState,
  accountScopeId: string,
  policy: OrgEvolutionPolicy | null,
  nowMs: number,
): Readonly<{ state: ConsentState; voidPendingStatsBatches: boolean }> {
  const cleanId = accountScopeId.trim();
  if (!cleanId) throw new RangeError("accountScopeId must be non-empty");
  const baseState = state.accounts[cleanId]
    ? state
    : initializeOrUpgradeAccountConsent(state, cleanId, nowMs);
  const cur = baseState.accounts[cleanId]!;
  if (policy === null) {
    // Lifting org policy must NEVER silently re-enable sharing.
    const nextRec: AccountConsentRecord = Object.freeze({
      ...cur,
      orgPolicy: null,
      history: Object.freeze([
        ...cur.history,
        Object.freeze({
          atMs: nowMs,
          fromTier: cur.tier,
          toTier: cur.tier,
          action: "org_policy_lifted",
          noticeVersion: cur.noticeVersion,
          note: "Organization policy lifted; sharing remains off until user explicitly opts in again.",
        }),
      ]),
    });
    return Object.freeze({
      state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
      voidPendingStatsBatches: false,
    });
  }

  let nextTier = cur.tier;
  if (policy.disableLocalLearning) nextTier = "off";
  else if (policy.disableSharing && nextTier === "share_stats") nextTier = "local_only";

  const voidBatches = policy.disableSharing || policy.disableLocalLearning;
  const nextRec: AccountConsentRecord = Object.freeze({
    ...cur,
    tier: nextTier,
    sharingRevokedAtMs: voidBatches && cur.tier === "share_stats" ? nowMs : cur.sharingRevokedAtMs,
    orgPolicy: Object.freeze({ ...policy }),
    history: Object.freeze([
      ...cur.history,
      Object.freeze({
        atMs: nowMs,
        fromTier: cur.tier,
        toTier: nextTier,
        action: "org_policy_applied",
        noticeVersion: cur.noticeVersion,
        note: policy.reason,
      }),
    ]),
  });
  return Object.freeze({
    state: Object.freeze({ ...baseState, accounts: Object.freeze({ ...baseState.accounts, [cleanId]: nextRec }) }),
    voidPendingStatsBatches: voidBatches,
  });
}

export function evaluateConsentGate(
  state: ConsentState,
  query: Readonly<{
    channel: EvolutionChannel;
    scope: ConsentScopeKey;
    eventAtMs?: number;
  }>,
): ConsentGateDecision {
  const accountId = query.scope.accountScopeId.trim();
  const deviceId = query.scope.deviceScopeId.trim();
  const projectId = query.scope.projectScopeId.trim();
  if (!accountId || !deviceId || !projectId) {
    return Object.freeze({ allowed: false, effectiveTier: "off", reasonCode: "invalid_scope", detail: "Incomplete scope key." });
  }
  const rec = state.accounts[accountId];
  const scopeStr = `${accountId}::${deviceId}::${projectId}`;

  // Case contribution is an independent per-case action, but still strictly obeys organization bans.
  if (query.channel === "case_contribution") {
    if (rec?.orgPolicy && (rec.orgPolicy.disableCaseContribution || rec.orgPolicy.disableSharing)) {
      return Object.freeze({
        allowed: false,
        effectiveTier: rec.tier,
        reasonCode: "org_policy_blocked",
        detail: rec.orgPolicy.reason || "Organization policy prohibits external case contribution.",
      });
    }
    return Object.freeze({
      allowed: true,
      effectiveTier: rec?.tier ?? "off",
      reasonCode: "allowed",
      detail: "Case contribution permitted pending explicit per-case preview confirmation.",
    });
  }

  if (!rec || rec.tier === "off") {
    return Object.freeze({
      allowed: false,
      effectiveTier: "off",
      reasonCode: "consent_off",
      detail: "Auto-evolution is turned off for this account.",
    });
  }

  if (rec.orgPolicy?.disableLocalLearning) {
    return Object.freeze({
      allowed: false,
      effectiveTier: "off",
      reasonCode: "org_policy_blocked",
      detail: rec.orgPolicy.reason || "Organization policy disables local learning.",
    });
  }

  if (query.channel === "stats_sharing") {
    if (rec.orgPolicy?.disableSharing) {
      return Object.freeze({
        allowed: false,
        effectiveTier: "local_only",
        reasonCode: "org_policy_blocked",
        detail: rec.orgPolicy.reason || "Organization policy disables aggregate stats sharing.",
      });
    }
    if (rec.tier !== "share_stats") {
      return Object.freeze({
        allowed: false,
        effectiveTier: rec.tier,
        reasonCode: "sharing_not_enabled",
        detail: "Aggregate stats sharing is not enabled.",
      });
    }
    if (rec.pendingReconsent) {
      return Object.freeze({
        allowed: false,
        effectiveTier: "local_only",
        reasonCode: "pending_reconsent",
        detail: `Sharing paused until notice ${rec.pendingNoticeVersion ?? "update"} is confirmed.`,
      });
    }
    if (rec.allowedProjectScopes.length > 0 && !rec.allowedProjectScopes.includes(scopeStr)) {
      return Object.freeze({
        allowed: false,
        effectiveTier: rec.tier,
        reasonCode: "project_not_allowed",
        detail: "Project is not opted into learning/sharing.",
      });
    }
    if (query.eventAtMs !== undefined && (rec.sharingEffectiveAtMs === null || query.eventAtMs < rec.sharingEffectiveAtMs)) {
      return Object.freeze({
        allowed: false,
        effectiveTier: rec.tier,
        reasonCode: "event_predates_consent",
        detail: "Historical tasks before sharing consent are never uploaded retroactively.",
      });
    }
    return Object.freeze({ allowed: true, effectiveTier: "share_stats", reasonCode: "allowed", detail: "Aggregate stats sharing allowed." });
  }

  // channel === "local_learning"
  if (rec.allowedProjectScopes.length > 0 && !rec.allowedProjectScopes.includes(scopeStr)) {
    return Object.freeze({
      allowed: false,
      effectiveTier: rec.tier,
      reasonCode: "project_not_allowed",
      detail: "Project is not opted into local learning.",
    });
  }
  if (query.eventAtMs !== undefined && (rec.localEffectiveAtMs === null || query.eventAtMs < rec.localEffectiveAtMs)) {
    return Object.freeze({
      allowed: false,
      effectiveTier: rec.tier,
      reasonCode: "event_predates_consent",
      detail: "Historical tasks before local learning consent are excluded.",
    });
  }
  return Object.freeze({ allowed: true, effectiveTier: rec.tier, reasonCode: "allowed", detail: "Local learning allowed." });
}
