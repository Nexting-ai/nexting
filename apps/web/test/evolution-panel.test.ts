import assert from 'node:assert/strict';
import test from 'node:test';
import { StandaloneEvolutionController, type KeyValueStorageLike } from '../src/evolution-panel.js';

function memoryStorage(): KeyValueStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

test('StandaloneEvolutionController defaults off, persists tier & project scopes, and clears transparently', () => {
  const storage = memoryStorage();
  const c1 = new StandaloneEvolutionController({ accountScopeId: 'acct-web', deviceScopeId: 'dev-web', storage, nowMs: 1_771_000_000_000 });
  assert.equal(c1.account().tier, 'off');
  assert.equal(c1.preview().options.every(o => o.preselected === false), true);

  assert.equal(c1.selectTier('local_only', 1_771_000_001_000).accepted, true);
  assert.equal(c1.account().tier, 'local_only');
  const updated = c1.setProjects(['repo-alpha', 'repo-beta'], 1_771_000_002_000);
  assert.equal(updated.allowedProjectScopes.length, 2);

  // Reload from storage preserves tier & project allowlist
  const c2 = new StandaloneEvolutionController({ accountScopeId: 'acct-web', deviceScopeId: 'dev-web', storage, nowMs: 1_771_000_003_000 });
  assert.equal(c2.account().tier, 'local_only');
  assert.equal(c2.account().allowedProjectScopes.length, 2);

  // Transparent 5-category local clear resets tier to off
  const report = c2.clearAllLocalLearning('req-web-1', 1_771_000_004_000);
  assert.equal(report.allDeleted, true);
  assert.equal(report.remoteUnaggregatedContribution.status, 'not_applicable');
  assert.equal(report.irreversiblePublishedAggregates.retained, true);
  assert.equal(report.replayReceiptsAndNativeHistory.managedSeparately, true);
  assert.equal(c2.account().tier, 'off');
});

test('StandaloneEvolutionController EV14 local redaction strips secrets, blocks edited leaks, and keeps ongoing consent off', () => {
  const c = new StandaloneEvolutionController({ accountScopeId: 'acct-red', storage: memoryStorage(), nowMs: 1_771_000_000_000 });
  const draft = c.redactCasePreview({
    caseTitle: 'Wrong pick for alice@fictional.example',
    taskPrompt: 'Fix /Users/dev/project/src/pay.ts',
    candidates: [
      { sessionId: 'sess-1', label: 'A', workspaceDir: '/Users/dev/project', touchedFiles: ['src/pay.ts'], summarySnippet: 'Payment' },
    ],
    selectedSessionId: 'sess-1',
    expectedSessionId: 'sess-1',
    expectedAction: 'resume',
    conflictDescription: 'Mismatch',
  });
  assert.equal(draft.externalModelCalled, false);
  assert.equal(draft.hasResidualRisk, false);
  assert.equal(draft.syntheticTitle.includes('[redacted-email]'), true);

  // Editing secret back in blocks confirm_once
  const leaky = c.editCasePreview(draft, { syntheticPrompt: 'key ' + 'sk-' + 'proj-' + '1234567890abcdefghijklmnop' });
  assert.equal(leaky.hasResidualRisk, true);
  assert.equal(c.confirmCaseExport(leaky, 'proj-1', 'confirm_once').submitted, false);

  // Clean draft exports once without changing tier from off
  const ok = c.confirmCaseExport(draft, 'proj-1', 'confirm_once');
  assert.equal(ok.submitted, true);
  assert.equal(ok.consentTierUnchanged, true);
  assert.equal(ok.payload?.eligibleForBlindSet, false);
  assert.equal(c.account().tier, 'off');
});
