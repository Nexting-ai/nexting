import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexLiveState, codexAppend, codexBlock, codexMessages, codexQuestionReplies, codexSettle } from '../src/codex-transcript.js';
import { CodexFileReads } from '../src/codex-files.js';
import { HistoryWindow } from '../src/history.js';
import type { Message } from '../src/model.js';

const turn = [
  { kind: 'user_text', text: 'Raise the page limit', timestamp: '2026-11-30T08:00:00.000Z' },
  { kind: 'reasoning_summary', text: '**Locating the limit**' },
  { kind: 'tool_use', uuid: 'call_1', name: 'shell', inputJson: '{"command":"rg -n limit"}', commandSource: 'agent',
    commandActions: [{ type: 'search', command: 'rg -n limit', path: 'Sources', query: 'limit', secret: 'drop' }] },
  { kind: 'tool_result', uuid: 'tool-result-call_1', isError: false, text: 'Sources/Paging.swift:2:let limit = 10' },
  { kind: 'file_change', uuid: 'patch_1', fileChangeStatus: 'completed', patchFingerprint: 'fp', patchAction: 'undo',
    fileChanges: [{ path: '/Users/dev/app/Paging.swift', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-10\n+200' }] },
  { kind: 'image', subtype: 'codex_generated_image', media: { url: 'https://relay.example.test/selfhost/media/x/y', mimeType: 'image/png', encrypted: true, path: '/Users/dev/img.png', sourceRole: 'assistant' } },
  { kind: 'system', subtype: 'context_compacted', totalTokens: 48200, replacementHistoryItems: 12, contextWindow: 258000 },
  { kind: 'system', subtype: 'codex_subagent_activity', codexSubagent: { id: 's', kind: 'completed', parentThreadId: 't', parentTurnId: 'u', agentThreadId: 'c', agentPath: 'reviewers/test', extra: 'x' } },
  { kind: 'assistant_text', text: 'Done.', outputTokens: 640, timestamp: '2026-11-30T08:00:19.000Z' },
];

test('Codex records keep commands, parsed actions, file changes, images, compaction and subagents with an absolute sequence', () => {
  const messages = codexMessages(turn, 30);
  assert.deepEqual(messages.map(m => m.codex?.seq), [30, 31, 32, 33, 34, 35, 36, 37, 38]);
  assert.deepEqual(messages.map(m => m.id), messages.map(m => `history:${m.codex!.seq}`), 'identity is the absolute index');
  const tool = messages[2].codex!;
  assert.equal(tool.name, 'shell'); assert.equal(tool.inputJson, '{"command":"rg -n limit"}'); assert.equal(tool.commandSource, 'agent');
  assert.deepEqual(tool.commandActions, [{ type: 'search', command: 'rg -n limit', path: 'Sources', query: 'limit' }]);
  const change = messages[4].codex!;
  assert.deepEqual(change.fileChanges, [{ path: '/Users/dev/app/Paging.swift', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-10\n+200' }]);
  assert.equal(change.fileChangeStatus, 'completed');
  assert.equal((change as Record<string, unknown>).patchFingerprint, undefined, 'undo/reapply is not offered by this paper');
  assert.deepEqual(messages[5].codex!.media, { url: 'https://relay.example.test/selfhost/media/x/y', mimeType: 'image/png', encrypted: true });
  assert.equal(messages[5].codex!.subtype, 'codex_generated_image');
  assert.equal(messages[6].codex!.totalTokens, 48200); assert.equal(messages[6].codex!.replacementHistoryItems, 12);
  assert.deepEqual(messages[7].codex!.codexSubagent, { id: 's', kind: 'completed', parentThreadId: 't', parentTurnId: 'u', agentThreadId: 'c', agentPath: 'reviewers/test' });
  assert.equal(messages[8].codex!.outputTokens, 640);
  assert.deepEqual(messages.map(m => m.role), ['user', 'thought', 'tool', 'tool', 'tool', 'image', 'system', 'system', 'assistant']);
});

test('malformed Codex input never invents a block and drops what it cannot vouch for', () => {
  assert.equal(codexBlock({ kind: 'mystery', text: 'x' }, 0), undefined);
  assert.equal(codexBlock({ kind: 'assistant_text' }, -1), undefined);
  assert.equal(codexBlock(null, 0), undefined);
  assert.equal(codexBlock('assistant_text', 0), undefined);
  const odd = codexBlock({ kind: 'file_change', fileChanges: [{ kind: 'add' }, 'x', { path: 'a', kind: 'delete', diff: 7 }], commandActions: 'all', questionReplies: [{ question: 'q' }],
    codexSubagent: { id: 's' }, outputTokens: -3, totalTokens: 1.5, text: 'e2e:v1:AAAA', unknown: 'leak' }, 0)!;
  assert.deepEqual(odd.fileChanges, [{ path: 'a', kind: { type: 'delete' }, diff: '' }]);
  assert.equal(odd.commandActions, undefined); assert.equal(odd.questionReplies, undefined); assert.equal(odd.codexSubagent, undefined);
  assert.equal(odd.outputTokens, undefined); assert.equal(odd.totalTokens, undefined);
  assert.equal(odd.text, undefined, 'an unopened envelope is never text');
  assert.equal(Object.hasOwn(odd, 'unknown'), false);
  assert.equal(codexBlock({ kind: 'image', media: { url: 'file:///Users/dev/a.png', filename: 'a.png' } }, 0)!.media!.url, undefined);
  const [legacy] = codexMessages([{ uuid: 'u', role: 'assistant', text: 'plain' }], 0);
  assert.equal(legacy.codex, undefined); assert.equal(legacy.id, 'u'); assert.equal(legacy.text, 'plain');
  assert.deepEqual(codexMessages('nope', 0), []);
  assert.deepEqual(codexMessages(turn, -1), []);
  const huge = codexBlock({ kind: 'file_change', fileChanges: [{ path: 'big', diff: 'x'.repeat(600 * 1024) }] }, 0)!;
  assert.equal(huge.fileChanges![0].diff.length, 512 * 1024);
});

test('Codex history pages carry blocks with absolute sequence numbers and an older boundary', () => {
  const history = new HistoryWindow('codex'); history.begin('r', []);
  const result = history.accept({ type: 'cc_transcript_result', requestId: 'r', startIndex: 7, sourceEpoch: 'a'.repeat(32), entries: turn.slice(0, 3) }, []);
  assert.deepEqual(result!.messages!.map(m => m.codex?.seq), [7, 8, 9]);
  assert.equal(history.hasOlder, true);
});

test('live appends replace by sequence, keep order, never paint past a gap and re-read on a duplicate or unknown row', () => {
  let messages = codexMessages(turn.slice(0, 3), 0);
  let next = codexAppend(messages, { startIndex: 2, entries: [turn[2], turn[3]] });
  assert.equal(next.gap, false);
  assert.deepEqual(next.messages.map(m => m.codex?.seq), [0, 1, 2, 3], 'a repeated sequence replaces, never duplicates');
  next = codexAppend(next.messages, { startIndex: 3, entries: [turn[3]] });
  assert.deepEqual(next.messages.map(m => m.codex?.seq), [0, 1, 2, 3]);
  const before = next.messages;
  const gap = codexAppend(before, { startIndex: 9, entries: [turn[8]] });
  assert.equal(gap.gap, true); assert.equal(gap.messages, before, 'records past a missed range are not painted');
  assert.equal(codexAppend(before, { entries: [] }).gap, true);
  assert.equal(codexAppend(before, { startIndex: 'x', entries: [] }).gap, true);
  assert.deepEqual(codexAppend([], { startIndex: 500, entries: [turn[8]] }).gap, true, 'the first append waits for the opening read');
  const odd = codexAppend(before, { startIndex: 4, entries: [{ uuid: 'odd', role: 'assistant', text: 'plain' }, turn[4]] });
  assert.equal(odd.gap, true);
  assert.deepEqual(odd.messages.map(m => m.codex?.seq ?? m.id), [0, 1, 2, 3, 5, 'odd']);
  messages = odd.messages;
});

test('live rows leave the paper once committed; the person\'s bubble settles once per committed copy', () => {
  const at = Date.parse('2026-11-30T08:00:00Z');
  const paper: Message[] = [
    ...codexMessages(turn.slice(0, 1), 0),
    { id: 'msg_live', role: 'assistant', text: 'Done.' },
    { id: 'call_1', role: 'tool', text: 'shell\n{}' },
    { id: 'think:0', role: 'thought', text: 'still thinking' },
    { id: 'a', role: 'user', text: 'again', state: 'sending', at, local: true } as Message,
    { id: 'b', role: 'user', text: 'again', state: 'refused', at, local: true } as Message,
  ];
  const result = codexAppend(paper, { startIndex: 1, entries: [turn[1], turn[2], { kind: 'user_text', text: 'again', timestamp: '2026-11-30T08:00:05Z' }, turn[8]] });
  assert.equal(result.gap, false);
  assert.deepEqual(result.messages.map(m => m.codex?.seq ?? m.id), [0, 1, 2, 3, 4, 'think:0', 'b'],
    'the committed answer and call replace their live rows; a refused bubble stays');
  assert.equal(codexSettle([]).length, 0);
});

test('quotes attach to the user record they answer and survive a later append of that record', () => {
  let paper = codexMessages([{ kind: 'user_text', text: 'Use 200' }], 4);
  paper = codexQuestionReplies(paper, { items: [{ index: 4, questionReplies: [{ question: 'Limit?', answer: 'Use 200' }] }, { index: 'x' }] });
  assert.deepEqual(paper[0].codex!.questionReplies, [{ question: 'Limit?', answer: 'Use 200' }]);
  const again = codexAppend(paper, { startIndex: 4, entries: [{ kind: 'user_text', text: 'Use 200' }] });
  assert.deepEqual(again.messages[0].codex!.questionReplies, [{ question: 'Limit?', answer: 'Use 200' }]);
  assert.equal(codexQuestionReplies(paper, { items: 'bad' }), paper);
});

test('live state keeps the official activity line, its steps, heading and turn start, and clears when the turn ends', () => {
  const live = new CodexLiveState();
  assert.equal(live.apply({ type: 'cc_event', kind: 'activity_status', payload: { phase: 'reading', active: true, summary: 'Paging.swift', stepCurrent: 1, stepTotal: 3, secret: 'x' } }), true);
  live.apply({ type: 'cc_event', kind: 'activity_status', payload: { phase: 'runningCommand', active: true, summary: 'swift test' } });
  live.apply({ type: 'cc_event', kind: 'activity_status', payload: { phase: 'runningCommand', active: true, summary: 'swift test', count: 2 } });
  assert.equal(live.apply({ type: 'cc_event', kind: 'codex_observation', payload: { observationState: 'observing', status: 'running', turnStartedAt: '2026-11-30T08:00:00Z',
    workDisplay: { visible: true, title: 'Running tests' }, activeFlags: ['waitingOnApproval'] } }), false);
  const view = live.view();
  assert.deepEqual(view.activity, { phase: 'runningCommand', active: true, summary: 'swift test', count: 2 });
  assert.deepEqual(view.steps.map(step => step.phase), ['reading', 'runningCommand']);
  assert.equal(view.turnStartedAt, '2026-11-30T08:00:00Z'); assert.equal(view.workTitle, 'Running tests'); assert.equal(view.waiting, 'approval');
  live.apply({ type: 'cc_event', kind: 'activity_status', payload: { phase: 'bogus', active: true } });
  assert.equal(live.view().activity!.phase, 'working');
  live.apply({ type: 'cc_event', kind: 'term_turn', payload: { running: false } });
  assert.deepEqual(live.view(), { steps: [] });
});

test('a file is read from the computer in two steps and only text comes back', () => {
  const codec = { base64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'), bytes: (text: string) => new Uint8Array(Buffer.from(text, 'base64')) };
  const reads = new CodexFileReads(codec);
  const sent: Record<string, unknown>[] = [];
  const send = (frame: Record<string, unknown>) => { sent.push(frame); };
  const first = reads.start('req-00000001', 's', '/Users/dev/app/Paging.swift', '/Users/dev/app');
  assert.deepEqual(first, { type: 'cc_read_file', requestId: 'req-00000001', sessionId: 's', path: '/Users/dev/app/Paging.swift', cwd: '/Users/dev/app', metadataOnly: true, maxBytes: 512 * 1024 });
  assert.throws(() => reads.start('req-00000001', 's', 'a'));
  assert.throws(() => reads.start('req-00000002', 's', ''));
  assert.equal(reads.receive({ type: 'cc_file_result', requestId: 'other' }, send), false, 'another read is not this phone\'s');
  assert.equal(reads.receive({ type: 'cc_file_result', requestId: 'req-00000001', kind: 'text', family: 'text', sourceFingerprint: 'fp' }, send), undefined);
  const stream = sent[0];
  assert.equal(stream.type, 'cc_file_stream_start'); assert.equal(stream.sourceFingerprint, 'fp'); assert.equal(stream.sessionId, 's');
  reads.receive({ type: 'cc_file_stream_begin', requestId: stream.requestId }, send);
  reads.receive({ type: 'cc_file_stream_chunk', requestId: stream.requestId, sequence: 0, contentBase64: Buffer.from('let limit').toString('base64') }, send);
  assert.deepEqual(sent[1], { type: 'cc_file_stream_ack', requestId: stream.requestId, sessionId: 's', sequence: 0 }, 'acknowledgements are protected with the session');
  reads.receive({ type: 'cc_file_stream_chunk', requestId: stream.requestId, sequence: 1, contentBase64: Buffer.from(' = 200').toString('base64') }, send);
  const done = reads.receive({ type: 'cc_file_stream_end', requestId: stream.requestId }, send) as { data: string; title: string };
  assert.equal(Buffer.from(done.data, 'base64').toString(), 'let limit = 200');
  assert.equal(done.title, 'Paging.swift');
  // A binary file is refused; an out-of-order chunk cancels the stream.
  reads.start('req-00000003', 's', 'a.png');
  assert.deepEqual(reads.receive({ type: 'cc_file_result', requestId: 'req-00000003', kind: 'image', family: 'image' }, send), { requestId: 'req-00000003', title: 'a.png', error: 'unsupported', family: 'image' });
  reads.start('req-00000004', 's', 'b.txt');
  reads.receive({ type: 'cc_file_result', requestId: 'req-00000004', kind: 'text', sourceFingerprint: 'fp2' }, send);
  const second = sent.at(-1)!;
  const bad = reads.receive({ type: 'cc_file_stream_chunk', requestId: second.requestId, sequence: 3, contentBase64: 'AAAA' }, send) as { error: string };
  assert.equal(bad.error, 'read_failed');
  assert.deepEqual(sent.at(-1), { type: 'cc_file_stream_cancel', requestId: second.requestId, sessionId: 's' });
  // A frame that could not be sent ends its read with an error.
  reads.start('req-00000005', 's', 'c.txt');
  assert.deepEqual(reads.fail('req-00000005', 'offline'), { requestId: 'req-00000005', title: 'c.txt', error: 'offline' });
  assert.equal(reads.fail('req-00000005', 'offline'), undefined);
});

test('a second identical bubble never settles against an earlier copy; each copy settles one bubble once', () => {
  const consumed = new Set<number>();
  const at = Date.parse('2026-11-30T08:00:00Z');
  const copy = (text: string, ts: string) => ({ kind: 'user_text', text, timestamp: ts });
  // "yes" was sent and committed at index 1.
  let paper: Message[] = [...codexMessages([copy('start', '2026-11-30T07:59:00Z')], 0),
    { id: 'a', role: 'user', text: 'yes', state: 'received', at, local: true, floor: 0 } as Message];
  paper = codexAppend(paper, { startIndex: 1, entries: [copy('yes', '2026-11-30T08:00:01Z')] }, consumed).messages;
  assert.deepEqual(paper.map(m => m.codex?.seq ?? m.id), [0, 1]);
  // A second "yes" sent after that copy, still in flight: it stays.
  paper = [...paper, { id: 'b', role: 'user', text: 'yes', state: 'sending', at: at + 30_000, local: true, floor: 1 } as Message];
  assert.deepEqual(codexSettle(paper, consumed).map(m => m.codex?.seq ?? m.id), [0, 1, 'b']);
  // Without a floor (restored), an older copy never settles it either; the used copy is never reused.
  const restored = { id: 'c', role: 'user', text: 'yes', state: 'unknown', at: at + 30_000, local: true } as Message;
  assert.deepEqual(codexSettle([...paper.slice(0, 2), restored], consumed).map(m => m.id), ['history:0', 'history:1', 'c']);
  assert.deepEqual(codexSettle([...paper.slice(0, 2), { ...restored, at: at - 1000 }], new Set([1])).map(m => m.id), ['history:0', 'history:1', 'c'],
    'a consumed copy settles nothing');
  // Its own copy settles it.
  paper = codexAppend(paper, { startIndex: 2, entries: [copy('yes', '2026-11-30T08:00:31Z')] }, consumed).messages;
  assert.deepEqual(paper.map(m => m.codex?.seq ?? m.id), [0, 1, 2]);
});
