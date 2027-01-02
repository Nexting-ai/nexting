import assert from 'node:assert/strict';
import test from 'node:test';
import { refusalMessage, sessionCapabilities, supportsPhoneCreation } from '../src/session-capabilities.js';
import type { Engine } from '../src/client.js';

for (const engine of ['cc', 'codex', 'cursor', 'grok', 'kimi'] as const) {
  test(engine + ' keeps external history readable without promising a second writer', () => {
    const result = sessionCapabilities({ engine, history: 'readable', terminalReady: true, continuationAccepted: true,
      session: { sessionId: 'outside', controlDisabledReason: 'external_session_unavailable', controllable: true } });
    assert.equal(result.read.state, 'supported');
    for (const key of ['continue', 'approve', 'stop'] as const) assert.equal(result[key].blocksAction, true);
    assert.match(result.continue.nextStep, /its app or a terminal on your computer, or start a new conversation/);
  });
}

test('a refusal the person can act on is said in words, every other code is left alone', () => {
  for (const code of ['external_session_unavailable', 'acp_app_in_use', 'cursor_desktop_thread_not_sendable', 'cursor_desktop_thread_unknown']) {
    assert.match(refusalMessage(code)!, /on your computer/); assert.doesNotMatch(refusalMessage(code)!, /_/);
  }
  for (const code of ['acp_session_busy', 'toString', undefined, 1]) assert.equal(refusalMessage(code), undefined);
});

for (const [engine, controlDisabledReason] of [
  ['cc', 'cc_session_active_elsewhere'],
  ['grok', 'grok_session_active_elsewhere'],
] as const) test(`${engine} session running elsewhere overrides stale native capabilities while keeping readable history`, () => {
  const value = sessionCapabilities({ engine, session: { sessionId: 's', controlDisabledReason,
    runtimeKind: 'legacy_acp', protocol: 'acp', controllable: true, presence: 'live', activity: 'working' },
    history: 'readable', terminalReady: true, claudeStopTarget: 'old-turn', continuationAccepted: true,
    approvalSupport: 'supported', approvals: [{ sessionId: 's' }] });
  assert.equal(value.read.state, 'supported');
  for (const action of ['continue', 'approve', 'stop'] as const) {
    assert.equal(value[action].state, 'local'); assert.equal(value[action].blocksAction, true);
    assert.match(value[action].reason, /elsewhere on your computer/);
  }
  const other = sessionCapabilities({ engine: 'codex', session: { sessionId: 's', controlDisabledReason }, continuationAccepted: true });
  assert.equal(other.continue.blocksAction, false);
});

test('self-hosted Desktop control refusal overrides native targets and pending controls without hiding history', () => {
  const value = sessionCapabilities({ engine: 'codex', session: { sessionId: 'desktop',
    controlDisabledReason: 'codex_desktop_control_disabled_for_selfhost' }, history: 'readable',
    continuationAccepted: true, codexStopTarget: 'turn', approvalSupport: 'supported',
    approvals: [{ type: 'cc_control_request', sessionId: 'desktop' }] });
  assert.equal(value.read.state, 'supported');
  for (const key of ['continue', 'approve', 'stop'] as const) {
    assert.equal(value[key].state, 'local'); assert.equal(value[key].blocksAction, true);
    assert.match(value[key].nextStep, /Codex.*computer/);
  }
  const ordinary = sessionCapabilities({ engine: 'codex', session: { sessionId: 'managed' }, continuationAccepted: true });
  assert.equal(ordinary.continue.state, 'supported'); assert.equal(ordinary.continue.blocksAction, false);
  const otherEngine = sessionCapabilities({ engine: 'grok', session: { sessionId: 'g',
    controlDisabledReason: 'codex_desktop_control_disabled_for_selfhost', presence: 'live', activity: 'idle' } });
  assert.equal(otherEngine.continue.blocksAction, false);
});

test('connection, catalog status and cached counts do not prove readable history or continuation', () => {
  for (const engine of ['cc', 'codex', 'cursor', 'grok'] as Engine[]) {
    const value = sessionCapabilities({ engine, session: { sessionId: 's', status: 'running', totalMessages: 500, canSend: true } });
    assert.equal(value.read.state, 'unknown'); assert.equal(value.continue.state, 'unknown');
    assert.equal(value.continue.blocksAction, false, 'Missing capability evidence must preserve the existing send route');
    assert.equal(value.approve.state, 'unknown'); assert.ok(value.continue.nextStep);
  }
});
test('history evidence is independent of operation capability and survives a failed refresh as unknown', () => {
  const input = { engine: 'codex' as const, session: { sessionId: 's', controllable: false } };
  assert.equal(sessionCapabilities({ ...input, history: 'readable' }).read.state, 'supported');
  const failed = sessionCapabilities({ ...input, history: 'unavailable' });
  assert.equal(failed.read.state, 'unknown'); assert.match(failed.read.nextStep, /Refresh/);
  assert.equal(failed.continue.blocksAction, false);
});
test('Codex continuation uses locally correlated native acceptance, never observation or history alone', () => {
  const input = { engine: 'codex' as const, session: { sessionId: 's', status: 'running', controllable: true, observationState: 'observing' }, history: 'readable' as const, codexStopTarget: 'native-turn' };
  assert.equal(sessionCapabilities(input).continue.state, 'unknown');
  assert.equal(sessionCapabilities({ ...input, continuationAccepted: false }).continue.state, 'unknown');
  const accepted = sessionCapabilities({ ...input, continuationAccepted: true }).continue;
  assert.equal(accepted.state, 'supported'); assert.equal(accepted.blocksAction, false);
  assert.match(accepted.reason, /accepted a message/); assert.match(accepted.nextStep, /Each new send.*own native receipt/);
  for (const engine of ['cc', 'cursor', 'grok'] as const) {
    assert.equal(sessionCapabilities({ engine, session: { sessionId: 's' }, continuationAccepted: true }).continue.state, 'unknown');
  }
  assert.equal(sessionCapabilities({ engine: 'codex', continuationAccepted: true }).continue.state, 'unknown');
});
test('Cursor native desktop route flags differ from an ACP execution and never prove an interrupt target', () => {
  // cursor-bridge-runtime.sessionRows publishes these exact fields.
  const desktop = { sessionId: 'desktop', runtimeKind: 'desktop', protocol: 'desktop_bridge', historyKind: 'cursor_desktop',
    controllable: true, desktopCanList: true, desktopCanSend: true, desktopCanCancel: true,
    desktopCanRespondToPermission: false, desktopCanRespondToQuestion: false, desktopCanRespondToPlan: false };
  const value = sessionCapabilities({ engine: 'cursor', session: desktop, history: 'readable' });
  assert.equal(value.continue.state, 'supported'); assert.match(value.continue.nextStep, /same conversation in Cursor/);
  assert.equal(value.approve.state, 'local'); assert.equal(value.stop.state, 'unknown'); assert.equal(value.stop.blocksAction, false);
  const unavailable = sessionCapabilities({ engine: 'cursor', session: { ...desktop, desktopCanSend: false, desktopCanCancel: false } });
  assert.equal(unavailable.continue.blocksAction, true); assert.equal(unavailable.stop.blocksAction, true);
  const cli = sessionCapabilities({ engine: 'cursor', session: { sessionId: 'cli', runtimeKind: 'legacy_acp', protocol: 'acp', controllable: true } });
  assert.equal(cli.continue.state, 'supported'); assert.equal(cli.stop.state, 'supported'); assert.equal(cli.approve.state, 'unknown');
});
test('Grok live presence is neither working nor a reason to block its native FIFO', () => {
  for (const presence of ['live', 'idle']) for (const activity of ['working', 'idle']) {
    const value = sessionCapabilities({ engine: 'grok', session: { sessionId: 'g', presence, activity } });
    assert.equal(value.continue.state, 'supported'); assert.equal(value.continue.blocksAction, false);
    assert.match(value.continue.nextStep, /queue/); assert.equal(value.read.state, 'unknown');
  }
});
test('CC Stop requires both its terminal and current native turn while Codex retains its native target', () => {
  const closed = sessionCapabilities({ engine: 'cc', session: { sessionId: 's', controllable: false } });
  assert.equal(closed.continue.blocksAction, false); assert.equal(closed.stop.blocksAction, true);
  const terminal = sessionCapabilities({ engine: 'cc', session: { sessionId: 's' }, terminalReady: true });
  assert.equal(terminal.stop.state, 'unknown'); assert.equal(terminal.stop.blocksAction, true);
  const ready = sessionCapabilities({ engine: 'cc', session: { sessionId: 's' }, terminalReady: true, claudeStopTarget: 'native-turn' });
  assert.equal(ready.stop.state, 'supported'); assert.equal(ready.stop.blocksAction, false);
  const missing = sessionCapabilities({ engine: 'codex', session: { sessionId: 's', status: 'running', controllable: true } });
  assert.equal(missing.stop.state, 'unknown'); assert.equal(missing.stop.blocksAction, true);
  assert.equal(sessionCapabilities({ engine: 'codex', session: { sessionId: 's' }, codexStopTarget: 'native-turn' }).stop.state, 'supported');
});
test('approval support comes from the current native renderer, never another conversation or socket', () => {
  const input = { engine: 'codex' as const, session: { sessionId: 's' }, approvalSupport: 'supported' as const };
  assert.equal(sessionCapabilities({ ...input, approvals: [{ sessionId: 'other' }] }).approve.state, 'unknown');
  assert.equal(sessionCapabilities({ ...input, approvals: [{ type: 'cc_control_request', sessionId: 's', controlRequestId: 'native' }] }).approve.state, 'supported');
  const local = sessionCapabilities({ ...input, approvalSupport: 'local', approvals: [{ sessionId: 's' }] }).approve;
  assert.equal(local.state, 'local'); assert.equal(local.blocksAction, false, 'Keep the existing native Deny path');
});
test('Grok missing details and always-only requests cannot be advertised as one-time approvals', () => {
  const input = { engine: 'grok' as const, session: { sessionId: 's', presence: 'live', activity: 'working' }, approvalSupport: 'supported' as const };
  const request = { type: 'gb_control_request', sessionId: 's', promptId: 'native', payload: { options: [{ optionId: 'once', kind: 'allow_once' }] } };
  assert.equal(sessionCapabilities({ ...input, approvals: [request] }).approve.state, 'supported');
  for (const frame of [{ ...request, detailsUnavailable: true }, { ...request, payload: {} },
    { ...request, payload: { options: [{ optionId: 'always', kind: 'allow_always' }] } }]) {
    const value = sessionCapabilities({ ...input, approvals: [frame] }).approve;
    assert.equal(value.state, 'local'); assert.equal(value.blocksAction, false); assert.match(value.nextStep, /decline/);
  }
});

test('a native-only Codex connection never substitutes another host', () => {
  for (const host of [undefined, null, '', 'managed_pty', 'unknown']) {
    assert.equal(supportsPhoneCreation('codex', host), false);
  }
  assert.equal(supportsPhoneCreation('codex', 'desktop_app'), true);
  assert.equal(supportsPhoneCreation('cc', undefined), true);
  assert.equal(supportsPhoneCreation('cursor', undefined), true);
});
