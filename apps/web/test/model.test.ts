import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markUnknown, receiptState, historyMessages } from '../src/model.js';
import { validatePairing } from '../src/client.js';

test('disconnect preserves text and marks only unsettled operations unknown', () => {
  assert.deepEqual(markUnknown([
    { id: 'a', role: 'user', text: 'keep this draft', state: 'sending' },
    { id: 'b', role: 'assistant', text: 'known answer', state: 'completed' },
  ]), [
    { id: 'a', role: 'user', text: 'keep this draft', state: 'unknown' },
    { id: 'b', role: 'assistant', text: 'known answer', state: 'completed' },
  ]);
  assert.equal(receiptState('sending', { ok: true }), 'received');
  assert.equal(receiptState('completed', { ok: true }), 'completed');
});
test('unconfirmed handoff stays unknown while explicit native refusal stays refused', () => {
  assert.equal(receiptState('sending', { ok: false, error: 'turn_ack_timeout' }), 'unknown');
  assert.equal(receiptState('received', { ok: false, state: 'unknown', error: 'transport_closed' }), 'unknown');
  assert.equal(receiptState('completed', { ok: false, error: 'turn_ack_timeout' }), 'completed');
  assert.equal(receiptState('sending', { ok: false, error: 'permission_denied' }), 'refused');
  assert.equal(receiptState('unknown', { ok: false, state: 'failedBeforeHandoff', error: 'invalid_input' }), 'refused');
});
test('pairing accepts only secure origins and retains only Web credentials', () => {
  const value = { version: 1, serverUrl: 'https://selfhost.example/', accountScope: 'owner',
    web: { token: 'x'.repeat(43), deviceId: 'web', bridges: { cc: 'c', codex: 'd', cursor: 'u', grok: 'g' } },
    bridges: { cc: { token: 'DO_NOT_COPY_BRIDGE_SECRET' } } };
  assert.equal(JSON.stringify(validatePairing(value)).includes('DO_NOT_COPY'), false);
  for (const url of ['http://192.168.1.4/', 'https://name:secret@selfhost.example/', 'https://selfhost.example/?token=x', 'https://selfhost.example/path', 'https://api.nexting.ai.', 'https://pinclaw.ai']) {
    assert.throws(() => validatePairing({ ...value, serverUrl: url }));
  }
});
test('history projection preserves stable identities and Unicode text', () => {
  assert.deepEqual(historyMessages([{ id: 'stable', role: 'assistant', content: [{ text: '你好' }, { text: 'world' }] }]), [{ id: 'stable', role: 'assistant', text: '你好\nworld' }]);
});

test('standalone pairing imports partial engine grants without owner credentials', () => {
  const result = validatePairing({ version: 1, serverUrl: 'http://localhost:8472', accountScope: 'owner',
    token: 't'.repeat(43), deviceId: 'browser', bridges: { codex: 'codex-bridge' } });
  assert.deepEqual(result.web.bridges, { codex: 'codex-bridge' });
  assert.equal(result.web.token, 't'.repeat(43));
  assert.throws(() => validatePairing({ ...result, web: { ...result.web, bridges: {} } }));
});
test('native transcript kinds preserve user and tool roles', () => {
  assert.equal(historyMessages([{ kind: 'user', text: 'user input' }])[0].role, 'user');
  assert.equal(historyMessages([{ kind: 'tool_call', text: 'tool output' }])[0].role, 'tool_call');
});
