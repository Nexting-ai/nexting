import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexLiveProjection } from '../src/codex-live.js';
import { createCodexAdapter } from '../../../packages/bridge/cc-bridge/src/engine/codex-adapter.js';
import { createAsyncQuestionStore } from '../../../packages/bridge/cc-bridge/src/engine/codex-async-questions.js';
import { reasoningSummaryFrame } from '../../../packages/bridge/cc-bridge/src/engine/codex-reasoning-summary.js';

const event = (kind: string, payload: Record<string, unknown>) => ({ type: 'cc_event', sessionId: 'synthetic', kind, payload });

test('Actual Codex adapter cumulative deltas and completion trio produce one native UUID bubble', t => {
  // Translation only: no engine startup, account follower, disk-backed store,
  // credential lookup, process command or network call is used.
  const adapter = createCodexAdapter({ asyncQuestionStore: createAsyncQuestionStore() });
  t.after(() => adapter.dispose?.());
  const io = { write() {} }; const projection = new CodexLiveProjection();
  const translate = (method: string, params: Record<string, unknown>) => {
    const frames = adapter.translate({ method, params }, io);
    for (const frame of frames) if (frame.type === 'event') projection.apply(event(frame.kind, frame.payload as Record<string, unknown>));
    return frames;
  };
  translate('turn/started', { turn: { id: 'turn-a' } });
  translate('item/agentMessage/delta', { turnId: 'turn-a', itemId: 'answer-a', delta: 'He' });
  assert.equal(projection.messages[0].text, 'He');
  translate('item/agentMessage/delta', { turnId: 'turn-a', itemId: 'answer-a', delta: 'llo' });
  assert.equal(projection.messages[0].text, 'Hello');
  const final = translate('item/completed', { turnId: 'turn-a', item: { id: 'answer-a', type: 'agentMessage', text: 'Hello' } });
  assert.ok(final.some(frame => frame.type === 'event' && frame.kind === 'stream_text_delta'));
  assert.ok(final.some(frame => frame.type === 'event' && frame.kind === 'assistant'));
  assert.ok(final.some(frame => frame.type === 'event' && frame.kind === 'transcript_append'));
  assert.deepEqual(projection.messages, [{ id: 'answer-a', role: 'assistant', text: 'Hello' }]);
  translate('turn/started', { turn: { id: 'turn-b' } });
  translate('item/agentMessage/delta', { turnId: 'turn-b', itemId: 'answer-b', delta: 'Hello' });
  translate('item/completed', { turnId: 'turn-b', item: { id: 'answer-b', type: 'agentMessage', text: 'Hello' } });
  assert.deepEqual(projection.messages.map(item => item.id), ['answer-a', 'answer-b'], 'Equal text in distinct native items must remain separate');
});

test('Codex keyed items interleave safely and refresh preserves canonical UUID correlation', () => {
  const projection = new CodexLiveProjection();
  projection.apply(event('stream_text_delta', { turnId: 't', itemId: 'a', text: 'A', replace: true }));
  projection.apply(event('stream_text_delta', { turnId: 't', itemId: 'b', text: 'B', replace: true }));
  projection.apply(event('stream_text_delta', { turnId: 't', itemId: 'a', text: 'A grows', replace: true }));
  assert.deepEqual(projection.messages.map(item => item.text), ['A grows', 'B']);
  projection.replaceHistory([{ kind: 'assistant_text', uuid: 'a', text: 'A grows' }, { kind: 'assistant_text', uuid: 'b', text: 'B' }]);
  projection.apply(event('stream_text_delta', { turnId: 't', itemId: 'a', text: 'A grows further', replace: true }));
  projection.apply(event('assistant', { uuid: 'a', index: 0, text: 'A grows further' }));
  assert.deepEqual(projection.messages, [{ id: 'a', role: 'assistant', text: 'A grows further' }, { id: 'b', role: 'assistant', text: 'B' }]);
});

test('Codex legacy deltas finalize into the native UUID and turn boundaries separate streams', () => {
  const projection = new CodexLiveProjection();
  projection.apply(event('stream_text_delta', { text: 'Hello' })); projection.apply(event('stream_text_delta', { text: ' world' }));
  projection.apply(event('assistant', { uuid: 'native-first', index: 0, text: 'Hello world' }));
  projection.apply(event('transcript_append', { entries: [{ kind: 'assistant_text', text: 'Hello world' }] }));
  projection.apply(event('stream_text_delta', { text: 'other' })); projection.apply(event('term_turn', { running: false, outcome: 'cancelled' }));
  projection.apply(event('stream_text_delta', { text: 'later' }));
  assert.equal(projection.messages.length, 3);
  assert.deepEqual(projection.messages[0], { id: 'native-first', role: 'assistant', text: 'Hello world' });
  assert.deepEqual(projection.messages.slice(1).map(item => item.text), ['other', 'later']);
});

test('Codex indexed transcript pages preserve absolute fallback positions and official summaries replace', () => {
  const projection = new CodexLiveProjection();
  projection.apply(event('transcript_append', { startIndex: 40, entries: [{ kind: 'user_text', text: 'Question' }, { kind: 'assistant_text', uuid: 'answer', text: 'Answer' }] }));
  projection.apply(event('transcript_append', { startIndex: 40, entries: [{ kind: 'user_text', text: 'Question' }, { kind: 'assistant_text', uuid: 'answer', text: 'Answer updated' }] }));
  const first = reasoningSummaryFrame({ itemId: 'reasoning', summaryIndex: 0, text: 'Checking' }, true);
  projection.apply(event(first.kind, first.payload));
  const final = reasoningSummaryFrame({ itemId: 'reasoning', summaryIndex: 0, text: 'Checking finished' }, false);
  projection.apply(event(final.kind, final.payload));
  assert.deepEqual(projection.messages, [
    { id: 'history:40', role: 'user', text: 'Question' }, { id: 'answer', role: 'assistant', text: 'Answer updated' },
    { id: 'reasoning:0', role: 'thought', text: 'Checking finished' },
  ]);
  assert.equal(projection.apply(event('send_receipt', { ok: true })), false);
  assert.equal(projection.apply({ type: 'cc_control_request', sessionId: 'synthetic', input: {} }), false);
});

test('Codex tool updates stay in the projection when later assistant snapshots arrive', () => {
  const projection = new CodexLiveProjection();
  projection.apply(event('tool_use', { id: 'tool-native', name: 'Read', input: { path: '/synthetic' } }));
  projection.apply(event('tool_result', { tool_use_id: 'tool-native', content: 'Synthetic result' }));
  projection.apply(event('tool_result', { tool_use_id: 'tool-native', content: 'Synthetic result' }));
  projection.apply(event('stream_text_delta', { turnId: 'turn', itemId: 'answer', text: 'Done', replace: true }));
  assert.equal(projection.messages.length, 2);
  assert.equal(projection.messages[0].id, 'tool-native');
  assert.equal(projection.messages[0].text.split('Synthetic result').length - 1, 1);
  assert.deepEqual(projection.messages[1], { id: 'answer', role: 'assistant', text: 'Done' });
});
