import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, eventually, loaded, SESSION, TITLE } from './browser-fixture.js';
const epoch = 'a'.repeat(32);
const cursor = { kind: 'native-v1', sequence: 101, eventId: 'event-100', digest: 'synthetic' };
for (const engine of ['cc', 'codex', 'cursor', 'grok'] as const) test(`history browser: ${engine} earlier page preserves position, live suffix and failure content`, { timeout: 60_000 }, async t => {
  const f = await fixture(t, engine, { history: 'manual' }); const { page } = f;
  const requestType = engine === 'cursor' ? 'cursor_load_history' : engine === 'grok' ? 'gb_history' : 'cc_get_transcript';
  const reads = () => f.commands.filter(frame => frame.type === requestType);
  const reply = (request: Record<string, any>, start: number, count: number, error = false) => {
    const entries = Array.from({ length: count }, (_, index) => ({ id: `row-${start + index}`, kind: 'assistant', text: `History record ${start + index}\n${'Readable synthetic content. '.repeat(10)}` }));
    if (engine === 'cursor') f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: request.historyBefore ? 'history_page' : 'history_reconcile', payload: error
      ? { requestId: request.requestId, requestIds: [request.requestId], error: 'synthetic_read_failure' }
      : { requestId: request.requestId, requestIds: [request.requestId], ...(request.historyBefore ? { requestedBefore: request.historyBefore } : {}), before: start ? cursor : null,
        events: entries.map(item => ({ kind: 'content', historyEventId: item.id, block: { id: item.id, sessionUpdate: 'agent_message_chunk', historical: true, content: { type: 'text', text: item.text } } })) } });
    else if (engine === 'grok') f.send({ type: 'gb_event', sessionId: SESSION, kind: 'history_snapshot', payload: { requestId: request.requestId, sourceValidation: 'exact-prefix-v1', startIndex: start, source: { epoch, revision: 200 }, turns: entries.map(item => ({ ...item, kind: 'text' })), ...(error ? { outcome: 'unavailable', failure: { code: 'source_changed' } } : {}) } });
    else f.send({ type: 'cc_transcript_result', sessionId: SESSION, requestId: request.requestId, entries: entries.map(({ id, ...item }) => ({ uuid: id, ...item })), startIndex: start, total: 200, sourceEpoch: epoch, notFound: false, ...(error ? { error: 'history_source_changed' } : {}) });
  };
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await page.locator('#sessions .session').filter({ hasText: TITLE }).click();
  await eventually(() => reads().length === 1, 'initial history request'); reply(reads()[0], 100, 12);
  await loaded(page, '#messages', 'History record 111');
  await page.locator('#load-earlier').waitFor({ state: 'visible', timeout: 2000 });
  await page.locator('#messages').evaluate(element => { element.scrollTop = 500; });
  const before = await page.locator('[data-message-id="row-103"]').evaluate(element => element.getBoundingClientRect().top);
  await page.locator('#load-earlier').click(); await eventually(() => reads().length === 2, 'earlier history request');
  if (engine === 'cursor') assert.deepEqual(reads()[1].historyBefore, cursor);
  else if (engine === 'grok') { assert.equal(reads()[1].historyFormat, 1); assert.equal(reads()[1].beforeIndex, 100); assert.equal(reads()[1].expectedSourceEpoch, epoch); }
  else { assert.equal(reads()[1].fromIndex, 0); assert.equal(reads()[1].expectedSourceEpoch, epoch); }
  if (engine === 'cursor') f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: 'content', payload: { kind: 'content', block: { id: 'live-during-page', sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Live during older page' } } } });
  else if (engine === 'grok') f.send({ type: 'gb_event', sessionId: SESSION, kind: 'text', payload: { id: 'live-during-page', text: 'Live during older page' } });
  else f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: 'live-during-page', text: 'Live during older page' } });
  await loaded(page, '#messages', 'Live during older page');
  reply(reads()[1], 0, 100); await loaded(page, '#messages', 'History record 0');
  const after = await page.locator('[data-message-id="row-103"]').evaluate(element => element.getBoundingClientRect().top);
  assert.ok(Math.abs(after - before) < 3, `anchor moved ${after - before}px`);
  assert.equal(await page.locator('[data-message-id="row-103"]').count(), 1);
  await loaded(page, '#messages', 'Live during older page');
  await page.locator('#refresh').click(); await eventually(() => reads().length === 3, 'refresh request'); reply(reads()[2], 0, 0, true);
  await loaded(page, '#notice', 'kept'); assert.equal(await page.locator('[data-message-id="row-103"]').count(), 1);
  await page.locator('#refresh').click(); await eventually(() => reads().length === 4, 'superseded refresh');
  await page.locator('#refresh').click(); await eventually(() => reads().length === 5, 'newer refresh');
  reply(reads()[3], 999, 1); reply(reads()[4], 100, 12);
  await loaded(page, '#messages', 'History record 111');
  await eventually(() => page.locator('#notice').isHidden(), 'newer refresh completed');
  assert.equal((await page.locator('#messages').textContent())!.includes('History record 999'), false);
  if (engine === 'cursor') {
    await page.locator('#refresh').click(); await eventually(() => reads().length === 6, 'failed refresh receipt');
    f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: 'history_refresh_result', payload: { requestId: reads()[5].requestId, ok: false, error: 'cursor_selfhost_history_unavailable' } });
    await loaded(page, '#notice', 'Read it in Cursor on your computer');
    assert.equal(await page.locator('#load-earlier').isEnabled(), true, 'failed receipt releases history pending without discarding the older boundary');
    await page.locator('#load-earlier').click(); await eventually(() => reads().length === 7, 'earlier retry after failed receipt'); reply(reads()[6], 0, 100);
    await loaded(page, '#messages', 'History record 0');
  }
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('history browser: stale pages cannot cross conversation, connection or pairing generations', { timeout: 60_000 }, async t => {
  const f = await fixture(t, 'codex', { history: 'manual' }); const { page } = f;
  const other = 'synthetic-second-session'; await f.addSession(other, 'Second synthetic conversation');
  const reads = () => f.commands.filter(frame => frame.type === 'cc_get_transcript');
  const reply = (request: Record<string, any>, text: string, startIndex = 10) => f.send({ type: 'cc_transcript_result', sessionId: request.sessionId, requestId: request.requestId,
    entries: [{ uuid: text, kind: 'assistant', text }], startIndex, total: 20, sourceEpoch: epoch, notFound: false });
  const pair = async (value: unknown) => { await page.locator('#pairing-file').setInputFiles({ name: 'synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) }); await loaded(page, '#connection', 'end-to-end encrypted'); };
  await page.goto(f.origin); await pair(f.pairing);
  await page.locator('#sessions .session').filter({ hasText: TITLE }).click(); await eventually(() => reads().length === 1, 'first conversation'); reply(reads()[0], 'First retained'); await loaded(page, '#messages', 'First retained');
  await page.locator('#load-earlier').click(); await eventually(() => reads().length === 2, 'first earlier pending');
  await page.locator('#sessions .session').filter({ hasText: 'Second synthetic conversation' }).click(); await eventually(() => reads().length === 3, 'second conversation');
  reply(reads()[1], 'Stale other conversation', 0); reply(reads()[2], 'Second retained'); await loaded(page, '#messages', 'Second retained');
  assert.equal((await page.locator('#messages').textContent())!.includes('Stale other conversation'), false);
  await page.locator('#load-earlier').click(); await eventually(() => reads().length === 4, 'second earlier pending');
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#refresh').click(); await eventually(() => reads().length === 5, 'new connection history');
  reply(reads()[3], 'Stale old connection', 0); reply(reads()[4], 'Second after reconnect'); await loaded(page, '#messages', 'Second after reconnect');
  assert.equal((await page.locator('#messages').textContent())!.includes('Stale old connection'), false);
  await page.locator('#load-earlier').click(); await eventually(() => reads().length === 6, 'old grant earlier pending');
  const newPairing = await f.newPairing(); await pair(newPairing);
  await page.locator('#sessions .session').filter({ hasText: 'Second synthetic conversation' }).click(); await eventually(() => reads().length === 7, 'new grant history');
  reply(reads()[5], 'Stale old pairing', 0); reply(reads()[6], 'New grant verified'); await loaded(page, '#messages', 'New grant verified');
  assert.equal((await page.locator('#messages').textContent())!.includes('Stale old pairing'), false);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});
