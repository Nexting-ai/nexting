import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reportReceiver } from '../src/scheduler-panel.js';

for (const scenario of ['continuous', 'idle', 'cancel', 'revision']) {
  test('report staging and commit ' + scenario, async () => {
    let time = 0;
    const written: string[] = [];
    const receive = reportReceiver('account', 'origin', async (_, message) => {
      if (message) written.push(message.text);
      return [];
    }, () => time);
    const client = { send: async () => 'ok' };
    const chunk = 'x'.repeat(65536);
    const text = chunk.repeat(3);
    const meta = { originSessionKey: 'origin', transferId: 'transfer', reportId: 'report', matterId: 'matter',
      matterRevision: 1, totalLength: text.length, digest: createHash('sha256').update(text).digest('hex'), chunkCount: 3 };
    for (let chunkIndex = 0; chunkIndex < 3; chunkIndex++) {
      await receive({ origin: { ...meta, chunk, chunkIndex } }, client);
      time += scenario === 'idle' ? 31000 : 16000;
    }
    assert.deepEqual(written, []);
    if (scenario === 'cancel') await receive({ origin: { ...meta, control: 'cancel', chunkIndex: 3 } }, client);
    const commit = { origin: { ...meta, control: 'commit', chunkIndex: 3, matterRevision: scenario === 'revision' ? 2 : 1 } };
    await receive(commit, client);
    await receive(commit, client);
    assert.deepEqual(written, scenario === 'continuous' ? [text] : []);
  });
}

for (const abortable of [true, false]) {
  test('cancel waits for in-flight commit, abortable=' + abortable, async () => {
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const replies: string[] = [];
    let writes = 0, attempts = 0, time = 0;
    const receive = reportReceiver('account', 'origin', async (_, message, signal) => {
      if (message) {
        attempts++;
        await hold;
        if (abortable) signal!.throwIfAborted();
        writes++;
      }
      return [];
    }, () => time);
    const client = { send: async (frame: { requestId?: unknown }) => { replies.push(String(frame.requestId)); return 'ok'; } };
    const meta = { originSessionKey: 'origin', transferId: 't', reportId: 'r', matterId: 'm', matterRevision: 1,
      chunkCount: 1, totalLength: 1, digest: createHash('sha256').update('x').digest('hex') };
    const frame = (requestId: string, control: string, matterRevision = 1) => receive({ requestId,
      origin: { ...meta, matterRevision, chunkIndex: 1, control } }, client);
    await receive({ requestId: 'chunk', origin: { ...meta, chunkIndex: 0, chunk: 'x' } }, client);
    const saving = frame('commit', 'commit');
    time = 700000;
    await frame('duplicate', 'commit');
    await frame('wrong', 'cancel', 2);
    const cancelling = frame('cancel', 'cancel');
    assert.deepEqual(replies, ['chunk']);
    finish();
    await Promise.all([saving, cancelling]);
    await frame('late', 'cancel');
    assert.equal(attempts, 1);
    assert.equal(writes, abortable ? 0 : 1);
    assert.deepEqual(replies, ['chunk', abortable ? 'cancel' : 'commit']);
  });
}
