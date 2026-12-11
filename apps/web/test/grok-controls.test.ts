import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acpPermissionChoices, acpPermissionSummary, GrokControls, grokOnceOption } from '../src/grok-controls.js';
import type { Frame } from '../src/crypto.js';
import { createGrokAcpClient } from '../../../packages/bridge/cc-bridge/src/engine/grok/acp-client.js';

const request = (sessionId = 'a', promptId = 'prompt') => ({ type: 'gb_control_request', sessionId, promptId, title: 'Native permission', payload: { command: 'synthetic', options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
test('Grok snapshots restore only exact unresolved details from the current connection', () => {
  const cache = new GrokControls(); cache.remember(request());
  assert.equal(grokOnceOption(cache.snapshot('a', 'prompt', 'stale title')!, true), 'once');
  assert.equal(cache.snapshot('b', 'prompt', '')?.detailsUnavailable, true);
  assert.equal(cache.snapshot('a', 'other-prompt', '')?.detailsUnavailable, true);
  cache.resolve('a', 'prompt');
  assert.equal(cache.snapshot('a', 'prompt', ''), undefined);
  assert.equal(cache.remember(request()), undefined, 'A late live replay cannot undo native resolution');
  cache.clear(); assert.equal(cache.snapshot('a', 'prompt', '')?.detailsUnavailable, true);
  assert.equal(grokOnceOption(cache.snapshot('a', 'prompt', '')!, true), undefined);
});
test('Grok one-time permission uses only a unique matching native option, never labels or allow_always', () => {
  assert.equal(grokOnceOption(request(), true), 'once'); assert.equal(grokOnceOption(request(), false), 'deny');
  for (const options of [undefined, [], [{ optionId: 'always', kind: 'allow_always', name: 'Allow once' }], [{ optionId: 'deny', kind: 'reject_once', name: 'Allow once' }], [{ optionId: 'duplicate', kind: 'allow_once' }, { optionId: 'duplicate', kind: 'reject_once' }]]) {
    assert.equal(grokOnceOption({ ...request(), payload: { options } }, true), undefined);
  }
  assert.equal(grokOnceOption({ ...request(), detailsUnavailable: true }, true), undefined);
});
test('Grok permission cache is bounded without evicting resolved identity fences', () => {
  const cache = new GrokControls(2); cache.remember(request()); cache.resolve('a', 'prompt'); cache.remember(request('b'));
  assert.throws(() => cache.remember(request('c')), /Reconnect/);
  assert.equal(cache.remember(request()), undefined); assert.equal(cache.snapshot('a', 'prompt', ''), undefined);
  cache.clear(); assert.equal(cache.remember(request('c'))?.promptId, 'prompt');
});
test('Web one-time approval and denial map through the real Grok ACP request and response', () => {
  const sent: unknown[] = []; let receive: (value: unknown) => void = () => {}; let native: Frame = {};
  const client = createGrokAcpClient({ send: value => { sent.push(value); }, onMessage: handler => { receive = handler; } });
  client.onFrame(frame => { if (frame.type === 'gb_control_request') native = { ...frame }; });
  for (const [rpcId, allow] of [[41, true], [42, false]] as const) {
    receive({ jsonrpc: '2.0', id: rpcId, method: 'session/request_permission', params: { sessionId: 'native-session', toolCall: { title: 'Synthetic tool' }, options: request().payload.options } });
    const card = new GrokControls().remember(native)!;
    const optionId = grokOnceOption(card, allow);
    assert.equal(client.answerPermission({ sessionId: String(card.sessionId), promptId: String(card.promptId), allow, payload: { optionId } }), 'ok');
    assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'selected', optionId: allow ? 'once' : 'deny' } } });
  }
});

test('ACP permission cards offer the agent options in production order and always allow a refusal', () => {
  const frame = (options: unknown[], toolCall: Frame = { title: 'Edit a.md', rawInput: { path: 'a.md' }, locations: [{ path: '/w/a.md' }] }) =>
    ({ type: 'gb_control_request', sessionId: 's', promptId: 'p', payload: { options, toolCall } }) as Frame;
  const all = [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ra', kind: 'reject_always' }, { optionId: 'o', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }];
  assert.deepEqual(acpPermissionChoices(frame(all)), [
    { label: '仅允许这一次', allow: true, optionId: 'o' }, { label: '拒绝', allow: false, optionId: 'r' },
    { label: '始终允许', allow: true, optionId: 'aa' }, { label: '始终拒绝', allow: false, optionId: 'ra' }]);
  assert.deepEqual(acpPermissionChoices(frame([{ optionId: 'o', kind: 'allow_once' }, { optionId: 'x', kind: 'future' }])),
    [{ label: '仅允许这一次', allow: true, optionId: 'o' }, { label: '拒绝', allow: false }]);
  assert.deepEqual(acpPermissionChoices(frame([{ optionId: 'o', kind: 'allow_once' }, { optionId: 'o', kind: 'reject_once' }])), [{ label: '拒绝', allow: false }]);
  assert.deepEqual(acpPermissionChoices({ ...frame(all), detailsUnavailable: true }), [{ label: '拒绝', allow: false }]);
  assert.deepEqual(acpPermissionSummary(frame(all)), { title: 'Edit a.md', detail: { path: 'a.md', files: ['/w/a.md'] } });
  assert.deepEqual(acpPermissionSummary(frame(all, { content: [{ type: 'diff', path: 'b' }] })), { title: '工具审批', detail: [{ type: 'diff', path: 'b' }] });
});
