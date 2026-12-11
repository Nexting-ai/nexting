import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CCLiveState, ccAppend, ccBlock, ccMessages } from '../src/cc-transcript.js';
import { HistoryWindow } from '../src/history.js';

const turn = [
  { kind: 'user_text', text: 'Fix the build', timestamp: '2026-11-30T08:00:00.000Z' },
  { kind: 'thinking', text: '' },
  { kind: 'tool_use', uuid: 'toolu_1', name: 'Bash', inputJson: '{"command":"npm test"}', timestamp: '2026-11-30T08:00:02.000Z' },
  { kind: 'tool_result', toolUseId: 'toolu_1', isError: true, text: '' },
  { kind: 'image', toolUseId: 'toolu_1', media: { url: 'https://relay.example.test/selfhost/media/x/y', mimeType: 'image/png', encrypted: true, localPath: '/Users/someone/shot.png', dataBase64: 'AAAA' } },
  { kind: 'task_snapshot', inputJson: '{"tasks":[]}' },
  { kind: 'assistant_text', text: 'Done.', outputTokens: 1200, timestamp: '2026-11-30T08:00:19.000Z' },
];

test('Claude Code records keep tool name, input, result state, tokens and an absolute sequence', () => {
  const messages = ccMessages(turn, 40);
  assert.deepEqual(messages.map(m => m.block?.seq), [40, 41, 42, 43, 44, 45, 46]);
  const tool = messages[2].block!;
  assert.equal(tool.kind, 'tool_use'); assert.equal(tool.name, 'Bash'); assert.equal(tool.inputJson, '{"command":"npm test"}'); assert.equal(tool.uuid, 'toolu_1');
  assert.equal(messages[2].id, 'toolu_1');
  assert.equal(messages[3].block!.toolUseId, 'toolu_1'); assert.equal(messages[3].block!.isError, true);
  assert.equal(messages[3].id, 'history:43', 'an empty tool result is kept: it ends the running tool');
  assert.equal(messages[5].block!.kind, 'task_snapshot');
  assert.equal(messages[6].block!.outputTokens, 1200);
  // Legacy view fields stay for older renderers.
  assert.deepEqual(messages.map(m => m.role), ['user', 'thinking', 'tool', 'tool', 'image', 'task_snapshot', 'assistant']);
  assert.equal(messages[2].text, 'Bash\n{"command":"npm test"}');
});

test('image references keep only the encrypted server address and display metadata', () => {
  const media = ccMessages(turn, 0)[4].block!.media!;
  assert.deepEqual(media, { url: 'https://relay.example.test/selfhost/media/x/y', mimeType: 'image/png', encrypted: true });
  assert.equal(ccBlock({ kind: 'image', media: { url: 'file:///Users/someone/a.png', filename: 'a.png' } }, 0)!.media!.url, undefined);
  const attached = ccBlock({ kind: 'user_text', text: 'see', media: { attachments: [{ kind: 'image', localPath: '/tmp/x', url: 'https://relay.example.test/selfhost/media/a/b' }] } }, 3)!;
  assert.deepEqual(attached.media!.attachments, [{ kind: 'image', url: 'https://relay.example.test/selfhost/media/a/b' }]);
});

test('image metadata keeps only the types the app decodes', () => {
  // Real run: a relay answered expiresAt in epoch milliseconds. The app
  // decodes it as text, so one image froze the whole conversation view.
  const media = ccBlock({ kind: 'image', toolUseId: 't', media: { url: 'https://relay.example.test/selfhost/media/x/y', thumbUrl: 'https://relay.example.test/selfhost/media/x/z',
    expiresAt: Date.parse('2027-01-01T05:00:00.000Z'), sizeBytes: 2048, width: 320.5, height: 200, encrypted: true, degraded: false, filename: 7 } }, 3)!.media!;
  assert.deepEqual(media, { url: 'https://relay.example.test/selfhost/media/x/y', thumbUrl: 'https://relay.example.test/selfhost/media/x/z',
    expiresAt: '2027-01-01T05:00:00.000Z', height: 200, sizeBytes: 2048, encrypted: true });
});

test('records without a known kind fall back to text and never invent a block', () => {
  const [legacy] = ccMessages([{ uuid: 'u', role: 'assistant', text: 'plain' }], 0);
  assert.equal(legacy.block, undefined); assert.equal(legacy.text, 'plain');
  assert.equal(ccBlock({ kind: 'codex_secret', text: 'x' }, 0), undefined);
  assert.equal(ccBlock({ kind: 'assistant_text' }, -1), undefined);
  assert.equal(ccBlock({ kind: 'assistant_text', unknownField: 'leak' }, 0)!.hasOwnProperty('unknownField'), false);
});

test('CC history pages carry blocks with absolute sequence numbers', () => {
  const history = new HistoryWindow('cc'); history.begin('r', []);
  const result = history.accept({ type: 'cc_transcript_result', requestId: 'r', startIndex: 7, sourceEpoch: 'a'.repeat(32), entries: turn.slice(0, 3) }, []);
  assert.deepEqual(result!.messages!.map(m => m.block?.seq), [7, 8, 9]);
  assert.equal(history.hasOlder, true);
});

test('live appends replace by sequence, keep transcript order and never show a missed range', () => {
  let messages = ccMessages(turn.slice(0, 3), 0);
  const local = { id: 'send-1', role: 'user', text: 'and then deploy', state: 'received', at: Date.parse('2026-11-30T08:01:00Z'), local: true };
  messages = [...messages, local];
  let next = ccAppend(messages, { startIndex: 2, entries: [turn[2], turn[3]] });
  assert.equal(next.gap, false);
  assert.deepEqual(next.messages.map(m => m.block?.seq ?? m.id), [0, 1, 2, 3, 'send-1']);
  next = ccAppend(next.messages, { startIndex: 4, entries: [{ kind: 'user_text', text: 'and then deploy', timestamp: '2026-11-30T08:01:01Z' }] });
  assert.deepEqual(next.messages.map(m => m.block?.seq ?? m.id), [0, 1, 2, 3, 4], 'the computer copy settles the delivered bubble');
  const waiting = { ...local, id: 'send-2', state: 'waiting' };
  const before = [...next.messages, waiting];
  next = ccAppend(before, { startIndex: 9, entries: [{ kind: 'assistant_text', text: 'later' }] });
  assert.equal(next.gap, true);
  assert.equal(next.messages, before, 'records past a missed range are not painted');
  assert.equal(ccAppend(next.messages, { entries: [] }).gap, true);
});

test('the first append on a paper with no records waits for the history read instead of opening a hole', () => {
  const pending = [{ id: 'send-0', role: 'user', text: 'hi', state: 'sending', at: 1, local: true }];
  const result = ccAppend(pending, { startIndex: 1000, entries: [{ kind: 'assistant_text', text: 'tail' }] });
  assert.deepEqual(result, { messages: pending, gap: true });
  assert.equal(ccAppend([], { startIndex: 0, entries: [{ kind: 'assistant_text', text: 'first' }] }).gap, false);
});

test('a record without a known kind stays a text row, is not indexed and asks for a re-read', () => {
  const paper = ccMessages(turn.slice(0, 2), 0);
  const result = ccAppend(paper, { startIndex: 2, entries: [{ uuid: 'odd', role: 'assistant', text: 'plain text' }, { kind: 'assistant_text', text: 'indexed' }] });
  assert.equal(result.gap, true);
  assert.deepEqual(result.messages.map(m => m.block?.seq ?? m.id), [0, 1, 3, 'odd']);
  assert.equal(result.messages.at(-1)!.text, 'plain text');
});

test('only a bubble that may have been delivered settles, one per committed copy, with both times known', () => {
  const at = Date.parse('2026-11-30T08:00:00Z');
  const yes = (id: string, state: string, extra = {}) => ({ id, role: 'user', text: 'yes', state, at, local: true, ...extra });
  const paper = [...ccMessages(turn.slice(0, 1), 0), yes('a', 'sending'), yes('b', 'unknown'), yes('c', 'refused'), yes('d', 'failed'), yes('e', 'waiting'), yes('f', 'sending', { at: undefined })];
  const copy = { kind: 'user_text', text: 'yes', timestamp: '2026-11-30T08:00:05Z' };
  let result = ccAppend(paper, { startIndex: 1, entries: [copy] });
  assert.deepEqual(result.messages.filter(m => (m as any).local).map(m => m.id), ['b', 'c', 'd', 'e', 'f']);
  result = ccAppend(result.messages, { startIndex: 2, entries: [copy] });
  assert.deepEqual(result.messages.filter(m => (m as any).local).map(m => m.id), ['c', 'd', 'e', 'f']);
  result = ccAppend(result.messages, { startIndex: 3, entries: [{ ...copy, timestamp: undefined }] });
  assert.deepEqual(result.messages.filter(m => (m as any).local).map(m => m.id), ['c', 'd', 'e', 'f'], 'a copy without a time settles nothing');
});

test('a field that still holds an unopened envelope is never shown', () => {
  const block = ccBlock({ kind: 'user_text', text: 'e2e:v1:AAAA', name: 'e2e:v1:BBBB' }, 0)!;
  assert.equal(block.text, undefined); assert.equal(block.name, undefined);
});

test('live state takes the official status line, sanitized subagents and clears when the turn ends', () => {
  const live = new CCLiveState();
  assert.equal(live.apply({ type: 'cc_event', kind: 'tui_status', payload: { verb: 'Burrowing', elapsed_seconds: 21.7, output_tokens: 585 } }, 1000), true);
  assert.deepEqual(live.view(), { verb: 'Burrowing', elapsedSeconds: 21, observedAt: 1000, outputTokens: 585, agents: [] });
  live.apply({ type: 'cc_event', kind: 'subagent_roster', payload: { agents: [
    { toolUseId: 't1', status: 'running', description: 'Search', tokens: 40, transcriptPath: '/Users/x/.claude/a.jsonl' },
    { status: 'running' },
  ] } });
  assert.deepEqual(live.view().agents, [{ toolUseId: 't1', status: 'running', description: 'Search', tokens: 40 }]);
  live.apply({ type: 'cc_event', kind: 'usage', payload: { output_tokens: 12 } });
  assert.equal(live.view().usageTokens, 12);
  assert.equal(live.apply({ type: 'cc_event', kind: 'term_turn', payload: { running: true } }), false);
  assert.equal(live.running, true);
  assert.equal(live.apply({ type: 'cc_event', kind: 'term_turn', payload: { running: false } }), false);
  assert.equal(live.running, false, 'a terminal stop without a request ID still ends the turn');
  assert.deepEqual(live.view(), { agents: [{ toolUseId: 't1', status: 'running', description: 'Search', tokens: 40 }] });
  assert.equal(live.apply({ type: 'cc_snapshot' }), false);
});

test('the computer bridge transcript parser and the phone schema agree on every Claude Code block kind', async () => {
  const { parseTranscript } = await import('../../../packages/bridge/cc-bridge/src/transcript.js');
  const at = (s: number) => `2026-11-30T08:00:${String(s).padStart(2, '0')}.000Z`;
  const lines = [
    { type: 'user', timestamp: at(0), message: { role: 'user', content: 'Run the tests' } },
    { type: 'assistant', timestamp: at(1), message: { role: 'assistant', usage: { output_tokens: 42 }, content: [
      { type: 'thinking', thinking: 'Plan it' },
      { type: 'text', text: 'Running them.' },
      { type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'npm test' } },
    ] } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', is_error: true, content: 'exit 1' }] } },
    { type: 'user', timestamp: at(6), message: { role: 'user', content: '[Request interrupted by user]' } },
  ].map(line => JSON.stringify(line));
  const messages = ccMessages(parseTranscript(lines), 0);
  assert.deepEqual(messages.map(m => [m.block!.seq, m.block!.kind]), [
    [0, 'user_text'], [1, 'thinking'], [2, 'assistant_text'], [3, 'tool_use'], [4, 'tool_result'], [5, 'system'],
  ]);
  assert.equal(messages[2].block!.outputTokens, 42);
  assert.deepEqual([messages[3].block!.name, messages[3].block!.inputJson, messages[3].block!.uuid], ['Bash', '{"command":"npm test"}', 'toolu_9']);
  assert.deepEqual([messages[4].block!.toolUseId, messages[4].block!.isError, messages[4].block!.text], ['toolu_9', true, 'exit 1']);
  assert.equal(messages[5].block!.subtype, 'turn_aborted');
});
