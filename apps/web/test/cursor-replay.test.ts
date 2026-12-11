import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CursorReplayLimitError, CursorReplayWindow } from '../src/cursor-replay.js';

const scope = ['https://synthetic.invalid', 'account', 'web', 'cursor', 'bridge'];
const epoch = randomUUID();
function event(sequence: number, extra = {}) {
  return { type: 'cursor_event', sessionId: 'session', eventId: randomUUID(), cursorStreamEpoch: epoch, cursorStreamSequence: sequence, ...extra };
}
test('native replay watermarks are scoped to account, engine, bridge, session and stream epoch', () => {
  const window = new CursorReplayWindow(); const original = event(2);
  assert.equal(window.accept(scope, original), true);
  assert.equal(window.accept(scope, { ...original, e2eSequence: 999 }), false);
  assert.equal(window.accept(scope, event(1)), false);
  assert.equal(window.accept(scope, event(3)), true);
  for (let index = 0; index < scope.length; index++) {
    const other = [...scope]; other[index] += '-other';
    assert.equal(window.accept(other, original), true);
  }
  assert.equal(window.accept(scope, { ...original, sessionId: 'other-session' }), true);
  const nextEpoch = randomUUID();
  assert.equal(window.accept(scope, event(1, { cursorStreamEpoch: nextEpoch })), true);
  assert.equal(window.accept(scope, event(999)), false, 'A retired native epoch must not return even with a higher sequence');
  assert.equal(window.accept(scope, event(2, { cursorStreamEpoch: nextEpoch })), true);
});
test('fresh history events and snapshots pass while partial or malformed identities consume no native sequence', () => {
  const window = new CursorReplayWindow();
  assert.equal(window.accept(scope, event(1)), true);
  assert.equal(window.accept(scope, event(2, { kind: 'history_reconcile', payload: { requestIds: ['new-read'], events: [] } })), true);
  assert.equal(window.accept(scope, { type: 'cursor_snapshot', sessions: [] }), true);
  assert.equal(window.accept(scope, { type: 'cursor_event', sessionId: 'session' }), true);
  for (const bad of [{ eventId: undefined }, { eventId: 'not-an-event' }, { cursorStreamEpoch: '' }, { cursorStreamSequence: 0 }, { cursorStreamSequence: 1.5 }, { sessionId: '' }]) {
    assert.throws(() => window.accept(scope, event(3, bad)), /Invalid Cursor event identity/);
  }
  assert.equal(window.accept(scope, event(3)), true);
});
test('bounded native replay state fails closed without evicting retained views and clears only with workspace reset', () => {
  const window = new CursorReplayWindow(1, 1);
  assert.equal(window.accept(scope, event(1)), true);
  assert.throws(() => window.accept(scope, event(1, { sessionId: 'other' })), error =>
    error instanceof CursorReplayLimitError && error.message.includes('Close and reopen this page'));
  assert.equal(window.accept(scope, event(1)), false);
  const second = randomUUID();
  assert.equal(window.accept(scope, event(1, { cursorStreamEpoch: second })), true);
  assert.throws(() => window.accept(scope, event(1, { cursorStreamEpoch: randomUUID() })), /Close and reopen this page/);
  assert.equal(window.accept(scope, event(999)), false);
  window.clear(); assert.equal(window.accept(scope, event(1)), true);
});
