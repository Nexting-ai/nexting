import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const executable = fileURLToPath(new URL('../out/nexting-remote-native.exe', import.meta.url));
const audioTestExecutable = fileURLToPath(new URL('../out/system-audio-tests/system-audio-tests.exe', import.meta.url));
const tuple = { accountId: 'local-test-account', sessionId: '00000000-0000-4000-8000-000000000001', generation: 'local-generation-1' };
class Worker {
  events = []; buffer = ''; sequence = 0; exited = false;
  constructor(mode = '--serve') {
    this.child = spawn(executable, [mode], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', () => {});
    this.child.stderr.resume();
    this.exit = new Promise(resolve => this.child.on('close', (code, signal) => { this.exited = true; this.exitCode = code; this.exitSignal = signal; resolve({ code, signal }); }));
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', data => {
      this.buffer += data;
      let split;
      while ((split = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, split); this.buffer = this.buffer.slice(split + 1);
        try { const event = JSON.parse(line); this.events.push(event); this.onEvent?.(event); }
        catch { this.parseError = true; }
      }
    });
  }
  send(type, fields = {}) {
    const requestId = `r${++this.sequence}`;
    this.child.stdin.write(`${JSON.stringify({ version: 1, ...tuple, type, requestId, ...fields })}\n`);
    return requestId;
  }
  async wait(predicate, ms = 12000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const event = this.events.find(predicate);
      if (event) return event;
      if (this.exited) throw new Error(`Worker exited (${this.exitCode}, ${this.exitSignal}) before expected event; received types: ${this.events.map(e => `${e.type}:${e.code ?? ''}`).join(',')}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Worker event timeout; received types: ${this.events.map(e => `${e.type}:${e.code ?? ''}`).join(',')}`);
  }
  async done(code = 0) {
    const result = await Promise.race([this.exit, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Worker exit timeout')), 8000); timer.unref(); })]);
    assert.equal(result.code, code); assert.equal(result.signal, null); assert.ok(!this.parseError);
    return result;
  }
  async dispose() { if (!this.exited) { this.child.kill(); await this.exit; } }
}

async function create(worker, role = 'controller', fields = {}) {
  const requestId = worker.send('peer.create', { role, iceServers: [], ...(role === 'host' ? { capture: { fps: 15 } } : {}), ...fields });
  const event = await worker.wait(e => e.type === 'peer.created' && e.requestId === requestId);
  assert.equal(event.transportReady, false);
  for (const [key, value] of Object.entries(tuple)) assert.equal(event[key], value);
  return event;
}

test('host without audio scope offers no audio m-line, including explicit false', { timeout: 30000 }, async () => {
  for (const fields of [{}, { audio: false }]) {
    const worker = new Worker();
    try {
      await create(worker, 'host', fields);
      worker.send('peer.offer');
      const offer = await worker.wait(e => e.type === 'peer.description');
      assert.ok(!/^m=audio /m.test(offer.sdp));
      worker.send('peer.close');
      await worker.done();
    } finally { await worker.dispose(); }
  }
});

test('audio is strictly boolean and host-only before initialization', { timeout: 20000 }, async () => {
  for (const fields of [
    ...[null, 1, 'true', {}, []].map(audio => ({ role: 'host', capture: { fps: 15 }, audio })),
    { role: 'controller', audio: true }, { role: 'controller', audio: false },
  ]) {
    const worker = new Worker();
    try {
      worker.send('peer.create', { iceServers: [], ...fields });
      await worker.done(2);
      assert.equal(worker.events.find(e => e.type === 'worker.error')?.code, 'invalid_message');
      assert.ok(!worker.events.some(e => e.type === 'peer.created'));
    } finally { await worker.dispose(); }
  }
});

test('clipboard is strictly boolean and host-only before initialization', { timeout: 20000 }, async () => {
  for (const fields of [
    ...[null, 1, 'true', {}, []].map(clipboard => ({ role: 'host', capture: { fps: 15 }, clipboard })),
    { role: 'controller', clipboard: true }, { role: 'controller', clipboard: false },
  ]) {
    const worker = new Worker();
    try {
      worker.send('peer.create', { iceServers: [], ...fields });
      await worker.done(2);
      assert.equal(worker.events.find(e => e.type === 'worker.error')?.code, 'invalid_message');
      assert.ok(!worker.events.some(e => e.type === 'peer.created'));
    } finally { await worker.dispose(); }
  }
});

test('clipboard scope reports content-free state only when requested', { timeout: 30000 }, async () => {
  for (const clipboard of [false, true]) {
    const worker = new Worker();
    try {
      await create(worker, 'host', { clipboard });
      worker.send('peer.offer');
      const offer = await worker.wait(e => e.type === 'peer.description');
      assert.match(offer.sdp, /^m=application /m);
      await worker.wait(e => e.type === 'peer.media');
      await new Promise(resolve => setTimeout(resolve, 1200));
      const reports = worker.events.filter(e => e.type === 'peer.clipboard');
      if (!clipboard) assert.equal(reports.length, 0);
      else {
        assert.ok(reports.length >= 1);
        // No controller answered the hello yet; a failed listener reports unavailable.
        assert.ok(['waiting', 'unavailable'].includes(reports.at(-1).state));
        for (const key of ['sent', 'sentBytes', 'received', 'receivedBytes', 'rejected', 'skipped', 'failed']) assert.equal(reports.at(-1)[key], 0);
        assert.deepEqual(Object.keys(reports.at(-1)).sort(), ['accountId', 'failed', 'generation', 'received', 'receivedBytes', 'rejected', 'requestId', 'sent', 'sentBytes', 'sessionId', 'skipped', 'state', 'type', 'version']);
      }
      worker.send('peer.close');
      await worker.done();
    } finally { await worker.dispose(); }
  }
});

test('scoped system audio decodes non-silent Opus while H264 remains live', { timeout: 45000 }, async () => {
  const host = new Worker(), controller = new Worker();
  let tone;
  try {
    await Promise.all([create(host, 'host', { audio: true }), create(controller)]);
    host.onEvent = e => { if (e.type === 'peer.candidate') controller.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    controller.onEvent = e => { if (e.type === 'peer.candidate') host.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    host.send('peer.offer');
    const offer = await host.wait(e => e.type === 'peer.description' && e.descriptionType === 'offer');
    const audioSection = offer.sdp.split(/(?=^m=)/m).find(section => section.startsWith('m=audio '));
    assert.ok(audioSection && /^a=sendonly\r?$/m.test(audioSection));
    assert.match(audioSection, /opus\/48000/i);
    assert.match(audioSection, /a=msid:screen windows-system-audio/);
    controller.send('peer.setDescription', { descriptionType: 'offer', sdp: offer.sdp });
    await controller.wait(e => e.type === 'peer.descriptionApplied');
    controller.send('peer.answer');
    const answer = await controller.wait(e => e.type === 'peer.description' && e.descriptionType === 'answer');
    host.send('peer.setDescription', { descriptionType: 'answer', sdp: answer.sdp });
    // A sibling of the worker, so process-tree exclusion keeps this known
    // output. Generated in memory; never stores sound or accesses a microphone.
    tone = spawn(audioTestExecutable, ['--tone'], { windowsHide: true, stdio: 'ignore' });
    const toneResult = new Promise((resolve, reject) => {
      tone.once('error', reject);
      tone.once('close', (code, signal) => resolve({ code, signal }));
    });
    const [sent, received, video] = await Promise.all([
      host.wait(e => e.type === 'peer.audio' && e.state === 'running' && e.audibleFrames >= 20 && e.packetsSent >= 20, 20000),
      controller.wait(e => e.type === 'peer.audio' && e.decodedAudibleFrames >= 20, 20000),
      controller.wait(e => e.type === 'peer.media' && e.decodedFrames >= 3 && e.codec === 'video/H264', 20000),
    ]);
    assert.ok(sent.capturedFrames >= sent.audibleFrames);
    assert.ok(received.decodedFrames >= received.decodedAudibleFrames);
    assert.ok(sent.bytesSent > 0);
    assert.ok(!host.events.some(e => e.type === 'peer.error'));
    assert.ok(!controller.events.some(e => e.type === 'peer.error'));
    assert.equal((await toneResult).code, 0);
    host.onEvent = null; controller.onEvent = null;
    host.send('peer.close'); controller.send('peer.close');
    await Promise.all([host.done(), controller.done()]);
    console.log(JSON.stringify({ capturedAudioFrames: sent.capturedFrames, audibleAudioFrames: sent.audibleFrames,
      packetsSent: sent.packetsSent, decodedAudioFrames: received.decodedFrames,
      decodedAudibleFrames: received.decodedAudibleFrames, decodedVideoFrames: video.decodedFrames,
      captureMode: sent.captureMode }));
  } finally {
    if (tone && tone.exitCode === null) tone.kill();
    await Promise.all([host.dispose(), controller.dispose()]);
  }
});

test('invalid ICE never emits initialization success or crashes the process', { timeout: 25000 }, async () => {
  for (const urls of [['stun:127.0.0.1:99999'], ['stun:['], ['turn:127.0.0.1:9']]) {
    const worker = new Worker();
    try {
      worker.send('peer.create', { role: 'controller', iceServers: [{ urls }] });
      await worker.done(2);
      assert.ok(!worker.events.some(e => e.type === 'peer.created'));
      assert.ok(worker.events.some(e => e.type === 'worker.error' || e.type === 'peer.error'));
    } finally { await worker.dispose(); }
  }
});

test('owned worker initializes and closes with a fenced receipt', { timeout: 20000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker);
    const id = worker.send('peer.close');
    await worker.wait(e => e.type === 'peer.closed' && e.requestId === id);
    await worker.done();
  } finally { await worker.dispose(); }
});

test('a prewarmed host offers before starting capture and still decodes H264', { timeout: 45000 }, async () => {
  const host = new Worker('--serve-warm'), controller = new Worker();
  try {
    const [created] = await Promise.all([create(host, 'host', { capture: { fps: 15, startAfterOffer: true } }), create(controller)]);
    assert.equal(created.capture.started, false);
    host.onEvent = e => { if (e.type === 'peer.candidate') controller.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    controller.onEvent = e => { if (e.type === 'peer.candidate') host.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    host.send('peer.offer');
    const offer = await host.wait(e => e.type === 'peer.description' && e.descriptionType === 'offer');
    controller.send('peer.setDescription', { descriptionType: 'offer', sdp: offer.sdp });
    await controller.wait(e => e.type === 'peer.descriptionApplied');
    controller.send('peer.answer');
    const answer = await controller.wait(e => e.type === 'peer.description' && e.descriptionType === 'answer');
    host.send('peer.setDescription', { descriptionType: 'answer', sdp: answer.sdp });
    const [sent, received] = await Promise.all([
      host.wait(e => e.type === 'peer.media' && e.capturedFrames >= 3 && e.encodedFrames >= 3 && e.codec === 'video/H264', 25000),
      controller.wait(e => e.type === 'peer.media' && e.decodedFrames >= 3 && e.codec === 'video/H264', 25000),
    ]);
    assert.equal(sent.transportReady, false); assert.equal(received.transportReady, false);
    assert.ok(!host.events.some(e => e.type === 'peer.error')); assert.ok(!controller.events.some(e => e.type === 'peer.error'));
    host.onEvent = null; controller.onEvent = null;
    host.send('peer.close'); controller.send('peer.close');
    await Promise.all([host.done(), controller.done()]);
    for (const worker of [host, controller]) {
      const receipts = worker.events.filter(e => typeof e.requestId === 'string');
      assert.equal(new Set(receipts.map(e => e.requestId)).size, receipts.length, 'Each command must receive at most one receipt, including queued ICE.');
    }
    // Counters only; never log SDP, IPs, credentials, or pixels.
    console.log(JSON.stringify({ capturedFrames: sent.capturedFrames, encodedFrames: sent.encodedFrames, decodedFrames: received.decodedFrames, codec: received.codec }));
  } finally { await Promise.all([host.dispose(), controller.dispose()]); }
});

test('closing an unbound prewarmed worker settles without starting desktop media', { timeout: 15000 }, async () => {
  const host = new Worker('--serve-warm');
  try {
    host.child.stdin.end();
    await host.done();
    assert.ok(!host.events.some(event => event.type === 'peer.created' || event.type === 'peer.media'));
  } finally { await host.dispose(); }
});

test('host ICE restart renegotiates new credentials on the same peer and media continues', { timeout: 60000 }, async () => {
  const host = new Worker(), controller = new Worker();
  try {
    await Promise.all([create(host, 'host'), create(controller)]);
    host.onEvent = e => { if (e.type === 'peer.candidate') controller.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    controller.onEvent = e => { if (e.type === 'peer.candidate') host.send('peer.addCandidate', { candidate: e.candidate, sdpMid: e.sdpMid, sdpMLineIndex: e.sdpMLineIndex }); };
    const negotiate = async (fields) => {
      const id = host.send('peer.offer', fields);
      const offer = await host.wait(e => e.type === 'peer.description' && e.descriptionType === 'offer' && e.requestId === id);
      const applied = controller.send('peer.setDescription', { descriptionType: 'offer', sdp: offer.sdp });
      await controller.wait(e => e.type === 'peer.descriptionApplied' && e.requestId === applied);
      const answerId = controller.send('peer.answer');
      const answer = await controller.wait(e => e.type === 'peer.description' && e.descriptionType === 'answer' && e.requestId === answerId);
      const hostApplied = host.send('peer.setDescription', { descriptionType: 'answer', sdp: answer.sdp });
      await host.wait(e => e.type === 'peer.descriptionApplied' && e.requestId === hostApplied);
      return offer.sdp;
    };
    const ufrag = sdp => /^a=ice-ufrag:(.+?)\r?$/m.exec(sdp)?.[1];
    const first = await negotiate({});
    await controller.wait(e => e.type === 'peer.media' && e.decodedFrames >= 3, 25000);
    const second = await negotiate({ iceRestart: true });
    assert.ok(ufrag(first) && ufrag(second) && ufrag(first) !== ufrag(second), 'ICE restart must carry new credentials');
    const before = Math.max(...controller.events.filter(e => e.type === 'peer.media').map(e => e.decodedFrames));
    await controller.wait(e => e.type === 'peer.media' && e.decodedFrames >= before + 3, 25000);
    assert.ok(!host.events.some(e => e.type === 'peer.error')); assert.ok(!controller.events.some(e => e.type === 'peer.error'));
    host.onEvent = null; controller.onEvent = null;
    host.send('peer.close'); controller.send('peer.close');
    await Promise.all([host.done(), controller.done()]);
  } finally { await Promise.all([host.dispose(), controller.dispose()]); }
});

test('ICE restart is host-only, boolean and needs an applied answer', { timeout: 20000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker, 'host');
    worker.send('peer.offer', { iceRestart: true });
    await worker.done(2);
    assert.equal(worker.events.find(e => e.type === 'peer.error')?.code, 'invalid_state');
  } finally { await worker.dispose(); }
});

test('audio capture stops on EOF and peer.close during queued offer work', { timeout: 30000 }, async () => {
  for (const end of ['eof', 'close']) {
    const worker = new Worker();
    try {
      await create(worker, 'host', { audio: true }); worker.send('peer.offer');
      if (end === 'eof') worker.child.stdin.end(); else worker.send('peer.close');
      await worker.done();
      assert.ok(worker.events.some(e => e.type === 'peer.closed'));
    } finally { await worker.dispose(); }
  }
});

test('stale identity tears down the bound peer without echoing the stale tuple', { timeout: 20000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker, 'host');
    worker.send('peer.offer', { generation: 'stale-generation' });
    await worker.done(2);
    const error = worker.events.find(e => e.type === 'peer.error');
    assert.equal(error?.code, 'identity_mismatch'); assert.equal(error?.generation, tuple.generation);
    assert.ok(worker.events.some(e => e.type === 'peer.closed'));
  } finally { await worker.dispose(); }
});

test('malformed, duplicate-key, deep, oversized and unsupported messages fail closed', { timeout: 30000 }, async () => {
  for (const [raw, code] of [
    ['{}\n', 'invalid_message'], ['{"version":2}\n', 'unsupported_version'],
    ['{"version":1,"version":1}\n', 'invalid_message'],
    ['['.repeat(40) + '0' + ']'.repeat(40) + '\n', 'invalid_message'],
    ['x'.repeat(6400001), 'message_too_large'],
  ]) {
    const worker = new Worker();
    try {
      worker.child.stdin.write(raw);
      await worker.done(2);
      assert.equal(worker.events.find(e => e.type === 'worker.error')?.code, code);
    } finally { await worker.dispose(); }
  }
});

test('native limits reject raw SDP above 1 MiB and more than eight ICE URLs', { timeout: 25000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker);
    worker.send('peer.setDescription', { descriptionType: 'offer', sdp: 'x'.repeat(1048577) });
    await worker.done(2);
    assert.equal(worker.events.find(e => e.type === 'peer.error')?.code, 'invalid_message');
  } finally { await worker.dispose(); }
  const other = new Worker();
  try {
    other.send('peer.create', { role: 'controller', iceServers: [{ urls: Array(9).fill('stun:127.0.0.1:9') }] });
    await other.done(2);
    assert.equal(other.events.find(e => e.type === 'worker.error')?.code, 'invalid_message');
  } finally { await other.dispose(); }
});

test('candidate queue is bounded and malformed native SDP cleans up', { timeout: 30000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker);
    const candidate = { candidate: 'candidate:1 1 UDP 2122260223 127.0.0.1 49152 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    for (let i = 0; i < 128; ++i) {
      const id = worker.send('peer.addCandidate', candidate);
      await worker.wait(e => e.type === 'peer.candidateQueued' && e.requestId === id);
    }
    worker.send('peer.addCandidate', candidate);
    await worker.done(2);
    assert.equal(worker.events.find(e => e.type === 'peer.error')?.code, 'candidate_queue_full');
    assert.ok(worker.events.some(e => e.type === 'peer.closed'));
  } finally { await worker.dispose(); }
  const other = new Worker();
  try {
    await create(other);
    other.send('peer.setDescription', { descriptionType: 'offer', sdp: 'not an SDP' });
    await other.done(2);
    assert.equal(other.events.find(e => e.type === 'peer.error')?.code, 'description_failed');
    assert.ok(other.events.some(e => e.type === 'peer.closed'));
  } finally { await other.dispose(); }
});

test('host fps bounds and controller capture rules are checked before initialization', { timeout: 15000 }, async () => {
  for (const fields of [
    { role: 'host', iceServers: [], capture: { fps: 0 } },
    { role: 'host', iceServers: [], capture: { fps: 61 } },
    { role: 'host', iceServers: [], capture: { fps: 15, startAfterOffer: 'yes' } },
    { role: 'controller', iceServers: [], capture: { fps: 15 } },
    { role: 'host', iceServers: [] },
  ]) {
    const worker = new Worker();
    try {
      worker.send('peer.create', fields); await worker.done(2);
      assert.equal(worker.events.find(e => e.type === 'worker.error')?.code, 'invalid_message');
      assert.ok(!worker.events.some(e => e.type === 'peer.created'));
    } finally { await worker.dispose(); }
  }
});

test('unknown fields, reused request IDs and invalid candidate bytes fail closed', { timeout: 25000 }, async () => {
  for (const command of [
    ['peer.offer', { unexpected: true }],
    ['peer.addCandidate', { candidate: 'not a candidate', sdpMid: '0', sdpMLineIndex: 0 }],
    ['peer.addCandidate', { candidate: 'x'.repeat(16385), sdpMid: '0', sdpMLineIndex: 0 }],
    ['peer.close', { requestId: 'r1' }],
  ]) {
    const worker = new Worker();
    try {
      await create(worker); worker.send(...command); await worker.done(2);
      assert.ok(worker.events.some(e => e.type === 'peer.error' && e.fatal === true));
      assert.ok(worker.events.some(e => e.type === 'peer.closed'));
    } finally { await worker.dispose(); }
  }
});

test('an oversized line tears down already-running host capture', { timeout: 15000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker, 'host');
    worker.child.stdin.write('x'.repeat(6400001));
    await worker.done(2);
    assert.equal(worker.events.find(e => e.type === 'peer.error')?.code, 'message_too_large');
    assert.ok(worker.events.some(e => e.type === 'peer.closed'));
  } finally { await worker.dispose(); }
});

test('lost stdout owner stops capture and exits without awaiting pipe delivery', { timeout: 15000 }, async () => {
  const worker = new Worker();
  try {
    await create(worker, 'host');
    worker.child.stdout.destroy();
    await worker.done(2);
  } finally { await worker.dispose(); }
});
