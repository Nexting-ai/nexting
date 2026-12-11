import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GrokTranscript, grokBlock, grokFloor, grokMedia, grokMessages, grokPosition, grokSettle, type GrokMessage } from '../src/grok-transcript.js';
import { HistoryWindow } from '../src/history.js';

const E = 'ep1';
const id = (offset: number, sub = 0, epoch = E) => `${epoch}:${offset}:${sub}`;
const page = [
  { id: id(0), kind: 'user', text: 'Raise the page limit' },
  { id: id(120), kind: 'thought', text: 'Looking for the limit' },
  { id: id(300), kind: 'tool_call', text: 'Read Paging.swift\n1 let limit = 10' },
  { id: id(520), kind: 'tool_call', text: 'Edit Paging.swift\n-let limit = 10\n+let limit = 200' },
  { id: id(800), kind: 'text', text: 'Done. | a | b |\n|---|---|\n| 1 | 2 |',
    media: [{ ref: `${id(800)}:0`, state: 'ready', url: 'https://relay.example.test/selfhost/media/a/b', mimeType: 'image/png', encrypted: true, filename: '/Users/dev/shot.png', path: '/Users/dev/shot.png' },
      { ref: `${id(800)}:1`, state: 'pending', url: 'file:///Users/dev/b.png' }] },
  { id: id(950), kind: 'plan', text: 'completed: read\npending: test' },
  { id: id(990), kind: 'unavailable', text: '', issue: { code: 'record_unreadable', retryable: true } },
];
const snapshot = (turns: unknown[], startIndex: number, revision: number, requestId = 'r1', epoch = E) => ({
  type: 'gb_event', kind: 'history_snapshot', sessionId: 's',
  payload: { requestId, turns, startIndex, source: { kind: 'updates', epoch, revision }, outcome: 'ready', historyFormat: 2 } });
const live = (kind: string, payload: Record<string, unknown>) => ({ type: 'gb_event', sessionId: 's', kind, payload });

test('Grok history turns keep native kind, record ID, source position, slot, issues and image references', () => {
  const messages = grokMessages(page, 40);
  assert.deepEqual(messages.map(m => m.grok?.kind), ['user', 'thought', 'tool_call', 'tool_call', 'text', 'plan', 'unavailable']);
  assert.deepEqual(messages.map(m => m.grok?.slot), [40, 41, 42, 43, 44, 45, 46]);
  assert.deepEqual(messages.map(m => m.grok?.offset), [0, 120, 300, 520, 800, 950, 990]);
  assert.deepEqual(messages.map(m => m.id), page.map(turn => turn.id), 'identity is the native record ID');
  assert.deepEqual(messages.map(m => m.role), ['user', 'thought', 'tool', 'tool', 'assistant', 'plan', 'error']);
  assert.equal(messages[4].grok!.epoch, E);
  assert.deepEqual(messages[4].grok!.media, [
    { ref: `${id(800)}:0`, state: 'ready', url: 'https://relay.example.test/selfhost/media/a/b', mimeType: 'image/png', encrypted: true, filename: 'shot.png' },
    { ref: `${id(800)}:1`, state: 'pending' },
  ], 'a directory, a file URL or a local path never reaches the phone');
  assert.equal(messages[4].media?.length, 1, 'only an image with a server address is a legacy media item');
  assert.deepEqual(messages[6].grok!.issue, { code: 'record_unreadable', retryable: true });
});

test('malformed Grok input never invents a block and drops what it cannot vouch for', () => {
  assert.equal(grokBlock({ id: id(1), text: 'x' }, 'mystery'), undefined);
  assert.equal(grokBlock({ text: 'x' }, 'text'), undefined, 'a record without an ID has no block');
  assert.equal(grokBlock(null, 'text'), undefined);
  assert.equal(grokBlock({ id: 'bad\u0000id' }, 'text'), undefined);
  assert.equal(grokBlock({ id: 'x'.repeat(300) }, 'text'), undefined);
  const odd = grokBlock({ id: id(5), toolCallId: 7, issue: { code: 'boom' }, incomplete: 'yes', media: 'all', rawInput: { path: '/Users/x' }, locations: [{ path: '/Users/x' }] }, 'tool_call_update')!;
  assert.deepEqual(odd, { v: 1, kind: 'tool_call', id: id(5), epoch: E, offset: 5, sub: 0 });
  assert.equal(grokMedia({ url: 'javascript:alert(1)', mimeType: 'image/png;x', width: -1, reason: 'secret' }), undefined);
  assert.deepEqual(grokPosition('ep:with:colons:12:3'), { epoch: 'ep:with:colons', offset: 12, sub: 3 });
  assert.equal(grokPosition('ep1:slot:4'), undefined, 'a slot ID is not a source position');
  const [legacy] = grokMessages([{ role: 'assistant', text: 'plain' }], 0);
  assert.equal(legacy.grok, undefined); assert.equal(legacy.text, 'plain'); assert.equal(legacy.id, 'history:0');
  const [sealed] = grokMessages([{ id: id(9), kind: 'text', text: 'e2e:v1:AAAA' }], 0);
  assert.equal(sealed.text, '', 'an unopened envelope is never text');
  assert.deepEqual(grokMessages('nope', 0), []);
  assert.deepEqual(grokMessages(page, -1), []);
  const twice = grokMessages([{ id: id(1), kind: 'text', text: 'a' }, { id: id(1), kind: 'text', text: 'b' }], 0);
  assert.deepEqual(twice.map(m => m.id), [id(1), `${id(1)}#1`], 'a repeated ID in one page keeps unique identities');
});

test('the history window reads Grok pages into Grok blocks', () => {
  const window = new HistoryWindow('grok');
  window.begin('r1', []);
  const read = window.accept(snapshot(page, 40, 1000), []);
  assert.equal(read?.messages?.length, page.length);
  assert.equal((read!.messages![0] as GrokMessage).grok?.slot, 40);
});

test('live chunks join their row, a tool call and its updates are one row, a replay never adds a second row', () => {
  const paper = new GrokTranscript();
  paper.adoptHistory(grokMessages(page.slice(0, 2), 0), { epoch: E, revision: 300 });
  paper.apply(live('activity_status', { active: true, tuiPhase: 'streaming_text', label: 'Responding', startedAt: '2026-11-30T08:00:00Z' }));
  assert.deepEqual(paper.live, { active: true, label: 'Responding', phase: 'streaming_text', startedAt: '2026-11-30T08:00:00Z' });
  paper.apply(live('tool_call', { id: id(300), toolCallId: 'call-1', text: 'Read a.swift', rawInput: { path: '/Users/dev/a.swift' } }));
  paper.apply(live('tool_call_update', { id: id(300), toolCallId: 'call-1', text: '1 import UIKit', toolTextMode: 'body' }));
  paper.apply(live('text', { id: id(400), text: 'The limit ' }));
  paper.apply(live('text', { id: id(450), text: 'is 10.' }));
  paper.apply(live('text', { id: id(450), text: 'is 10.' }));
  const rows = paper.messages;
  assert.deepEqual(rows.map(m => m.role), ['user', 'thought', 'tool', 'assistant']);
  assert.equal(rows[2].text, 'Read a.swift\n1 import UIKit');
  assert.equal(rows[2].grok?.toolCallId, 'call-1');
  assert.equal(Object.hasOwn(rows[2].grok!, 'rawInput'), false);
  assert.equal(rows[3].text, 'The limit is 10.');
  // The phase keeps the turn's start; the end of the turn clears the line.
  paper.apply(live('activity_status', { active: true, tuiPhase: 'tool_execution', label: 'Running tool' }));
  assert.equal(paper.live.startedAt, '2026-11-30T08:00:00Z');
  paper.apply(live('turn_completed', {}));
  assert.deepEqual(paper.live, { active: false, outcome: 'completed' });
  assert.equal(paper.apply(live('control_request', { promptId: 'p' })), false, 'approvals stay with the session');
  assert.equal(paper.apply(live('unknown', { text: 'x' })), false, 'a non-transcript update paints nothing');
});

test('a line a history read already folded is dropped, and a read removes the live rows it covers', () => {
  const paper = new GrokTranscript();
  paper.adoptHistory(grokMessages(page.slice(0, 2), 0), { epoch: E, revision: 300 });
  paper.apply(live('thought', { id: id(200), text: 'more thought' }));
  assert.equal(paper.messages.length, 2, 'offset 200 is inside the read (revision 300)');
  paper.apply(live('text', { id: id(310), text: 'Answer' }));
  assert.equal(paper.messages.length, 3);
  // A newer read covers offset 310 under its own turn.
  const turns = [...page.slice(0, 2), { id: id(305), kind: 'text', text: 'Answer' }];
  paper.adoptHistory(grokMessages(turns, 0), { epoch: E, revision: 400 });
  assert.deepEqual(paper.messages.map(m => m.id), [id(0), id(120), id(305)]);
});

test('a record of another source is not painted; the paper asks for one re-read of that source', () => {
  const paper = new GrokTranscript();
  paper.adoptHistory(grokMessages(page.slice(0, 1), 0), { epoch: E, revision: 120 });
  assert.equal(paper.apply(live('text', { id: id(10, 0, 'ep2'), text: 'rewritten' })), true);
  assert.equal(paper.gap, true);
  assert.equal(paper.messages.length, 1, 'no hole is painted');
  paper.gap = false;
  // The re-read still reads the old source (the live tail is the new one):
  // that source is then accepted instead of re-reading forever.
  paper.adoptHistory(grokMessages(page.slice(0, 1), 0), { epoch: E, revision: 120 });
  paper.apply(live('text', { id: id(10, 0, 'ep2'), text: 'rewritten' }));
  assert.equal(paper.gap, false);
  assert.equal(paper.messages.at(-1)?.text, 'rewritten');
});

test('records keep source order and the person\'s unconfirmed bubbles stay last', () => {
  const paper = new GrokTranscript();
  paper.adoptHistory(grokMessages(page.slice(0, 1), 0), { epoch: E, revision: 100 });
  const bubble: GrokMessage = { id: 'local-1', role: 'user', text: 'next', state: 'waiting', local: true, floor: 0 };
  paper.adoptHistory([...paper.messages, bubble]);
  paper.apply(live('tool_call', { id: id(500), toolCallId: 'b', text: 'Read b' }));
  paper.apply(live('tool_call', { id: id(300), toolCallId: 'a', text: 'Read a' }));
  assert.deepEqual(paper.messages.map(m => m.id), [id(0), id(300), id(500), 'local-1']);
});

test('a bubble the computer received keeps its place; the rows that answer it follow it', () => {
  const paper = new GrokTranscript();
  // A new conversation: no read yet, the first prompt confirmed by the computer.
  const bubble: GrokMessage = { id: 'local-1', role: 'user', text: 'change it', state: 'received', local: true, floor: -1 };
  paper.adoptHistory([bubble]);
  paper.apply(live('thought', { id: id(10, 0, 'new'), text: 'Reading first' }));
  paper.apply(live('tool_call', { id: id(40, 0, 'new'), toolCallId: 't', text: 'Read config.js' }));
  paper.apply(live('text', { id: id(90, 0, 'new'), text: 'Done.' }));
  assert.deepEqual(paper.messages.map(m => m.id), ['local-1', id(10, 0, 'new'), id(40, 0, 'new'), id(90, 0, 'new')]);
  // A bubble still waiting for the computer stays last.
  const waiting: GrokMessage = { id: 'local-2', role: 'user', text: 'next', state: 'sending', local: true, floor: 90 };
  paper.adoptHistory([...paper.messages, waiting]);
  paper.apply(live('tool_call', { id: id(120, 0, 'new'), toolCallId: 'u', text: 'Run tests' }));
  assert.deepEqual(paper.messages.map(m => m.id).slice(-2), [id(120, 0, 'new'), 'local-2']);
});

test('the computer\'s copy settles one bubble, written after it was sent; an earlier identical prompt never does', () => {
  const consumed = new Set<string>();
  const history = grokMessages([{ id: id(0), kind: 'user', text: 'again' }, { id: id(50), kind: 'text', text: 'ok' }], 0);
  const floor = grokFloor(history, E);
  assert.equal(floor, 50);
  const bubble: GrokMessage = { id: 'b1', role: 'user', text: 'again', state: 'received', local: true, floor };
  assert.equal(grokSettle([...history, bubble], E, consumed).length, 3, 'the earlier "again" is not this bubble');
  const copy = grokMessages([{ id: id(90), kind: 'user', text: '<user_query>\nagain\n</user_query>' }], 2);
  const settled = grokSettle([...history, ...copy, bubble], E, consumed);
  assert.deepEqual(settled.map(m => m.id), [id(0), id(50), id(90)]);
  // The same copy never settles a second identical bubble.
  const second: GrokMessage = { ...bubble, id: 'b2' };
  assert.equal(grokSettle([...history, ...copy, second], E, consumed).length, 4);
  // Refused or waiting bubbles were never delivered and stay.
  const refused: GrokMessage = { ...bubble, id: 'b3', state: 'refused' };
  assert.equal(grokSettle([...history, ...grokMessages([{ id: id(95), kind: 'user', text: 'again' }], 3), refused], E, new Set()).length, 4);
  // A bubble sent on an empty paper with no read source yet settles on any copy.
  const first: GrokMessage = { id: 'b4', role: 'user', text: 'hello', state: 'sending', local: true, floor: -1 };
  assert.equal(grokSettle([...grokMessages([{ id: id(0, 0, 'new'), kind: 'user', text: 'hello' }], 0), first], undefined, new Set()).length, 1);
});

test('image references are resolved through the computer, once each until retried', () => {
  const paper = new GrokTranscript();
  paper.adoptHistory(grokMessages(page, 0), { epoch: E, revision: 1000 });
  paper.apply(live('user', { text: '', mediaTurnId: id(1000), media: [{ ref: `${id(1000)}:0`, state: 'pending', mimeType: 'image/jpeg', path: '/Users/x.jpg' }] }));
  const refs = paper.takeMediaRequest();
  assert.deepEqual(refs.sort(), [`${id(1000)}:0`, `${id(800)}:1`].sort());
  assert.deepEqual(paper.takeMediaRequest(), [], 'asked once');
  paper.apply(live('history_media', { sourceEpoch: 'other', items: [{ ref: `${id(1000)}:0`, state: 'ready', url: 'https://relay.example.test/selfhost/media/c/d' }] }));
  const pasted = paper.messages.find(m => m.id === id(1000))!;
  assert.equal(pasted.grok?.media?.[0].url, undefined, 'a result for another source is ignored');
  paper.apply(live('history_media', { sourceEpoch: E, items: [{ ref: `${id(1000)}:0`, state: 'ready', url: 'https://relay.example.test/selfhost/media/c/d', encrypted: true }] }));
  assert.equal(paper.messages.find(m => m.id === id(1000))!.grok?.media?.[0].url, 'https://relay.example.test/selfhost/media/c/d');
  assert.equal(paper.messages.find(m => m.id === id(1000))!.grok?.media?.[0].mimeType, 'image/jpeg', 'known fields stay');
  assert.equal(paper.retryMedia(`${id(800)}:1`), true);
  assert.deepEqual(paper.takeMediaRequest(), [`${id(800)}:1`]);
  assert.equal(paper.retryMedia('not-on-paper'), false);
});
