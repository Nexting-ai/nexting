import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultAgentDisplay, decodeAgentDisplay, withoutHiddenAgents } from './agent-display/preferences.ts';
import { usedPercent, mergeUsage, decodeUsage } from './agent-usage/snapshot.ts';
import { parseMobileVoiceRoute } from './voice-route.ts';
import { normalizeLocale } from './i18n/locale.ts';

test('display updates reject a different device and retain hidden choices', () => {
  const preferences = { ...defaultAgentDisplay(), hidden: ['codex'] };
  const snapshot = { deviceId: 'A', revision: 1, preferences };
  assert.throws(() => decodeAgentDisplay(snapshot, 'B'));
  const result = decodeAgentDisplay(snapshot, 'A');
  assert.deepEqual(withoutHiddenAgents(['claude', 'codex'], result.preferences.hidden), ['claude']);
});
test('offline usage does not turn unknown into zero or erase a valid reading', () => {
  const empty = decodeUsage({ok: true});
  const previous = decodeUsage({ok: true, window: {usedPercent: 25}});
  assert.equal(usedPercent(empty, 100), null);
  assert.equal(usedPercent(previous, 100), 25);
  assert.equal(mergeUsage(previous, empty, 100)?.stale, true);
  assert.equal(mergeUsage(previous, empty, 100)?.windows[0].usedPercent, 25);
  assert.equal(normalizeLocale('zh-TW'), 'zh-Hant');
});
test('voice commands bind to one device and keep risk confirmation explicit', () => {
  const msg = {v: 1, id: '00000000-0000-4000-8000-000000000001', kind: 'target',
    machineId: 'A', targetId: 't1', engine: 'codex', utterance: 'hello', confirmedHighRisk: false};
  assert.equal(parseMobileVoiceRoute(msg, 'B'), null);
  assert.equal(parseMobileVoiceRoute({...msg, confirmedHighRisk: undefined}, 'A'), null);
  assert.equal(parseMobileVoiceRoute(msg, 'A')?.confirmedHighRisk, false);
});
