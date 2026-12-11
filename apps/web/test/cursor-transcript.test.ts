import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from '../src/model.js';
import {
  CursorLiveState, CursorStreamGate, cursorApply, cursorBlocks, cursorCommittedKeys, cursorDeliveryState, cursorPaperMessages, cursorReview, cursorSettle,
} from '../src/cursor-transcript.js';

const content = (block: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ v: 1, kind: 'content', sessionId: 's', block, ...extra });
const live = (kind: string, payload: Record<string, unknown>, sequence: number, extra: Record<string, unknown> = {}) =>
  ({ type: 'cursor_event', kind, sessionId: 's', payload, cursorStreamEpoch: '11111111-1111-4111-8111-111111111111', cursorStreamSequence: sequence, ...extra });
const chunk = (update: string, text: string) => ({ sessionUpdate: update, content: { type: 'text', text } });

test('a Desktop window keeps stable records, tool details and images without paths or inputs', () => {
  const blocks = cursorBlocks([
    content({ sessionUpdate: 'user_message_chunk', id: 'cursor-desktop:0:0:text', content: { type: 'text', text: 'Raise the limit' }, replace: true, historical: true }),
    content({ sessionUpdate: 'user_message_chunk', id: 'cursor-desktop:0:1:image', content: { type: 'image', url: 'https://relay.example/m/1', thumbUrl: 'https://relay.example/m/1t', encrypted: true, e2eSessionId: 's', width: 1200, height: 800, localPath: '/home/person/a.png', dataBase64: 'AAAA' }, historical: true }),
    content({ sessionUpdate: 'agent_thought_chunk', id: 'cursor-desktop:1:0:thought', content: { type: 'text', text: 'Find the constant' }, historical: true }),
    content({ sessionUpdate: 'tool_call', toolCallId: 'cursor-desktop:1:1', name: 'StrReplace', input: { path: '/home/person/project/Sources/Paging.swift', old_string: 'let limit = 10', new_string: 'let limit = 200\n// more' } }),
    content({ sessionUpdate: 'tool_call', toolCallId: 'cursor-desktop:1:2', name: 'Shell', input: { command: 'swift test' } }),
    content({ sessionUpdate: 'agent_message_chunk', id: 'cursor-desktop:2:0:text', content: { type: 'text', text: 'Done.' }, historical: true }),
    { kind: 'activity', state: 'completed' },
  ]);
  assert.deepEqual(blocks.map(block => [block.key, block.kind]), [
    ['cursor-desktop:0:0:text', 'user'], ['cursor-desktop:0:1:image', 'user'], ['cursor-desktop:1:0:thought', 'thought'],
    ['cursor-desktop:1:1', 'tool'], ['cursor-desktop:1:2', 'tool'], ['cursor-desktop:2:0:text', 'assistant'],
  ]);
  const edit = blocks[3];
  assert.deepEqual({ name: edit.toolName, file: edit.toolFile, additions: edit.additions, deletions: edit.deletions }, { name: 'StrReplace', file: 'Paging.swift', additions: 2, deletions: 1 });
  assert.match(edit.toolFileKey!, /^[0-9a-f]{8}$/);
  assert.equal(blocks[4].toolCommand, 'swift test');
  const json = JSON.stringify(blocks);
  for (const leaked of ['/home/person', 'old_string', 'localPath', 'AAAA']) assert.ok(!json.includes(leaked), leaked);
  assert.deepEqual(blocks[1].media, [{ url: 'https://relay.example/m/1', thumbUrl: 'https://relay.example/m/1t', encrypted: true, e2eSessionId: 's', width: 1200, height: 800, mimeType: 'image/jpeg' }]);
  assert.ok(blocks.every(block => !block.streaming));
  const messages = cursorPaperMessages([content({ sessionUpdate: 'agent_message_chunk', id: 'x', content: { type: 'text', text: 'hi' } })]);
  assert.deepEqual(messages.map(m => [m.id, m.role, m.text]), [['cursor:x', 'assistant', 'hi']]);
});

test('Cursor ACP tool calls (title + kind + rawInput, diff content) become the paper\'s named tools', () => {
  // Shapes recorded from cursor-agent's ACP session/update: the
  // first call carries a free title and the ACP kind, later updates its input,
  // locations, status and, for an edit, a whole-file diff.
  const id = (n: number) => `call-${n}\nfc_synthetic_${n}`;
  const p = '/home/person/project/config.js';
  const events = [
    { sessionUpdate: 'tool_call', toolCallId: id(0), title: 'Read File', kind: 'read', status: 'pending', rawInput: {} },
    { sessionUpdate: 'tool_call_update', toolCallId: id(0), title: 'Read config.js', rawInput: { path: p }, locations: [{ path: p }] },
    { sessionUpdate: 'tool_call_update', toolCallId: id(0), status: 'completed', rawOutput: { content: 'export const MAX_RETRIES = 5;\n' } },
    { sessionUpdate: 'tool_call', toolCallId: id(1), title: 'grep', kind: 'search', status: 'pending', rawInput: {} },
    { sessionUpdate: 'tool_call_update', toolCallId: id(1), title: 'grep "MAX_RETRIES"', rawInput: { pattern: 'MAX_RETRIES', path: '/home/person/project' } },
    { sessionUpdate: 'tool_call', toolCallId: id(2), title: 'Edit File', kind: 'edit', status: 'pending', rawInput: {} },
    { sessionUpdate: 'tool_call_update', toolCallId: id(2), title: `Edit \`${p}\``, rawInput: { path: p }, locations: [{ path: p }] },
    { sessionUpdate: 'tool_call', toolCallId: id(3), title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {} },
    { sessionUpdate: 'tool_call_update', toolCallId: id(3), title: '`ls`', rawInput: { command: 'ls' } },
    { sessionUpdate: 'tool_call_update', toolCallId: id(3), status: 'completed', rawOutput: { exitCode: 0, stdout: 'config.js\n', stderr: '' } },
    { sessionUpdate: 'tool_call_update', toolCallId: id(2), status: 'completed', content: [{ type: 'diff', path: p,
      oldText: '// header\nexport const MAX_RETRIES = 5;\nexport function retries() {}\n', newText: '// header\nexport const MAX_RETRIES = 6;\nexport function retries() {}\n' }] },
    { sessionUpdate: 'tool_call', toolCallId: id(4), title: 'Edit File', kind: 'edit', status: 'pending', rawInput: {} },
    { sessionUpdate: 'tool_call_update', toolCallId: id(4), status: 'completed', content: [{ type: 'diff', path: '/home/person/project/notes.md', newText: 'a\nb\nc' }] },
  ];
  let messages: Message[] = [];
  events.forEach((block, index) => { messages = cursorApply(messages, live('content', content(block), index + 1))!; });
  const tools = messages.map(m => m.cursor!);
  assert.deepEqual(tools.map(t => [t.kind, t.toolName, t.toolFile, t.toolCommand, t.additions, t.deletions]), [
    ['tool', 'Read', 'config.js', undefined, undefined, undefined],
    ['tool', 'Grep', 'project', undefined, undefined, undefined],
    ['tool', 'StrReplace', 'config.js', undefined, 1, 1],
    ['tool', 'Shell', undefined, 'ls', undefined, undefined],
    ['tool', 'Write', 'notes.md', undefined, 3, undefined],
  ]);
  assert.equal(tools[0].text, 'Read config.js', 'a later title restates the tool, it does not extend it');
  assert.equal(tools[0].toolFileKey, tools[2].toolFileKey, 'the same file keeps one key');
  const json = JSON.stringify(tools.map(({ text: _text, ...rest }) => rest));
  for (const leaked of ['/home/person', 'rawInput', 'oldText', 'MAX_RETRIES']) assert.ok(!json.includes(leaked), leaked);
});

test('journal chunks join per speaker and keep their journal identity across re-reads', () => {
  const window = [
    { ...content(chunk('user_message_chunk', 'Hi'), { intentId: 'send-1' }), historyEventId: 'e1' },
    { ...content(chunk('agent_thought_chunk', 'Think')), historyEventId: 'e2' },
    { ...content(chunk('agent_thought_chunk', 'ing')), historyEventId: 'e3' },
    { ...content(chunk('agent_message_chunk', 'Hel')), historyEventId: 'e4' },
    { ...content(chunk('agent_message_chunk', 'lo')), historyEventId: 'e5' },
  ];
  const blocks = cursorBlocks(window);
  assert.deepEqual(blocks.map(block => [block.key, block.text]), [['local:send-1', 'Hi'], ['event:e2', 'Thinking'], ['event:e4', 'Hello']]);
  // Live: the same events with their journal IDs build the same keys.
  let messages: Message[] = [];
  window.forEach((event, index) => { messages = cursorApply(messages, live('content', event, index + 1, { eventId: event.historyEventId }))!; });
  assert.deepEqual(messages.map(m => m.cursor!.key), ['local:send-1', 'event:e2', 'event:e4']);
  assert.equal(messages[2].cursor!.streaming, true);
  messages = cursorApply(messages, live('delivery', { state: 'completed', intentId: 'send-1' }, 9, { intentId: 'send-1' }))!;
  assert.ok(messages.every(m => !m.cursor!.streaming), 'a completed send ends its streaming');
});

test('malformed and unknown frames never reach the paper', () => {
  assert.deepEqual(cursorBlocks('nope'), []);
  assert.deepEqual(cursorBlocks([null, 3, 'x', { kind: 'content' }, content({ sessionUpdate: 'future_update' }), content({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'e2e:v1:sealed' } })]), []);
  const paper: Message[] = [{ id: 'cursor:a', role: 'assistant', text: 'A', cursor: { v: 1, key: 'a', kind: 'assistant', text: 'A' } }];
  assert.equal(cursorApply(paper, { type: 'cc_event', kind: 'content', payload: {} }), undefined);
  assert.equal(cursorApply(paper, live('session_info', {}, 1)), undefined);
  assert.equal(cursorApply(paper, live('delivery', { state: 'acceptedByACP' }, 1)), undefined);
  const image = cursorBlocks([content({ sessionUpdate: 'user_message_chunk', id: 'i', content: { type: 'image', url: 'file:///home/person/a.png' } })]);
  assert.deepEqual(image, [], 'a file reference is not an image the phone can read');
  const tool = cursorBlocks([content({ sessionUpdate: 'tool_call', toolCallId: 't', name: 'Write', input: 'not an object' })]);
  assert.deepEqual(tool.map(block => [block.kind, block.toolName, block.additions]), [['tool', 'Write', undefined]]);
});

test('a placeholder image becomes readable in place and never falls back', () => {
  const placeholder = content({ sessionUpdate: 'user_message_chunk', id: 'img', content: { type: 'image', loading: true, width: 10, height: 20 } });
  let messages = cursorApply([], live('content', placeholder, 1))!;
  assert.deepEqual(messages[0].cursor!.media, [{ loading: true, width: 10, height: 20, mimeType: 'image/jpeg' }]);
  const ready = content({ sessionUpdate: 'user_message_chunk', id: 'img', mediaUpdate: true, content: { type: 'image', loading: false, thumbUrl: 'https://relay.example/t' } });
  messages = cursorApply(messages, live('content', ready, 2))!;
  assert.deepEqual(messages[0].cursor!.media, [{ loading: false, thumbUrl: 'https://relay.example/t', mimeType: 'image/jpeg', width: 10, height: 20 }]);
  messages = cursorApply(messages, live('content', { ...placeholder, block: { ...placeholder.block, mediaUpdate: true } }, 3))!;
  assert.equal(messages[0].cursor!.media![0].thumbUrl, 'https://relay.example/t');
});

test('a follow window replaces known records in place and inserts new ones before the next known one', () => {
  const window = (texts: [string, string][]) => ({ events: texts.map(([id, text]) => content({ sessionUpdate: 'agent_message_chunk', id, content: { type: 'text', text }, historical: true, replace: true })) });
  let messages = cursorPaperMessages(window([['a', 'A'], ['c', 'C']]).events);
  messages.push({ id: 'local-1', role: 'user', text: 'pending', state: 'waiting', local: true } as Message);
  messages = cursorApply(messages, live('history_reconcile', window([['a', 'A2'], ['b', 'B'], ['c', 'C']]), 5))!;
  assert.deepEqual(messages.map(m => m.id), ['cursor:a', 'cursor:b', 'cursor:c', 'local-1']);
  assert.equal(messages[0].text, 'A2');
});

test('the stream gate reports a skipped sequence, a replay and a new computer stream', () => {
  const gate = new CursorStreamGate();
  const at = (sequence: number, epoch = '11111111-1111-4111-8111-111111111111') => ({ cursorStreamEpoch: epoch, cursorStreamSequence: sequence });
  assert.equal(gate.observe({}), 'ok', 'producers without a stream identity pass');
  assert.equal(gate.observe(at(4)), 'ok');
  assert.equal(gate.observe(at(5)), 'ok');
  assert.equal(gate.observe(at(5)), 'stale');
  assert.equal(gate.observe(at(3)), 'stale');
  assert.equal(gate.observe(at(8)), 'gap');
  assert.equal(gate.observe(at(9)), 'ok');
  assert.equal(gate.observe(at(1, '22222222-2222-4222-8222-222222222222')), 'gap');
  assert.equal(gate.observe({ cursorStreamEpoch: 'x', cursorStreamSequence: -1 }), 'ok', 'a malformed identity is not a stream position');
  gate.reset();
  assert.equal(gate.observe(at(40)), 'ok');
});

test('own bubbles settle once: by send ID exactly, by text only against a record newer than the send', () => {
  const user = (key: string, text: string, intentId?: string): Message => ({ id: 'cursor:' + key, role: 'user', text, cursor: { v: 1, key, kind: 'user', text, ...(intentId ? { intentId } : {}) } });
  const older = user('d:0', 'again');
  const before = cursorCommittedKeys([older]);
  const bubble = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, role: 'user', text: 'again', state, local: true, ...extra }) as Message;
  // An earlier identical message never settles a new one.
  assert.equal(cursorSettle([older, bubble('b1', 'sending', { before })]).length, 2);
  // The computer's echo with this send's ID settles it, even if it looked refused.
  assert.deepEqual(cursorSettle([older, user('local:b2', 'again', 'b2'), bubble('b2', 'refused', { before })]).map(m => m.id), ['cursor:d:0', 'cursor:local:b2']);
  // A Desktop record written after the send settles it by text, once.
  const consumed = new Set<string>();
  const copy = user('d:1', 'again');
  const twice = cursorSettle([older, copy, bubble('b3', 'unknown', { before }), bubble('b4', 'unknown', { before })], consumed);
  assert.deepEqual(twice.map(m => m.id), ['cursor:d:0', 'cursor:d:1', 'b4']);
  assert.deepEqual(cursorSettle(twice, consumed).map(m => m.id), ['cursor:d:0', 'cursor:d:1', 'b4'], 'a used copy settles nothing again');
  // A bubble that never left the phone is not settled by text.
  assert.equal(cursorSettle([older, user('d:2', 'again'), bubble('b5', 'waiting', { before })]).length, 3);
  // A restored bubble (no `before`) settles only against the newest user record.
  assert.equal(cursorSettle([user('d:3', 'again'), user('d:4', 'other'), bubble('b6', 'unknown')]).length, 3);
  assert.equal(cursorSettle([user('d:3', 'other'), user('d:4', 'again'), bubble('b6', 'unknown')]).length, 2);
  assert.equal(cursorDeliveryState('sending', 'acceptedByACP'), 'received');
  assert.equal(cursorDeliveryState('completed', 'unknown'), 'completed');
  assert.equal(cursorDeliveryState('sending', 'failedBeforeHandoff'), 'refused');
  assert.equal(cursorDeliveryState('sending', 'queued'), 'sending');
});

test('plans join the turn and footer state and the read-only review are kept apart from records', () => {
  let messages = cursorApply([], live('plan', { v: 1, kind: 'plan', sessionId: 's', requestId: 'p1', payload: { description: '1. Read\n2. Edit' } }, 1))!;
  assert.deepEqual(messages.map(m => [m.cursor!.kind, m.text]), [['plan', '1. Read\n2. Edit']]);
  messages = cursorApply(messages, live('plan', { v: 1, kind: 'plan', sessionId: 's', requestId: 'p1', payload: {} }, 2))!;
  assert.equal(messages.length, 1);
  const state = new CursorLiveState();
  assert.equal(state.apply(live('todos', { v: 1, kind: 'todos', sessionId: 's', payload: { todos: [{ id: 't1', text: 'Read', status: 'completed' }, { text: 'Edit' }, 'bad'] } }, 3)), true);
  assert.equal(state.apply(live('task', { payload: { title: 'Index', status: 'running', content: 'Scanning' } }, 4)), true);
  assert.equal(state.apply(live('task', { payload: {} }, 5)), false);
  assert.equal(state.apply(live('artifact', { payload: { artifactId: 'a1', title: 'Chart', mimeType: 'image/png', imageData: 'iVBORw0KGgo=', pathToken: '/home/person/a.png' } }, 6)), true);
  assert.equal(state.apply(live('artifact', { payload: { artifactId: 'a2', imageData: 'not base64!' } }, 7)), true);
  const view = state.view();
  assert.deepEqual(view.todos.map(todo => [todo.text, todo.completed]), [['Read', true], ['Edit', false]]);
  assert.deepEqual(view.tasks, [{ id: 'Index', title: 'Index', status: 'running', detail: 'Scanning' }]);
  assert.deepEqual(view.artifacts, [{ id: 'a1', title: 'Chart', mimeType: 'image/png', imageData: 'iVBORw0KGgo=' }, { id: 'a2' }]);
  const diff = 'diff --git a/x.swift b/x.swift\n--- a/x.swift\n+++ b/x.swift\n@@ -1 +1,2 @@\n-a\n+b\n+c\n--- /dev/null\n+++ b/new.md\n+hi\n';
  assert.equal(state.apply({ type: 'cursor_scm_result', sessionId: 's', result: { text: diff, truncated: false } }), true);
  assert.deepEqual(state.view().review, { diff, truncated: false, files: ['x.swift', 'new.md'], additions: 3, deletions: 1, changed: 2 });
  assert.deepEqual(cursorReview({ status: { changed: 5 }, diff: { text: '', truncated: true } }), { diff: '', truncated: true, files: [], additions: 0, deletions: 0, changed: 5 });
  assert.equal(cursorReview({ merged: true }), undefined);
  assert.equal(state.apply({ type: 'cursor_scm_result', result: 'x' }), false);
  // A refused review read: only the read just asked for, and its code replaces the stale review.
  state.reviewRequested('r1');
  assert.equal(state.apply(live('request_error', { ok: false, error: 'cursor_scm_not_repository', requestId: 'other' }, 8)), false);
  assert.equal(state.apply(live('request_error', { ok: false, error: 'cursor_scm_not_repository', requestId: 'r1' }, 9)), true);
  assert.equal(state.view().review, undefined);
  assert.equal(state.view().reviewError, 'cursor_scm_not_repository');
  assert.equal(state.apply({ type: 'cursor_scm_result', sessionId: 's', result: { text: diff, truncated: false } }), true);
  assert.equal(state.view().reviewError, undefined);
  state.clear();
  assert.deepEqual(state.view(), { todos: [], tasks: [], artifacts: [] });
});
