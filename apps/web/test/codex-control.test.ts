import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexControl } from '../src/codex-control.js';

const active = (turnId = 'turn-a', generationId = 'owner-a', connectionEpoch = 1) => ({ observationState: 'observing', status: 'running', activeTurnId: turnId, turnId, generationId, connectionEpoch });
test('Codex stop requires fresh native activeTurnId and never borrows another session target', () => {
  const control = new CodexControl();
  control.observe('a', { ...active(), activeTurnId: undefined });
  assert.equal(control.target('a'), undefined, 'Rollout-only running evidence is not interrupt capability');
  control.observe('a', active());
  assert.equal(control.request('a', 'request-a'), 'turn-a');
  assert.throws(() => control.request('b', 'request-b'));
  control.invalidate('a'); assert.equal(control.target('a'), undefined);
  assert.match(control.status('a'), /not confirmed/);
  control.observe('a', active()); assert.equal(control.target('a'), 'turn-a');
  control.observe('a', { ...active(), observationState: 'unavailable' });
  assert.equal(control.target('a'), undefined);
});
test('Codex accepted interrupt is not stopped; only matching terminal evidence confirms it', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'request-a');
  control.receipt('a', { requestId: 'other-request', expectedTurnId: 'turn-a', ok: true, state: 'interrupted' });
  control.receipt('a', { requestId: 'request-a', expectedTurnId: 'other-turn', ok: true, state: 'interrupted' });
  assert.equal(control.target('a'), 'turn-a');
  control.receipt('a', { requestId: 'request-a', expectedTurnId: 'turn-a', ok: true, state: 'accepted' });
  assert.match(control.status('a'), /waiting for Codex/); assert.equal(control.target('a'), 'turn-a');
  control.observe('a', { ...active(), activeTurnId: undefined, status: 'completed' });
  assert.equal(control.status('a'), 'Finished'); assert.equal(control.target('a'), undefined);
  control.receipt('a', { requestId: 'request-a', expectedTurnId: 'turn-a', ok: true, state: 'accepted' });
  assert.equal(control.status('a'), 'Finished', 'A late acceptance cannot replace the native terminal');
});
test('Codex late old-turn terminal and retired observation cannot disable the newer turn', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'old-request');
  control.observe('a', active('turn-b'));
  control.observe('a', { ...active(), activeTurnId: undefined, status: 'interrupted' });
  control.receipt('a', { requestId: 'old-request', expectedTurnId: 'turn-a', ok: true, state: 'interrupted' });
  assert.equal(control.target('a'), 'turn-b'); assert.match(control.status('a'), /^Working… Earlier Stop remains unconfirmed/);
  control.observe('a', active('turn-c', 'owner-a', 3));
  control.observe('a', active('turn-b', 'owner-a', 2));
  assert.equal(control.target('a'), 'turn-c');
  control.observe('a', active('turn-d', 'owner-b', 0));
  control.observe('a', active('turn-c', 'owner-a', 3));
  assert.equal(control.target('a'), 'turn-d');
});
test('Codex rejected and unconfirmed stops remain visible without retiring the active target', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'request-a');
  control.receipt('a', { requestId: 'request-a', expectedTurnId: 'turn-a', ok: false, state: 'rejected', error: 'turn_mismatch' });
  assert.match(control.status('a'), /Stop refused: turn_mismatch/); assert.equal(control.target('a'), 'turn-a');
  control.request('a', 'request-b'); control.unconfirmed('a', 'request-a');
  assert.match(control.status('a'), /waiting for Codex/);
  control.unconfirmed('a', 'request-b'); assert.match(control.status('a'), /not confirmed/);
  control.receipt('a', { requestId: 'request-b', expectedTurnId: 'turn-a', ok: true, state: 'accepted' });
  assert.match(control.status('a'), /not confirmed/, 'A late ACK must not reopen an expired confirmation timer');
  control.receipt('a', { requestId: 'request-b', expectedTurnId: 'turn-a', ok: true, cancelled: true, state: 'interrupted' });
  assert.equal(control.status('a'), 'Stopped'); assert.equal(control.target('a'), undefined);
});
test('Codex cannot replace an uncertain same-turn cancellation, but the next native turn can be stopped', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  assert.equal(control.pending('a'), true); assert.throws(() => control.request('a', 'again'), /already requested/);
  control.receipt('a', { requestId: 'stop-a', expectedTurnId: 'turn-a', ok: true, state: 'accepted' });
  assert.throws(() => control.request('a', 'again'), /already requested/);
  control.unconfirmed('a', 'stop-a'); assert.throws(() => control.request('a', 'again'), /already requested/);
  assert.equal(control.target('a'), 'turn-a', 'Uncertain cancellation does not erase native execution evidence');
  control.observe('a', active('turn-b')); assert.equal(control.pending('a'), false);
  assert.equal(control.request('a', 'stop-b'), 'turn-b');
  control.receipt('a', { requestId: 'stop-a', expectedTurnId: 'turn-a', ok: true, state: 'interrupted' });
  assert.equal(control.target('a'), 'turn-b'); assert.equal(control.pending('a'), true);
});
test('Codex native failure after Stop remains failure across duplicate terminals and late receipts', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  control.observe('a', { ...active(), activeTurnId: undefined, status: 'failed' });
  assert.equal(control.status('a'), 'Codex stopped with an error'); assert.equal(control.pending('a'), false);
  control.observe('a', { ...active(), activeTurnId: undefined, status: 'completed' });
  control.observe('a', active());
  control.receipt('a', { requestId: 'stop-a', expectedTurnId: 'turn-a', ok: true, state: 'finished' });
  assert.equal(control.status('a'), 'Codex stopped with an error');
});
test('Codex reconnect preserves an uncertain exact target and retired turns cannot replace newer work', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  control.invalidate('a'); control.observe('a', active('turn-a', 'owner-b', 2));
  assert.equal(control.pending('a'), true); assert.throws(() => control.request('a', 'retry'), /already requested/);
  control.observe('a', active('turn-b', 'owner-b', 2));
  control.observe('a', active('turn-a', 'owner-b', 2));
  assert.equal(control.target('a'), 'turn-b'); assert.equal(control.pending('a'), false);
});
test('Codex owner replacement into a new turn cannot be overwritten by the previous target', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  control.invalidate('a'); control.observe('a', active('turn-b', 'owner-b', 0));
  control.observe('a', active('turn-a', 'owner-b', 0));
  assert.equal(control.target('a'), 'turn-b'); assert.equal(control.pending('a'), false);
});
test('Codex bounded generation tracking keeps uncertain cancellations instead of discarding their fences', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  for (let epoch = 2; epoch <= 260; epoch++) control.observe('a', active('turn-a', 'owner-a', epoch));
  assert.equal(control.pending('a'), true); assert.equal(control.target('a'), undefined); assert.match(control.status('a'), /limit/);
  assert.throws(() => control.request('a', 'retry'));
});
test('Codex native new turn preserves each superseded uncertain Stop before a new cancellation and after its result', () => {
  for (const phase of ['sending', 'accepted', 'unconfirmed']) {
    const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
    if (phase === 'accepted') control.receipt('a', { requestId: 'stop-a', expectedTurnId: 'turn-a', ok: true, state: 'accepted' });
    if (phase === 'unconfirmed') control.unconfirmed('a', 'stop-a');
    control.observe('a', active('turn-b'));
    assert.equal(control.pending('a'), false, phase); assert.equal(control.target('a'), 'turn-b', phase);
    assert.match(control.status('a'), /Earlier Stop remains unconfirmed; check this conversation on your computer/);
    assert.throws(() => control.request('a', 'stop-a'), /remains unconfirmed/);
    assert.equal(control.request('a', 'stop-b'), 'turn-b');
    control.receipt('a', { requestId: 'stop-a', expectedTurnId: 'turn-a', ok: true, state: 'interrupted' });
    control.unconfirmed('a', 'stop-a'); control.observe('a', active());
    assert.equal(control.pending('a'), true); assert.equal(control.target('a'), 'turn-b');
    assert.match(control.status('a'), /^Stop requested;.*Earlier Stop remains unconfirmed/);
    control.observe('a', { ...active('turn-b'), status: 'completed', activeTurnId: undefined });
    assert.equal(control.pending('a'), false); assert.match(control.status('a'), /^Finished Earlier Stop remains unconfirmed/);
    assert.doesNotMatch(control.status('other'), /Earlier/);
    control.clear(); assert.equal(control.status('a'), '');
  }
});
test('Codex generation or unavailable observation cannot archive uncertainty without a current native new turn', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a'); control.invalidate('a');
  control.observe('a', { generationId: 'owner-b', connectionEpoch: 0, observationState: 'observing', status: 'idle' });
  assert.equal(control.pending('a'), true); assert.equal(control.target('a'), undefined); assert.doesNotMatch(control.status('a'), /Earlier/);
  control.observe('a', { ...active('turn-b', 'owner-b', 0), observationState: 'unavailable' });
  assert.equal(control.pending('a'), true); assert.equal(control.target('a'), undefined); assert.doesNotMatch(control.status('a'), /Earlier/);
  control.observe('a', active('turn-a', 'owner-b', 0));
  assert.throws(() => control.request('a', 'retry'), /already requested/);
  control.observe('a', active('turn-b', 'owner-b', 0));
  assert.equal(control.pending('a'), false); assert.equal(control.target('a'), 'turn-b'); assert.match(control.status('a'), /Earlier/);
});
test('Codex active native target without the optional turnId still has an exact new-turn identity', () => {
  const control = new CodexControl(); control.observe('a', active()); control.request('a', 'stop-a');
  control.observe('a', { ...active('turn-b'), turnId: undefined });
  assert.equal(control.target('a'), 'turn-b'); assert.equal(control.pending('a'), false);
  assert.match(control.status('a'), /Earlier Stop remains unconfirmed/); assert.equal(control.request('a', 'stop-b'), 'turn-b');
});
test('Codex uncertain Stop archive reaches a hard limit without evicting unknown operations or allowing another Stop', () => {
  const control = new CodexControl(); control.observe('a', active('turn-0'));
  for (let i = 0; i < 256; i++) {
    control.request('a', `stop-${i}`); control.observe('a', active(`turn-${i + 1}`));
  }
  assert.equal(control.target('a'), 'turn-256'); assert.match(control.status('a'), /Earlier/);
  control.request('a', 'stop-256'); control.observe('a', active('turn-257'));
  assert.equal(control.target('a'), undefined); assert.equal(control.pending('a'), true);
  assert.match(control.status('a'), /limit.*Earlier Stop remains unconfirmed/);
  assert.throws(() => control.request('a', 'retry'));
  control.observe('a', active('turn-258')); assert.equal(control.target('a'), undefined);
});
