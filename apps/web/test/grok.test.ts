import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { GrokProjection } from '../src/grok.js';
import { grokDiskFollowFrames, freshGrokDiskFollowState, grokLiveMediaFrames } from '../../../packages/bridge/cc-bridge/src/engine/grok/disk-follow.js';
import { extractGrokUpdatesTurns } from '../../../packages/bridge/cc-bridge/src/engine/grok/history-record.js';

const line = (sessionUpdate: string, value: Record<string, unknown>) => JSON.stringify({ method: 'session/update', params: { sessionId: 'synthetic-session', update: { sessionUpdate, ...value } } }) + '\n';
const chunk = (kind: string, text: string) => line(kind, { content: { type: 'text', text } });
const event = (kind: string, payload: Record<string, unknown>) => ({ type: 'gb_event', sessionId: 'synthetic-session', kind, payload });
const role = (kind: string) => ({ text: 'assistant', tool_call: 'tool' } as Record<string, string>)[kind] ?? kind;

test('Grok live projection follows native disk IDs, stream roles and tool snapshots', () => {
  const raw = chunk('user_message_chunk', 'Question') + chunk('agent_thought_chunk', 'Think ') + chunk('agent_thought_chunk', 'carefully')
    + chunk('agent_message_chunk', 'First ') + chunk('agent_message_chunk', 'answer')
    + line('tool_call', { toolCallId: 'read:1', title: 'Read settings', kind: 'read' })
    + line('tool_call_update', { toolCallId: 'read:1', content: [{ type: 'content', content: { type: 'text', text: 'safe result' } }] })
    + chunk('agent_message_chunk', 'Final answer') + line('plan', { text: '1. Check\n2. Finish' });
  const native = grokDiskFollowFrames({ ...freshGrokDiskFollowState(), epoch: 'native-epoch' }, raw, 'updates', 'synthetic-session').frames;
  const projection = new GrokProjection();
  for (const frame of native) assert.equal(projection.apply(frame), true);
  const canonical = extractGrokUpdatesTurns(raw, { epoch: 'native-epoch' }).map(turn => ({ id: turn.id, role: role(turn.kind), text: turn.text }));
  assert.deepEqual(projection.messages, canonical);
  assert.equal(projection.messages.filter(message => message.role === 'tool').length, 1);
  assert.match(projection.messages.find(message => message.role === 'tool')!.text, /safe result/);
});

test('Grok history watermark and line aliases make full gap replay idempotent', () => {
  const raw = chunk('user_message_chunk', 'Question') + chunk('agent_message_chunk', 'First ') + chunk('agent_message_chunk', 'answer');
  const state = { ...freshGrokDiskFollowState(), epoch: 'native-epoch' };
  const native = grokDiskFollowFrames(state, raw, 'updates', 'synthetic-session').frames;
  const turns = extractGrokUpdatesTurns(raw, { epoch: 'native-epoch' });
  const projection = new GrokProjection();
  projection.apply(event('history_snapshot', { outcome: 'ready', turns, source: { epoch: 'native-epoch', revision: Buffer.byteLength(raw) } }));
  const expected = structuredClone(projection.messages);
  for (const frame of native) projection.apply(frame);
  for (const turn of turns) projection.apply(event(turn.kind, { id: turn.id, text: turn.text, content: { text: turn.text } }));
  assert.deepEqual(projection.messages, expected, 'Already covered individual lines and canonical gap turns must not append twice');
  const more = grokDiskFollowFrames(state, chunk('agent_message_chunk', ' and more'), 'updates', 'synthetic-session').frames;
  projection.apply(more[0]); projection.apply(more[0]);
  assert.equal(projection.messages.at(-1)!.text, 'First answer and more');
  projection.apply(event('text', { id: turns.at(-1)!.id, text: 'First answer and more still' }));
  assert.equal(projection.messages.at(-1)!.text, 'First answer and more still');
  projection.apply(more[0]);
  assert.equal(projection.messages.at(-1)!.text, 'First answer and more still');
  projection.apply(event('history_snapshot', { outcome: 'ready', turns: [], source: { epoch: 'native-epoch', revision: 0 } }));
  assert.equal(projection.messages.at(-1)!.text, 'First answer and more still', 'An older same-ledger snapshot must not regress the visible transcript');
});

test('Grok partial tool gap updates preserve the other half and retain native IDs', () => {
  const projection = new GrokProjection();
  projection.replaceHistory({ turns: [{ id: 'epoch:10:0', kind: 'tool_call', text: 'Read settings\noriginal result' }], outcome: 'ready' });
  projection.apply(event('tool_call_update', { id: 'epoch:10:0', toolCallId: 'tool', text: 'new result', toolTextMode: 'body' }));
  assert.equal(projection.messages[0].text, 'Read settings\nnew result');
  projection.apply(event('tool_call_update', { toolCallId: 'tool', text: 'Read complete', toolTextMode: 'header' }));
  assert.equal(projection.messages[0].text, 'Read complete\nnew result');
  projection.apply(event('tool_call_update', { id: 'epoch:10:0', toolCallId: 'tool', text: 'ignored', toolTextMode: 'none' }));
  assert.equal(projection.messages[0].text, 'Read complete\nnew result');
  projection.apply(event('tool_call_update', { id: 'epoch:10:0', toolCallId: 'tool', text: 'Edit file\n+1 new line', toolTextMode: 'full' }));
  assert.deepEqual(projection.messages, [{ id: 'epoch:10:0', role: 'tool', text: 'Edit file\n+1 new line' }]);
  projection.apply(event('tool_call', { id: 'epoch:10:0', text: 'Edit file' }));
  assert.equal(projection.messages[0].text, 'Edit file\n+1 new line');
});

test('Grok native activity boundaries separate anonymous streams and repeated identical turns', () => {
  const projection = new GrokProjection();
  projection.apply(event('text', { text: 'same' })); projection.apply(event('text', { text: ' answer' }));
  projection.apply(event('thought', { text: 'reasoning' })); projection.apply(event('text', { text: 'next' }));
  const status = grokDiskFollowFrames(freshGrokDiskFollowState(), JSON.stringify({ type: 'turn_ended', stop_reason: 'completed', turn_id: 'native-turn' }) + '\n', 'events', 'synthetic-session').frames[0];
  projection.apply(status); assert.deepEqual(projection.activity, { active: false, outcome: 'completed' });
  projection.apply(event('text', { text: 'next' }));
  assert.deepEqual(projection.messages.map(message => [message.role, message.text]), [['assistant', 'same answer'], ['thought', 'reasoning'], ['assistant', 'next'], ['assistant', 'next']]);
  projection.apply(event('cancelled', { requestId: 'stop' }));
  assert.deepEqual(projection.activity, { active: false, outcome: 'cancelled', requestId: 'stop' });
  projection.apply(event('error', { text: 'Native failure', id: 'epoch:500:0', requestId: 'failed' }));
  assert.equal(projection.activity.outcome, 'failed'); assert.equal(projection.messages.at(-1)!.text, 'Native failure');
  assert.equal(projection.apply(event('control_request', { promptId: 'native' })), false);
  assert.equal(projection.apply(event('send_receipt', { ok: true })), false);
});

test('Unavailable history preserves the conversation and native media refs request hydration', () => {
  const projection = new GrokProjection();
  projection.replaceHistory([{ id: 'epoch:1:0', kind: 'user', text: 'A photo' }]);
  const media = grokLiveMediaFrames(new Map(), [{ id: 'epoch:1:0', kind: 'user', text: 'A photo', media: [{ ref: 'epoch:1:0:0', state: 'pending', mimeType: 'image/png' }] }], 'synthetic-session');
  projection.apply(media[0]); assert.equal(projection.needsMediaRefresh, true);
  assert.deepEqual(projection.messages, [{ id: 'epoch:1:0', role: 'user', text: 'A photo' }]);
  projection.apply(event('history_snapshot', { outcome: 'unavailable', failure: { code: 'source_missing' }, turns: [] }));
  assert.match(projection.historyError, /source_missing/); assert.equal(projection.messages.length, 1);
  projection.apply(event('history_snapshot', { outcome: 'empty', turns: [] }));
  assert.equal(projection.historyError, ''); assert.equal(projection.messages.length, 0);
  assert.equal(projection.needsMediaRefresh, false);
});

test('Grok projection bundles for the browser without Node runtime primitives', async () => {
  const result = await build({ entryPoints: [fileURLToPath(new URL('../src/grok.ts', import.meta.url))], bundle: true, platform: 'browser', format: 'esm', write: false });
  assert.doesNotMatch(result.outputFiles[0].text, /\bBuffer\b|\bprocess\.|\bnode:/);
});
