import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const executable = fileURLToPath(new URL('../out/nexting-remote-native.exe', import.meta.url));
const identity = {
  accountId: 'synthetic-account',
  sessionId: '00000000-0000-4000-8000-000000000002',
  generation: 'synthetic-file-generation',
};

function worker() {
  const child = spawn(executable, ['--serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  let buffer = '';
  let seq = 0;
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      events.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  return {
    child,
    events,
    exited,
    send(type, fields = {}, requestId = `r${++seq}`) {
      child.stdin.write(JSON.stringify({ version: 1, ...identity, type, requestId, ...fields }) + '\n');
      return requestId;
    },
    async wait(predicate) {
      const until = Date.now() + 12000;
      while (Date.now() < until) {
        const value = events.find(predicate);
        if (value) return value;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw Error('worker_event_deadline');
    },
  };
}

test('file-only host produces application-only SDP without capture, audio, input or clipboard', { skip: process.platform !== 'win32' }, async () => {
  const w = worker();
  try {
    w.send('peer.create', { role: 'host', purpose: 'files', iceServers: [] });
    const created = await w.wait((e) => e.type === 'peer.created');
    assert.equal(created.purpose, 'files');
    w.send('peer.offer');
    const offer = await w.wait((e) => e.type === 'peer.description');
    assert.match(offer.sdp, /^m=application /m);
    assert.doesNotMatch(offer.sdp, /^m=(video|audio) /m);
    assert.ok(!w.events.some((e) => ['peer.media', 'peer.audio', 'peer.inputConfigured', 'peer.clipboard'].includes(e.type)));
    w.send('peer.close');
    assert.equal(await w.exited, 0);
  } finally {
    w.child.kill();
  }
});

test('file-only host rejects screen/audio/input/clipboard/file flags and controller role', { skip: process.platform !== 'win32' }, async () => {
  for (const body of [
    { role: 'host', purpose: 'files', iceServers: [], capture: { fps: 15 } },
    { role: 'host', purpose: 'files', iceServers: [], input: { inputEpoch: 1, inputApproved: true } },
    { role: 'host', purpose: 'files', iceServers: [], audio: false },
    { role: 'host', purpose: 'files', iceServers: [], clipboard: false },
    { role: 'host', purpose: 'files', iceServers: [], file: true },
    { role: 'controller', purpose: 'files', iceServers: [] },
  ]) {
    const w = worker();
    try {
      w.send('peer.create', body);
      assert.equal(await w.exited, 2);
      assert.ok(!w.events.some((e) => e.type === 'peer.created'));
    } finally {
      w.child.kill();
    }
  }
});
