import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpProjection, acpApply, acpBlock, acpFileResult, acpMessages } from '../src/acp-transcript.js';
import { HistoryWindow } from '../src/history.js';
import type { Message } from '../src/model.js';

const turns = [
  { role: 'user', text: 'fix the build', acp: { seq: 4, kind: 'user', text: 'fix the build', requestId: 'r', secret: 'drop' } },
  { role: 'thought', text: 'read it', acp: { seq: 5, kind: 'thought', text: 'read it' } },
  { role: 'tool', text: 'Read · completed', acp: { seq: 6, kind: 'tool', toolCallId: 't1', title: 'Read', toolKind: 'read', status: 'completed',
    input: '{"path":"a.md"}', output: '{"ok":true}', permission: 'denied', locations: [{ path: '/home/dev/x' }],
    content: [{ type: 'text', text: 'A' }, { type: 'diff', path: '/w/a.md', oldText: 'a', newText: 'b', extra: 1 },
      { type: 'terminal', terminalId: 'term' }, { type: 'image', mimeType: 'image/png', data: 'iVBO' }, { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2' }, { type: 'bogus' }] } },
  { role: 'plan', text: 'x', acp: { seq: 7, kind: 'plan', entries: [{ content: 'Build', status: 'completed', priority: 'high', id: 'drop' }, { status: 'x' }] } },
  { role: 'assistant', text: '[Image]', acp: { seq: 8, kind: 'image', role: 'assistant', mimeType: 'image/png', data: 'not base64!' } },
  { role: 'activity', text: 'future', acp: { seq: 9, kind: 'activity', update: 'future_kind', payload: { secret: 1 } } },
  { role: 'assistant', text: 'Done.', acp: { seq: 10, kind: 'assistant', text: 'Done.' } },
];

test('ACP records keep messages, tools, plans, images and activity at their absolute position, with a strict allowlist', () => {
  const messages = acpMessages(turns, 4);
  assert.deepEqual(messages.map(m => m.id), ['acp:4', 'acp:5', 'acp:6', 'acp:7', 'acp:8', 'acp:9', 'acp:10']);
  assert.deepEqual(messages.map(m => m.role), ['user', 'thought', 'tool', 'plan', 'assistant', 'activity', 'assistant']);
  assert.deepEqual(messages[0].acp, { seq: 4, kind: 'user', text: 'fix the build', requestId: 'r' });
  assert.deepEqual(messages[2].acp, { seq: 6, kind: 'tool', toolCallId: 't1', title: 'Read', toolKind: 'read', status: 'completed',
    input: '{"path":"a.md"}', output: '{"ok":true}', permission: 'denied',
    content: [{ type: 'text', text: 'A' }, { type: 'diff', path: '/w/a.md', newText: 'b', oldText: 'a' }, { type: 'terminal', terminalId: 'term' },
      { type: 'image', mimeType: 'image/png', data: 'iVBO' }, { type: 'image', mimeType: 'image/svg+xml', omitted: 'unsupported' }] });
  assert.deepEqual(messages[3].acp!.entries, [{ content: 'Build', status: 'completed', priority: 'high' }]);
  assert.deepEqual(messages[4].acp, { seq: 8, kind: 'image', role: 'assistant', mimeType: 'image/png', omitted: 'unsupported' });
  assert.deepEqual(messages[5].acp, { seq: 9, kind: 'activity', update: 'future_kind' });
  assert.equal(messages[2].text, 'Read · completed');
});

test('malformed records are refused; an older bridge\'s turns keep their text', () => {
  for (const bad of [null, [], { seq: -1, kind: 'user', text: 'x' }, { seq: 1.5, kind: 'user' }, { seq: 1, kind: 'nope' }, { seq: 1, kind: 'tool' },
    { seq: 1, kind: 'user', text: 'e2e:v1:sealed' }, { seq: 1, kind: 'activity' }, { seq: 1, kind: 'image' }]) assert.equal(acpBlock(bad), undefined, JSON.stringify(bad));
  const legacy = acpMessages([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }, { role: 'assistant', text: 'bad', acp: { seq: 'x' } }, 'junk'], 3);
  assert.deepEqual(legacy.map(m => [m.id, m.role, m.text, m.acp]), [['history:3', 'user', 'hi', undefined], ['history:4', 'assistant', 'hello', undefined], ['history:5', 'assistant', 'bad', undefined]]);
  // A repeated position in one page keeps one row.
  const repeated = acpMessages([{ acp: { seq: 1, kind: 'assistant', text: 'a' } }, { acp: { seq: 1, kind: 'assistant', text: 'ab' } }]);
  assert.deepEqual(repeated.map(m => m.text), ['ab']);
});

const paper = (): Message[] => acpMessages(turns.slice(0, 2), 4);

test('live records continue the paper; a hole or a malformed record is not painted and asks for a re-read', () => {
  let messages = paper();
  // A new text record, then its chunks; a repeated chunk is not added twice.
  let applied = acpApply(messages, { text: 'Look', acp: { seq: 6, kind: 'assistant', offset: 0 } });
  assert.equal(applied.gap, false); messages = applied.messages;
  applied = acpApply(messages, { text: 'ing', acp: { seq: 6, kind: 'assistant', offset: 4 } }); messages = applied.messages;
  applied = acpApply(messages, { text: 'ing', acp: { seq: 6, kind: 'assistant', offset: 4 } });
  assert.equal(applied.gap, false); assert.equal(applied.messages, messages, 'duplicate chunk: unchanged');
  applied = acpApply(messages, { text: 'ing.', acp: { seq: 6, kind: 'assistant', offset: 4 } }); messages = applied.messages;
  assert.equal(messages.at(-1)!.text, 'Looking.');
  // A chunk past the end, a mismatched overlap, a hole and a malformed record.
  for (const payload of [{ text: 'x', acp: { seq: 6, kind: 'assistant', offset: 99 } }, { text: 'Zz', acp: { seq: 6, kind: 'assistant', offset: 1 } },
    { text: 'x', acp: { seq: 9, kind: 'assistant', offset: 0 } }, { text: 'x', acp: { seq: 7, kind: 'assistant', offset: 3 } },
    { acp: { seq: 9, kind: 'tool', toolCallId: 't' } }, { acp: { seq: 7, kind: 'nope' } }, { acp: 'junk' }, { text: 'x', acp: { seq: 6, kind: 'thought', offset: 0 } }]) {
    const result = acpApply(messages, payload);
    assert.equal(result.gap, true, JSON.stringify(payload)); assert.equal(result.messages, messages);
  }
  // A tool record and its updates are one row; a repeated position replaces it.
  messages = acpApply(messages, { acp: { seq: 7, kind: 'tool', toolCallId: 't', title: 'Edit', status: 'pending' } }).messages;
  messages = acpApply(messages, { acp: { seq: 7, kind: 'tool', toolCallId: 't', title: 'Edit', status: 'completed' } }).messages;
  assert.deepEqual(messages.map(m => m.id), ['acp:4', 'acp:5', 'acp:6', 'acp:7']);
  assert.equal(messages[3].acp!.status, 'completed');
  // Kind change at one position is a hole.
  assert.equal(acpApply(messages, { acp: { seq: 7, kind: 'plan', entries: [] } }).gap, true);
});

test('an empty paper only continues from the first position', () => {
  assert.equal(acpApply([], { text: 'a', acp: { seq: 3, kind: 'assistant', offset: 0 } }).gap, true);
  assert.equal(acpApply([], { acp: { seq: 0, kind: 'user', text: 'hi' } }).gap, false);
});

test('the person\'s own message replaces their bubble; records go before bubbles still on their way', () => {
  const bubble = { id: 'req-1', role: 'user', text: 'go', state: 'sending', local: true } as Message;
  const waiting = { id: 'req-2', role: 'user', text: 'later', state: 'waiting', local: true } as Message;
  let messages = [...paper(), bubble, waiting];
  messages = acpApply(messages, { acp: { seq: 6, kind: 'user', text: 'go', requestId: 'req-1' } }).messages;
  assert.deepEqual(messages.map(m => m.id), ['acp:4', 'acp:5', 'acp:6', 'req-2']);
  messages = acpApply(messages, { text: 'ok', acp: { seq: 7, kind: 'assistant', offset: 0 } }).messages;
  assert.deepEqual(messages.map(m => m.id), ['acp:4', 'acp:5', 'acp:6', 'acp:7', 'req-2']);
  // On an empty paper, the first record goes before the waiting bubbles.
  assert.deepEqual(acpApply([waiting], { acp: { seq: 0, kind: 'assistant', text: 'x' } }).messages.map(m => m.id), ['acp:0', 'req-2']);
});

test('the projection reports holes once, keeps text events and activity, and ignores unknown record frames', () => {
  const projection = new AcpProjection();
  projection.adoptHistory(paper());
  assert.equal(projection.apply({ type: 'gb_event', kind: 'text', payload: { text: 'x', acp: { seq: 9, kind: 'assistant', offset: 0 } } }), true);
  assert.equal(projection.takeGap(), true); assert.equal(projection.takeGap(), false);
  assert.equal(projection.messages.length, 2);
  projection.apply({ type: 'gb_event', kind: 'activity_status', payload: { active: true, requestId: 'r' } });
  assert.equal(projection.activity.active, true);
  projection.apply({ type: 'gb_event', kind: 'text', payload: { text: 'Hello', acp: { seq: 6, kind: 'assistant', offset: 0 } } });
  // A plain text event (no record): the answer an agent left only in its history.
  projection.apply({ type: 'gb_event', kind: 'error', payload: { text: 'The agent ended without a reply.', requestId: 'r' } });
  assert.deepEqual(projection.messages.map(m => m.role), ['user', 'thought', 'assistant', 'error']);
  assert.equal(projection.activity.active, false);
  assert.equal(projection.apply({ type: 'gb_event', kind: 'acp_record', payload: {} }), true);
  assert.equal(projection.takeGap(), false);
});

test('ACP history pages read records; file answers carry only text', () => {
  const window = new HistoryWindow('kimi');
  const request = window.begin('h1', []);
  assert.equal(request.historyFormat, 1);
  const read = window.accept({ type: 'gb_event', kind: 'history_snapshot', payload: { requestId: 'h1', turns, startIndex: 4, outcome: 'complete' } }, []);
  assert.deepEqual(read?.messages?.map(m => m.acp?.seq), [4, 5, 6, 7, 8, 9, 10]);
  assert.equal(window.hasOlder, false);
  assert.deepEqual(acpFileResult({ requestId: 'f', title: 'a.md', text: '# A', family: 'markdown', truncated: false, path: '/secret' }),
    { requestId: 'f', title: 'a.md', text: '# A', family: 'markdown', truncated: false });
  assert.deepEqual(acpFileResult({ requestId: 'f', title: 'b', error: 'outside_workspace' }), { requestId: 'f', title: 'b', error: 'outside_workspace' });
  assert.deepEqual(acpFileResult({ requestId: 'f' }), { requestId: 'f', title: '', error: 'unavailable' });
  assert.equal(acpFileResult({}), undefined);
});
