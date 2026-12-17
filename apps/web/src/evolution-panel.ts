// Standalone open-source local Auto-Evolution consent, disclosure preview,
// project allowlist, transparent 5-category clear, and local deterministic redaction view.
// Operates 100% locally in the browser with zero hardcoded upload endpoints or external model calls.

import {
  applyConsentSelection,
  buildConsentPreview,
  buildDeletionTransparencyReport,
  clearLocalPreferenceData,
  createEmptyConsentState,
  createEmptyLocalPreferenceState,
  createEmptyStatsQueue,
  DEFAULT_CONSENT_NOTICE_V1,
  getAccountConsent,
  initializeOrUpgradeAccountConsent,
  prepareCaseContributionSubmission,
  redactFailureCaseLocally,
  setAccountAllowedProjects,
  updateRedactedCaseDraft,
  voidPendingStatsBatches,
  type AccountConsentRecord,
  type ConsentScopeKey,
  type ConsentState,
  type DeletionTransparencyReport,
  type EvolutionConsentTier,
  type LocalPreferenceStoreState,
  type LocalStatsQueueState,
  type RawFailureCaseInput,
  type RedactedCaseDraft,
} from '../../../packages/harness/src/portable/index.js';

export type KeyValueStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

type PersistedEvolutionBundle = {
  consent: ConsentState;
  preferences: LocalPreferenceStoreState;
  statsQueue: LocalStatsQueueState;
};

const STORAGE_KEY_PREFIX = 'nexting-standalone-evolution:';

export class StandaloneEvolutionController {
  private readonly storageKey: string;
  private readonly storage: KeyValueStorageLike | null;
  private readonly accountScopeId: string;
  private readonly deviceScopeId: string;
  private state: PersistedEvolutionBundle;

  constructor(options: {
    accountScopeId?: string;
    deviceScopeId?: string;
    storage?: KeyValueStorageLike | null;
    nowMs?: number;
  } = {}) {
    this.accountScopeId = (options.accountScopeId ?? 'local-user').trim() || 'local-user';
    this.deviceScopeId = (options.deviceScopeId ?? 'browser-local').trim() || 'browser-local';
    this.storageKey = STORAGE_KEY_PREFIX + this.accountScopeId;
    this.storage = options.storage !== undefined ? options.storage : (typeof localStorage !== 'undefined' ? localStorage : null);
    this.state = this.load(options.nowMs ?? Date.now());
  }

  private load(nowMs: number): PersistedEvolutionBundle {
    try {
      const raw = this.storage?.getItem(this.storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedEvolutionBundle>;
        if (parsed && parsed.consent && parsed.preferences && parsed.statsQueue) {
          return {
            consent: initializeOrUpgradeAccountConsent(parsed.consent, this.accountScopeId, nowMs),
            preferences: parsed.preferences,
            statsQueue: parsed.statsQueue,
          };
        }
      }
    } catch { /* Corrupt or disabled storage falls back safely to default-off. */ }
    return {
      consent: initializeOrUpgradeAccountConsent(createEmptyConsentState(), this.accountScopeId, nowMs),
      preferences: createEmptyLocalPreferenceState(),
      statsQueue: createEmptyStatsQueue(),
    };
  }

  private save(): void {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(this.state));
    } catch { /* Storage quota or private mode. */ }
  }

  account(): AccountConsentRecord {
    return getAccountConsent(this.state.consent, this.accountScopeId)!;
  }

  preview() {
    return buildConsentPreview(DEFAULT_CONSENT_NOTICE_V1);
  }

  selectTier(tier: EvolutionConsentTier, nowMs = Date.now()): { accepted: boolean; reason: string } {
    const action = tier === 'off' ? 'disable_all' : 'select_tier';
    const res = applyConsentSelection(this.state.consent, {
      accountScopeId: this.accountScopeId,
      action,
      ...(action === 'select_tier' ? { tier, noticeVersion: DEFAULT_CONSENT_NOTICE_V1.version } : {}),
      nowMs,
    });
    if (res.accepted) {
      const nextQueue = res.voidPendingStatsBatches
        ? voidPendingStatsBatches(this.state.statsQueue, this.accountScopeId)
        : this.state.statsQueue;
      this.state = { ...this.state, consent: res.state, statsQueue: nextQueue };
      this.save();
    }
    return { accepted: res.accepted, reason: res.reason };
  }

  setProjects(projectNames: readonly string[], nowMs = Date.now()): AccountConsentRecord {
    const scopes: ConsentScopeKey[] = projectNames
      .map(p => p.trim())
      .filter(Boolean)
      .map(projectScopeId => ({
        accountScopeId: this.accountScopeId,
        deviceScopeId: this.deviceScopeId,
        projectScopeId,
      }));
    const nextConsent = setAccountAllowedProjects(this.state.consent, this.accountScopeId, scopes, nowMs);
    this.state = { ...this.state, consent: nextConsent };
    this.save();
    return this.account();
  }

  clearAllLocalLearning(requestId: string, nowMs = Date.now()): DeletionTransparencyReport {
    const cleared = clearLocalPreferenceData(this.state.preferences, { accountScopeId: this.accountScopeId });
    const voidedQueue = voidPendingStatsBatches(this.state.statsQueue, this.accountScopeId);
    const voidedCount = voidedQueue.batches.filter(
      b => b.accountScopeId === this.accountScopeId && b.status === 'voided_revoked',
    ).length;
    const disabled = applyConsentSelection(this.state.consent, {
      accountScopeId: this.accountScopeId,
      action: 'disable_all',
      nowMs,
    });
    this.state = {
      consent: disabled.state,
      preferences: cleared.state,
      statsQueue: voidedQueue,
    };
    this.save();
    return buildDeletionTransparencyReport({
      requestId,
      removedSamples: cleared.removedSamples,
      removedCorrections: cleared.removedCorrections,
      removedPreferences: cleared.removedScopeModes,
      voidedPendingBatches: voidedCount,
      remainingPendingBatches: 0,
      remoteWithdrawalStatus: 'not_applicable',
      remoteDetail: 'Standalone local mode has no configured cloud receiver.',
    });
  }

  redactCasePreview(raw: RawFailureCaseInput): RedactedCaseDraft {
    return redactFailureCaseLocally(raw);
  }

  editCasePreview(
    draft: RedactedCaseDraft,
    edits: Partial<Pick<RedactedCaseDraft, 'syntheticTitle' | 'syntheticPrompt' | 'syntheticConflictSummary'>>,
    canaries: readonly string[] = [],
  ): RedactedCaseDraft {
    return updateRedactedCaseDraft(draft, edits, canaries);
  }

  confirmCaseExport(
    draft: RedactedCaseDraft,
    projectScopeId: string,
    userAction: 'not_clicked' | 'preview_cancelled' | 'confirm_once',
    canaries: readonly string[] = [],
  ) {
    return prepareCaseContributionSubmission({
      draft,
      consentState: this.state.consent,
      scope: {
        accountScopeId: this.accountScopeId,
        deviceScopeId: this.deviceScopeId,
        projectScopeId: projectScopeId.trim() || 'default-project',
      },
      userAction,
      sensitiveCanaries: canaries,
    });
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountLocalEvolutionSection(
  container: HTMLElement,
  controller = new StandaloneEvolutionController(),
): { refresh: () => void } {
  const section = el('section');
  section.id = 'evolution-local-section';
  section.className = 'scheduler-section';

  const heading = el('h3', 'Privacy & Learning · Auto Evolution (Local)');
  const caption = el(
    'p',
    'Off by default. Choose whether to keep learning off, learn locally per project, or enable weekly allowlisted stats export.',
  );
  const tierBar = el('div');
  tierBar.className = 'scheduler-filters';
  const statusLine = el('small');
  const disclosure = el('details');
  disclosure.append(el('summary', 'View data notice & stats-v1 JSON sample'));
  const samplePre = el('pre');
  samplePre.textContent = JSON.stringify(controller.preview().notice.samplePayload, null, 2);
  disclosure.append(samplePre);

  const clearBtn = el('button', 'Clear local learning data');
  clearBtn.type = 'button';
  clearBtn.className = 'quiet';
  const clearOut = el('small');

  clearBtn.onclick = () => {
    const report = controller.clearAllLocalLearning('web_clear_' + Date.now());
    clearOut.textContent =
      `Cleared (allDeleted=${report.allDeleted}): local samples=${report.localLearningData.removedSamples}, ` +
      `voided batches=${report.pendingStatsBatches.voidedCount}. ${report.irreversiblePublishedAggregates.notice}`;
    refresh();
  };

  function refresh() {
    const acc = controller.account();
    const preview = controller.preview();
    tierBar.replaceChildren(
      ...preview.options.map(opt => {
        const btn = el('button', opt.label);
        btn.type = 'button';
        btn.className = 'quiet' + (acc.tier === opt.tier ? ' on' : '');
        btn.setAttribute('aria-pressed', String(acc.tier === opt.tier));
        btn.onclick = () => {
          controller.selectTier(opt.tier);
          refresh();
        };
        return btn;
      }),
    );
    statusLine.textContent = `Current tier: ${acc.tier} · Notice: ${acc.noticeVersion ?? preview.notice.version}`;
  }

  section.append(heading, caption, tierBar, statusLine, disclosure, clearBtn, clearOut);
  container.append(section);
  refresh();
  return { refresh };
}
