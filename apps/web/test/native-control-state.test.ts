import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeControlState, type NativeControlIdentity } from '../src/native-control-state.js';
import { createGrokAcpClient } from '../../../packages/bridge/cc-bridge/src/engine/grok/acp-client.js';
import { translateChildEvent } from '../../../packages/bridge/cc-bridge/src/stream-translate.js';
import type { CursorProtectedEvent } from '../../../packages/bridge/cc-bridge/src/cursor/acp-events.js';
import type { Frame } from '../src/crypto.js';
import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeNotificationTracker } from '../../../packages/bridge/cc-bridge/src/claude-notification-tracker.js';

const identity = (engine: NativeControlIdentity['engine'] = 'grok', sessionId = 'session', sourceDeviceId = 'computer'): NativeControlIdentity => ({ engine, sessionId, sourceDeviceId });
const setup = (target = identity()) => { const state = new NativeControlState(); state.connectionChanged('connection-a'); return { state, target }; };
const grok = (kind: string, payload: Frame, sessionId = 'session'): Frame => ({ type: 'gb_event', sessionId, kind, payload });
const cursor = (event: CursorProtectedEvent): Frame => ({ type: 'cursor_event', sessionId: event.sessionId, kind: event.kind, payload: event });
const working = (intent = 'turn-a') => grok('activity_status', { active: true, requestId: intent });
const outcome = (value: string, intent = 'turn-a') => grok('activity_status', { active: false, outcome: value, requestId: intent });

test('Grok real ACP prompt-result mapping distinguishes cancellation, normal completion and failure after Stop', async () => {
  for (const [reason, expected] of [['cancelled', 'stopped'], ['end_turn', 'finished'], ['error', 'failed']] as const) {
    const { state, target } = setup(); let receive: (value: unknown) => void = () => {}; const sent: Frame[] = [];
    const client = createGrokAcpClient({ onMessage: cb => { receive = cb; }, send: value => { sent.push(value as Frame); } });
    client.onFrame(frame => state.observe('connection-a', target, frame));
    state.trackSend('connection-a', target, 'turn-a');
    const flight = client.sessionPrompt('session', 'Synthetic prompt', 'turn-a');
    receive({ method: 'session/update', params: { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic output' } } } });
    state.requestStop('connection-a', target, 'cancel-request');
    state.observe('connection-a', target, grok('send_receipt', { requestId: 'cancel-request', ok: true }));
    assert.equal(state.view(target).stopState, 'requested', 'A cancel receipt is not native termination');
    const prompt = sent.find(frame => frame.method === 'session/prompt')!;
    receive({ id: prompt.id, result: { stopReason: reason } }); await flight;
    assert.equal(state.view(target).stopState, expected);
    assert.equal(state.view(target).stopPending, false);
    assert.notEqual(state.view(target).text, reason === 'cancelled' ? 'Finished' : 'Stopped');
  }
});
test('Grok unknown cancel, late receipt and anonymous terminal never become stopped', () => {
  const { state, target } = setup(); state.observe('connection-a', target, working()); state.requestStop('connection-a', target, 'cancel');
  state.observe('connection-a', target, grok('send_receipt', { requestId: 'cancel', ok: false, error: 'cancel_failed' }));
  state.observe('connection-a', target, grok('cancelled', {}));
  state.observe('connection-a', target, grok('send_receipt', { requestId: 'cancel', ok: true }));
  assert.equal(state.view(target).stopState, 'unconfirmed');
  assert.throws(() => state.requestStop('connection-a', target, 'duplicate'), /already requested/);
  state.observe('connection-a', target, outcome('cancelled'));
  assert.equal(state.view(target).stopState, 'stopped');
});
test('Cursor cancel_result acknowledges a request; only the matching native delivery reason settles it', () => {
  for (const [stopReason, expected] of [['cancelled', 'stopped'], ['end_turn', 'finished'], ['error', 'failed'], ['refusal', 'failed']] as const) {
    const { state, target } = setup(identity('cursor'));
    state.observe('connection-a', target, cursor({ v: 1, kind: 'content', sessionId: 'session', intentId: 'turn-a', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } } }));
    state.requestStop('connection-a', target, 'stop-a');
    state.observe('connection-a', target, { type: 'cursor_event', sessionId: 'session', kind: 'cancel_result', payload: { requestId: 'stop-a', ok: true, requested: true } });
    state.observe('connection-a', target, cursor({ v: 1, kind: 'activity', sessionId: 'session', state: 'completed' }));
    assert.equal(state.view(target).stopState, 'requested');
    state.observe('connection-a', target, cursor({ v: 1, kind: 'delivery', sessionId: 'session', intentId: 'turn-a', state: 'completed', stopReason }));
    assert.equal(state.view(target).stopState, expected);
  }
});
test('CC PTY idle is not stopped; actual result translation must carry the native tracker identity', () => {
  for (const [subtype, expected] of [['success', 'finished'], ['error_during_execution', 'failed']] as const) {
    const { state, target } = setup(identity('cc'));
    const cc = (kind: string, payload: Frame): Frame => ({ type: 'cc_event', sessionId: 'session', kind, payload });
    state.observe('connection-a', target, cc('term_turn', { running: true, turnId: 'native-user-uuid', requestId: 'turn-a' }));
    state.requestStop('connection-a', target, 'ctrl-c');
    state.observe('connection-a', target, cc('send_receipt', { requestId: 'ctrl-c', ok: true }));
    state.observe('connection-a', target, cc('term_turn', { running: false }));
    assert.equal(state.view(target).stopState, 'requested');
    const result = translateChildEvent({ type: 'result', subtype, uuid: 'native-result' }).find(frame => frame.type === 'event' && frame.kind === 'term_turn');
    assert.ok(result && result.type === 'event');
    state.observe('connection-a', target, cc('term_turn', { ...result.payload, requestId: 'turn-a', turnId: 'native-user-uuid' }));
    assert.equal(state.view(target).stopState, expected); assert.notEqual(state.view(target).text, 'Stopped');
  }
});
test('CC Stop captures the native UUID separately and settles only its exact native interruption proof', () => {
  const cc = (payload: Frame): Frame => ({ type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload });
  for (const wrong of ['turn', 'stop', 'intent', 'event', 'message', 'none'] as const) {
    const { state, target } = setup(identity('cc'));
    state.observe('connection-a', target, cc({ running: true, requestId: 'send-a', turnId: 'native-a' }));
    assert.equal(state.view(target).nativeTurnId, 'native-a');
    state.requestStop('connection-a', target, 'stop-a');
    state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'interrupt_receipt',
      payload: { requestId: 'stop-a', turnId: 'native-b', termId: 'term', ok: true, accepted: true } });
    assert.equal(state.view(target).stopState, 'sending');
    state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'interrupt_receipt',
      payload: { requestId: 'stop-a', turnId: 'native-a', termId: 'term', ok: true, accepted: true } });
    assert.equal(state.view(target).stopState, 'requested');
    const proof: Frame = { running: false, outcome: 'interrupted', requestId: 'send-a', turnId: 'native-a',
      stopRequestId: 'stop-a', eventId: 'interrupt-marker', interruptedMessageId: 'msg_assistant_a' };
    if (wrong === 'turn') proof.turnId = 'native-b';
    if (wrong === 'stop') proof.stopRequestId = 'stop-b';
    if (wrong === 'intent') proof.requestId = 'send-b';
    if (wrong === 'event') delete proof.eventId;
    if (wrong === 'message') delete proof.interruptedMessageId;
    state.observe('connection-a', target, cc(proof));
    assert.equal(state.view(target).stopState, wrong === 'none' ? 'stopped' : 'requested', wrong);
    assert.equal(state.view(target).nativeTurnId, wrong === 'none' ? undefined : 'native-a', wrong);
    if (wrong === 'none') {
      state.observe('connection-a', target, cc({ running: true, requestId: 'send-b', turnId: 'native-b' }));
      assert.equal(state.view(target).nativeTurnId, 'native-b');
      assert.equal(state.view(target).stopPending, false);
    }
  }
});

test('CC native cancellation target is unavailable after connection loss until fresh native activity', () => {
  const { state, target } = setup(identity('cc'));
  const running: Frame = { type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: true, requestId: 'send-a', turnId: 'native-a' } };
  state.observe('connection-a', target, running);
  assert.equal(state.view(target).nativeTurnId, 'native-a');
  state.connectionChanged('connection-b');
  assert.equal(state.view(target).nativeTurnId, undefined);
  state.observe('connection-a', target, running);
  assert.equal(state.view(target).nativeTurnId, undefined);
  state.observe('connection-b', target, running);
  assert.equal(state.view(target).nativeTurnId, 'native-a');
});
test('an unbound CC cancellation stays unconfirmed when a later turn has native evidence', () => {
  const { state, target } = setup(identity('cc'));
  state.requestStop('connection-a', target, 'ctrl-c'); state.unconfirmed('connection-a', target, 'ctrl-c');
  state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: true, requestId: 'later', turnId: 'native-user' } });
  state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: false, outcome: 'completed', requestId: 'later', turnId: 'native-user' } });
  assert.equal(state.view(target).stopState, 'unconfirmed'); assert.match(state.view(target).text, /not confirmed/);
});
test('a new explicit CC send unlocks Stop only after the real tracker binds its native user UUID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-stop-correlation-')), file = join(directory, 'synthetic.jsonl');
  const { state, target } = setup(identity('cc')); const frames: Frame[] = [];
  const tracker = createClaudeNotificationTracker({ findFile: async () => file, emit: frame => { frames.push(frame); state.observe('connection-a', target, frame); }, pollMs: 60_000 });
  try {
    await writeFile(file, '');
    state.requestStop('connection-a', target, 'old-stop'); state.unconfirmed('connection-a', target, 'old-stop');
    state.trackSend('connection-a', target, 'new-send'); await tracker.prepare('session', 'new-send', 'Synthetic next message');
    assert.equal(state.view(target).stopBlocked, true, 'Submitting alone cannot prove a new native round');
    await appendFile(file, JSON.stringify({ type: 'user', uuid: 'native-new-user', timestamp: new Date().toISOString(), message: { content: 'Synthetic next message' } }) + '\n');
    await tracker.refresh('session');
    assert.equal(frames[0]?.payload && (frames[0].payload as Frame).turnId, 'native-new-user');
    assert.equal(state.view(target).target, 'new-send'); assert.equal(state.view(target).stopBlocked, false);
    assert.equal(state.view(target).previousUnconfirmedStops, 1); assert.match(state.view(target).text, /Earlier Stop remains unconfirmed/);
    assert.throws(() => state.requestStop('connection-a', target, 'old-stop'), /remains unconfirmed/);
    state.requestStop('connection-a', target, 'new-stop');
    state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'send_receipt', payload: { requestId: 'old-stop', ok: true } });
    assert.equal(state.view(target).stopState, 'sending'); assert.equal(state.view(target).target, 'new-send');
    assert.equal(state.view(target).previousUnconfirmedStops, 1);
  } finally { tracker.stop(); await rm(directory, { recursive: true, force: true }); }
});
test('CC unbound Stop rejects missing native UUID, pre-Stop sends, unmatched requests and stale connection evidence', () => {
  const cc = (requestId: string, turnId?: unknown): Frame => ({ type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: true, requestId, ...(turnId !== undefined ? { turnId } : {}) } });
  for (const shape of ['before', 'missing', 'empty', 'malformed', 'unmatched', 'reconnect', 'old-token', 'old-terminal'] as const) {
    const { state, target } = setup(identity('cc'));
    if (shape === 'before') state.trackSend('connection-a', target, 'new');
    state.requestStop('connection-a', target, 'old-stop'); state.unconfirmed('connection-a', target, 'old-stop');
    state.trackSend('connection-a', target, 'new');
    if (shape === 'reconnect' || shape === 'old-token') state.connectionChanged('connection-b');
    if (shape === 'old-terminal') state.observe('connection-a', target, { ...cc('new'), payload: { running: false, outcome: 'completed', requestId: 'new', turnId: 'native-new' } });
    const turnId = shape === 'missing' ? undefined : shape === 'empty' ? '' : shape === 'malformed' ? 'invalid\n' : 'native-new';
    state.observe(shape === 'reconnect' ? 'connection-b' : 'connection-a', target, cc(shape === 'unmatched' ? 'other' : 'new', turnId));
    assert.equal(state.view(target).stopBlocked, true, shape); assert.equal(state.view(target).stopState, 'unconfirmed', shape);
    assert.equal(state.view(target).previousUnconfirmedStops, undefined, shape);
  }
});
test('CC uncertain Stop archive is bounded without silently enabling a new cancellation at capacity', () => {
  const state = new NativeControlState({ sessions: 1, intentsPerSession: 2 }), target = identity('cc'); state.connectionChanged('c');
  const running = (requestId: string): Frame => ({ type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { requestId, turnId: `native-${requestId}`, running: true } });
  state.requestStop('c', target, 'stop-a'); state.trackSend('c', target, 'send-a'); state.observe('c', target, running('send-a'));
  assert.equal(state.view(target).previousUnconfirmedStops, 1);
  state.connectionChanged('d'); state.requestStop('d', target, 'stop-b'); state.trackSend('d', target, 'send-b');
  state.observe('d', target, running('send-b'));
  assert.equal(state.view(target).previousUnconfirmedStops, 1); assert.equal(state.view(target).stopBlocked, true);
  assert.equal(state.view(target).stopState, 'unconfirmed'); assert.throws(() => state.requestStop('d', target, 'retry'), /limit/);
});
test('CC needs a native user UUID to advertise a running turn, even without a previous cancellation', () => {
  const { state, target } = setup(identity('cc'));
  state.observe('connection-a', target, { type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: true, requestId: 'request-only' } });
  assert.equal(state.view(target).target, undefined); assert.equal(state.view(target).execution, undefined);
});
test('each engine retains the unknown result of a targeted Stop superseded by a native new turn', () => {
  for (const engine of ['cc', 'cursor', 'grok'] as const) {
    const { state, target } = setup(identity(engine));
    const start = (requestId: string): Frame => engine === 'grok' ? working(requestId) : engine === 'cursor'
      ? cursor({ v: 1, kind: 'activity', sessionId: 'session', state: 'working', intentId: requestId })
      : { type: 'cc_event', sessionId: 'session', kind: 'term_turn', payload: { running: true, requestId, turnId: `native-${requestId}` } };
    state.observe('connection-a', target, start('turn-a')); state.requestStop('connection-a', target, 'stop-a');
    state.unconfirmed('connection-a', target, 'stop-a'); state.trackSend('connection-a', target, 'turn-b');
    assert.equal(state.view(target).stopBlocked, true);
    state.observe('connection-a', target, start('turn-b'));
    assert.equal(state.view(target).target, 'turn-b', engine); assert.equal(state.view(target).stopBlocked, false, engine);
    assert.equal(state.view(target).previousUnconfirmedStops, 1, engine); assert.match(state.view(target).text, /Earlier Stop remains unconfirmed/);
    state.requestStop('connection-a', target, 'stop-b'); state.observe('connection-a', target, start('turn-a'));
    state.observe('connection-a', target, { type: engine === 'grok' ? 'gb_event' : engine === 'cursor' ? 'cursor_event' : 'cc_event', sessionId: 'session', kind: engine === 'cursor' ? 'cancel_result' : 'send_receipt', payload: { requestId: 'stop-a', ok: true } });
    assert.equal(state.view(target).target, 'turn-b', engine); assert.equal(state.view(target).stopState, 'sending', engine);
    assert.equal(state.view(target).previousUnconfirmedStops, 1, engine);
  }
});
test('sending a queued message cannot retarget a pending Stop, while a native new turn releases the old target', () => {
  const { state, target } = setup(); state.observe('connection-a', target, working()); state.requestStop('connection-a', target, 'cancel-a');
  state.trackSend('connection-a', target, 'turn-b');
  assert.equal(state.view(target).target, 'turn-a'); assert.equal(state.view(target).stopBlocked, true);
  state.observe('connection-a', target, outcome('completed', 'turn-b'));
  assert.equal(state.view(target).target, 'turn-a', 'A queued turn cannot end the currently observed target');
  state.observe('connection-a', target, working('turn-b'));
  assert.equal(state.view(target).stopState, undefined); assert.equal(state.view(target).stopBlocked, false);
  state.requestStop('connection-a', target, 'cancel-b');
  state.observe('connection-a', target, outcome('cancelled', 'turn-a'));
  state.observe('connection-a', target, working('turn-a'));
  state.observe('connection-a', target, grok('send_receipt', { requestId: 'cancel-a', ok: false }));
  assert.equal(state.view(target).target, 'turn-b'); assert.equal(state.view(target).stopState, 'sending');
});
test('native terminal is monotonic against duplicate terminal, stale working and late cancel receipts', () => {
  const { state, target } = setup(); state.observe('connection-a', target, working()); state.requestStop('connection-a', target, 'cancel');
  state.observe('connection-a', target, outcome('failed'));
  state.observe('connection-a', target, outcome('completed'));
  state.observe('connection-a', target, working());
  state.observe('connection-a', target, grok('send_receipt', { requestId: 'cancel', ok: true }));
  assert.equal(state.view(target).stopState, 'failed'); assert.equal(state.view(target).target, undefined);
});
test('late events and timeouts cannot cross connection, source computer, engine or conversation identity', () => {
  const { state, target } = setup(); state.observe('connection-a', target, working()); state.requestStop('connection-a', target, 'cancel');
  state.connectionChanged('connection-b');
  state.observe('connection-a', target, outcome('cancelled')); state.unconfirmed('connection-a', target, 'cancel');
  assert.equal(state.view(target).stopState, 'unconfirmed');
  for (const other of [identity('grok', 'other'), identity('grok', 'session', 'other-computer'), identity('cc')]) {
    state.observe('connection-b', other, outcome('cancelled'));
    assert.equal(state.view(other).stopState, undefined);
  }
  state.observe('connection-b', target, { ...outcome('cancelled'), sourceDeviceId: 'other-computer' });
  assert.equal(state.view(target).stopState, 'unconfirmed');
  state.observe('connection-b', target, outcome('cancelled'));
  assert.equal(state.view(target).stopState, 'stopped');
});
test('exact locally registered fast answers need no invented working state and do not confirm an untargeted Stop', () => {
  const { state, target } = setup(); state.trackSend('connection-a', target, 'fast');
  assert.equal(state.view(target).execution, undefined);
  state.requestStop('connection-a', target, 'cancel');
  state.observe('connection-a', target, outcome('cancelled', 'fast'));
  assert.equal(state.view(target).execution, 'stopped'); assert.equal(state.view(target).stopState, 'unconfirmed');
  state.trackSend('connection-a', target, 'next'); state.observe('connection-a', target, outcome('completed', 'next'));
  assert.equal(state.view(target).execution, 'finished'); assert.equal(state.view(target).stopState, undefined); assert.equal(state.view(target).stopBlocked, false);
});
test('tracking limits retain uncertain operations and old-target fences instead of enabling a duplicate cancellation', () => {
  const state = new NativeControlState({ sessions: 1, intentsPerSession: 2 }), target = identity(); state.connectionChanged('c');
  state.observe('c', target, working()); state.requestStop('c', target, 'cancel');
  state.trackSend('c', target, 'queued-b'); state.trackSend('c', target, 'queued-c'); state.trackSend('c', target, 'queued-d');
  assert.equal(state.view(target).stopState, 'unconfirmed'); assert.equal(state.view(target).stopBlocked, true);
  assert.throws(() => state.requestStop('c', target, 'retry'), /limit/);
  state.observe('c', target, outcome('completed'));
  assert.equal(state.view(target).stopState, 'unconfirmed');
  assert.equal(state.view(identity('grok', 'second')).stopBlocked, true);
  assert.throws(() => state.requestStop('c', identity('grok', 'second'), 'new'), /limit/);
  state.connectionChanged('new'); assert.equal(state.view(target).stopBlocked, true);
});
