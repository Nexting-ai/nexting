import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HistoryWindow, HistoryBudget, HISTORY_LIMITS, historyFailureMessage } from '../src/history.js';
import { byteBoundTranscript } from '../../../packages/bridge/cc-bridge/src/transcript-byte-window.js';
const epoch = 'a'.repeat(32);
const entry = (id: string, text = id) => ({ uuid: id, kind: 'assistant', text });
const frame = (requestId: string, startIndex: number, entries = [entry(String(startIndex))], sourceEpoch = epoch) => ({ type: 'cc_transcript_result', requestId, startIndex, sourceEpoch, entries });
test('CC history anchors earlier reads, deduplicates overlap and retains live content received during reads', () => {
  const history = new HistoryWindow('cc');
  assert.equal(history.begin('first', []).tail, 200);
  let messages = history.accept(frame('first', 10, [entry('10'), entry('11')]), [])!.messages!;
  assert.deepEqual(history.begin('older', messages), { historyFormat: 1, maxBytes: 786432, tail: 200, limit: 200, preferTail: true });
  history.cancel();
  const request = history.begin('page', messages, true);
  assert.equal(request.fromIndex, 0); assert.equal(request.limit, 10); assert.equal(request.expectedSourceEpoch, epoch);
  messages = [...messages, { id: 'live', role: 'assistant', text: 'new native content' }];
  messages = history.accept(frame('page', 0, [entry('0'), entry('10', 'older overlap')]), messages)!.messages!;
  assert.deepEqual(messages.map(item => item.id), ['0', '10', '11', 'live']);
  assert.equal(messages[1].text, '10'); assert.equal(history.hasOlder, false);
});
test('refresh replaces old history only after matching success and keeps newer streaming text', () => {
  const history = new HistoryWindow('codex'); const old = [{ id: 'answer', role: 'assistant', text: 'old' }];
  history.begin('a', old); history.begin('b', old);
  assert.equal(history.accept(frame('a', 0), old), undefined);
  const current = [{ id: 'answer', role: 'assistant', text: 'old and newly streamed' }];
  assert.equal(history.accept(frame('b', 0, [entry('answer', 'old')]), current)!.messages![0].text, current[0].text);
  history.begin('failure', current);
  const failure = history.accept({ ...frame('failure', 0), error: 'history_source_changed' }, current)!;
  assert.equal(failure.messages, undefined); assert.match(failure.error!, /kept/);
});
test('view/grant cancellation, changed epoch and non-advancing pages cannot alter retained history', () => {
  const history = new HistoryWindow('cc'); history.begin('a', []);
  const messages = history.accept(frame('a', 10), [])!.messages!;
  history.begin('b', messages, true); history.cancel(); assert.equal(history.accept(frame('b', 0), messages), undefined);
  history.begin('c', messages, true); assert.match(history.accept(frame('c', 0, [entry('0')], 'b'.repeat(32)), messages)!.error!, /changed/);
  history.begin('d', messages, true); assert.match(history.accept(frame('d', 10), messages)!.error!, /changed/);
  assert.equal(history.hasOlder, true);
});
test('Cursor pages merge native anonymous chunks by authenticated event identity without replay duplication', () => {
  const history = new HistoryWindow('cursor');
  const event = (id: string, text: string) => ({ historyEventId: id, kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  const before = { kind: 'native-v1', sequence: 2, eventId: 'two', digest: 'synthetic' };
  history.begin('a', []);
  let messages = history.accept({ type: 'cursor_event', kind: 'history_reconcile', payload: { requestIds: ['a'], events: [event('two', 'B')], before } }, [])!.messages!;
  history.begin('b', messages, true);
  messages = history.accept({ type: 'cursor_event', kind: 'history_page', payload: { requestId: 'b', requestedBefore: before, before: null, events: [event('one', 'A')] } }, messages)!.messages!;
  assert.deepEqual(messages.map(item => item.text), ['AB']); assert.equal(history.hasOlder, false);
});
test('Grok uses its source epoch and beforeIndex contract', () => {
  const history = new HistoryWindow('grok'); history.begin('a', []);
  const messages = history.accept({ type: 'gb_event', payload: { requestId: 'a', startIndex: 15, sourceValidation: 'exact-prefix-v1', source: { epoch: 'native-epoch', revision: 40 }, turns: [{ id: 'native', kind: 'text', text: 'recent' }] } }, [])!.messages!;
  assert.deepEqual(history.begin('b', messages, true), { historyFormat: 1, beforeIndex: 15, expectedSourceEpoch: 'native-epoch', tail: 200, limit: 200 });
});
test('native byte-bounded backwards windows do not skip records when a page holds fewer than 200 entries', () => {
  const source = Array.from({ length: 300 }, (_, i) => entry(String(i), String(i) + 'x'.repeat(5000)));
  const history = new HistoryWindow('cc'); let messages: any[] = []; let turn = 0;
  do {
    const id = String(++turn); const request = history.begin(id, messages, turn > 1);
    const start = typeof request.fromIndex === 'number' ? request.fromIndex : Math.max(0, source.length - Number(request.tail));
    const page = byteBoundTranscript(source.slice(start, start + Number(request.limit)), start, Number(request.maxBytes), request.preferTail === true);
    const result = history.accept({ type: 'cc_transcript_result', requestId: id, sourceEpoch: epoch, ...page }, messages)!;
    assert.equal(result.error, undefined); messages = result.messages!;
    assert.ok(turn < 20);
  } while (history.hasOlder);
  assert.deepEqual(messages.map(item => item.id), source.map(item => item.uuid));
});
test('history capacity refuses a complete page without advancing the cursor or discarding visible records', () => {
  const history = new HistoryWindow('cc'); history.begin('a', []);
  const entries = Array.from({ length: HISTORY_LIMITS.messages }, (_, i) => entry(String(i)));
  const current = history.accept(frame('a', 20, entries), [])!.messages!;
  history.begin('b', current, true);
  const result = history.accept(frame('b', 0, [entry('extra')]), current)!;
  assert.equal(result.messages, undefined); assert.match(result.error!, /window is full/); assert.equal(history.hasOlder, true);
  const retry = history.begin('c', current, true); assert.equal(retry.limit, 20);
});
test('workspace history budget applies across conversations and resets only explicitly', () => {
  const budget = new HistoryBudget(1000); const a = new HistoryWindow('cc', budget); const b = new HistoryWindow('cc', budget);
  a.begin('a', []); assert.ok(a.accept(frame('a', 1, [entry('a', 'x'.repeat(600))]), [])!.messages);
  b.begin('b', []); assert.match(b.accept(frame('b', 1, [entry('b', 'y'.repeat(600))]), [])!.error!, /window is full/);
  budget.clear(); b.begin('c', []); assert.ok(b.accept(frame('c', 1, [entry('b', 'y'.repeat(600))]), [])!.messages);
});

test('known read failures give an actionable remedy without a retry loop or raw error text', () => {
  assert.match(historyFailureMessage('cursor_selfhost_history_unavailable'), /Read it in Cursor on your computer/);
  assert.match(historyFailureMessage('external_session_unavailable'), /history is not available here.*or start a new conversation/);
  assert.match(historyFailureMessage('history_source_changed'), /Refresh to open its latest window/);
  assert.match(historyFailureMessage('history_record_too_large'), /Read it on your computer/);
  assert.doesNotMatch(historyFailureMessage('secret body with spaces'), /secret/);
  const window = new HistoryWindow('cursor'); window.begin('read', []);
  const result = window.accept({ type: 'cursor_event', payload: { requestIds: ['read'], error: 'cursor_selfhost_history_unavailable' } }, []);
  assert.equal(result?.error, historyFailureMessage('cursor_selfhost_history_unavailable'));
});

test('legacy history replacement accounts for workspace bytes before changing the window', () => {
  const budget = new HistoryBudget(1000); const a = new HistoryWindow('cursor', budget); const b = new HistoryWindow('cc', budget);
  assert.equal(a.legacyRead([{ id: 'old', role: 'assistant', text: 'a'.repeat(600) }]), true);
  assert.equal(b.legacyRead([{ id: 'other', role: 'assistant', text: 'b'.repeat(600) }]), false);
  assert.equal(a.legacyRead([{ id: 'small', role: 'assistant', text: 'small' }]), true);
  assert.equal(b.legacyRead([{ id: 'other', role: 'assistant', text: 'b'.repeat(600) }]), true);
});

test('older Grok bridges remain readable without claiming verified pagination', () => {
  const history = new HistoryWindow('grok'); history.begin('a', []);
  const result = history.accept({ type: 'gb_event', payload: { requestId: 'a', startIndex: 15, source: { epoch: 'legacy', revision: 40 }, turns: [{ id: 'native', kind: 'text', text: 'recent' }] } }, []);
  assert.equal(result?.messages?.[0].text, 'recent'); assert.equal(history.hasOlder, false);
});
