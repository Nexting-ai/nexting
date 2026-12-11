import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cursorContent, cursorMessages, cursorControl, cursorControlResult } from '../src/cursor.js';

const content = (id: string | undefined, text: string, replace = false, update = 'agent_message_chunk') => ({
  v: 1, kind: 'content', sessionId: 'cursor-session', block: { id, sessionUpdate: update, replace, content: { type: 'text', text } },
});
test('Cursor history follows native IDs, replacement, chunk growth and role boundaries', () => {
  assert.deepEqual(cursorMessages([
    content('user-1', '你好', true, 'user_message_chunk'), content('answer-1', 'one', true),
    content('answer-1', 'one and more', true), content('answer-2', 'part '), content('answer-2', 'two'),
    content(undefined, 'thought ', false, 'agent_thought_chunk'), content(undefined, 'tail', false, 'agent_thought_chunk'),
    { kind: 'activity', state: 'completed' }, content(undefined, 'new turn'),
  ]), [
    { id: 'user-1', role: 'user', text: '你好' }, { id: 'answer-1', role: 'assistant', text: 'one and more' },
    { id: 'answer-2', role: 'assistant', text: 'part two' }, { id: 'cursor-history:5', role: 'thought', text: 'thought tail' },
    { id: 'cursor-history:8', role: 'assistant', text: 'new turn' },
  ]);
  assert.equal(cursorContent({ type: 'cursor_event', payload: content('stable', 'live') })?.id, 'stable');
  assert.equal(cursorContent({ kind: 'content', block: { sessionUpdate: 'future_update', content: { text: 'ignored' } } }), undefined);
});
test('Cursor tool updates keep the original tool identity', () => {
  assert.deepEqual(cursorMessages([
    { kind: 'content', block: { toolCallId: 'tool-1', sessionUpdate: 'tool_call', title: 'Read file', status: 'pending' } },
    { kind: 'content', block: { toolCallId: 'tool-1', sessionUpdate: 'tool_call_update', title: 'Read file', status: 'completed' } },
  ]), [{ id: 'tool-1', role: 'tool', text: 'Read file\ncompleted' }]);
});
test('Cursor permission projection preserves routing evidence and exact offered option IDs', () => {
  const control = cursorControl({ type: 'cursor_event', sessionId: 's', capabilityRevision: 'caps:1', kind: 'permission',
    payload: { kind: 'permission', requestId: 'native:1', payload: { toolCall: { title: 'Read settings' }, options: [
      { optionId: 'once:a', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny:b', name: 'Deny', kind: 'reject_once' },
    ] } } })!;
  assert.equal(control.requestId, 'native:1'); assert.equal(control.capabilityRevision, 'caps:1');
  // The computer bridge's request contract; it builds the native ACP outcome.
  assert.deepEqual(cursorControlResult(control, { optionId: 'once:a' }), { optionId: 'once:a' });
  assert.throws(() => cursorControlResult(control, { optionId: 'invented' }));
  assert.deepEqual(cursorControlResult(control, { cancel: true }), { cancelled: true });
  assert.equal(cursorControl({ kind: 'permission', sessionId: 's', requestId: 'r', payload: {} }), undefined);
});
test('Cursor questions accept only offered IDs and plans use the bridge decisions', () => {
  const question = cursorControl({ kind: 'question', sessionId: 's', requestId: 'q', payload: {
    questions: [{ questionId: 'native:q', prompt: 'Choose', options: [{ optionId: 'native:a', label: 'A' }] }],
  } }, 'caps:2')!;
  assert.deepEqual(cursorControlResult(question, { answers: { 'native:q': ['native:a'] } }), {
    decision: 'approved', answers: { 'native:q': ['native:a'] },
  });
  assert.deepEqual(cursorControlResult(question, { cancel: true }), { decision: 'abort' });
  assert.throws(() => cursorControlResult(question, { answers: { 'native:q': ['free text'] } }));
  const plan = cursorControl({ kind: 'plan', sessionId: 's', requestId: 'p', payload: { title: 'Plan' } }, 'caps:2')!;
  assert.deepEqual(cursorControlResult(plan, { accepted: true }), { decision: 'approved' });
  assert.deepEqual(cursorControlResult(plan, { accepted: false }), { decision: 'denied' });
});
