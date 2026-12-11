import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { WebSocket, WebSocketServer } from 'ws';
import { AgentClient, type ConnectionState } from '../src/client.js';
import type { Frame } from '../src/crypto.js';
import { generateDeviceKeyPair, wrapCEK } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { SelfHostedSequenceRecovery } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-recovery.js';
import { SEQUENCE_RECOVERY, type SequenceFrame } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

declare global { interface Window {
  sequenceReceived: number;
  sequenceClient: { AgentClient: typeof AgentClient };
  sequenceTest: { client: AgentClient; frames: Frame[]; states: Array<{ state: ConnectionState; detail: string }>;
    decryptHeld?: boolean; releaseDecrypt?: () => void; encryptHeld?: boolean; releaseEncrypt?: () => void; sendResults?: string[] };
} }

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 3000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`Timed out: ${label}`);
}

// Synthetic HTTP/WebSocket peer and in-memory native encryption only. No CLI,
// engine home, official account, Keychain or actual computer bridge is used.
async function fixture(t: TestContext, options: { lookup?: 'absent' | 'serve' | 'busy' | 'drop' } = {}) {
  const requests = { lookups: 0, singles: 0 };
  const script = await build({ entryPoints: [fileURLToPath(new URL('../src/client.ts', import.meta.url))], bundle: true,
    format: 'iife', globalName: 'sequenceClient', platform: 'browser', write: false,
    plugins: [{ name: 'unused-node-imports', setup(build) {
      build.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false }));
    } }],
  });
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} },
    { accountScope: 'selfhost:queue-test', engine: 'cc', persistence: memorySessionKeyPersistence() });
  let peerKey = '', keyHeld = false, releaseKey!: () => void;
  const heldKey = new Promise<void>(resolve => { releaseKey = resolve; });
  let epoch = 'epoch-1';
  let codec = new EnvelopeCodec(keys, () => true, 'bridge', epoch);
  const receiver = new SelfHostedSequenceRecovery(keys, () => ({ accountScope: 'selfhost:queue-test', engine: 'cc',
    bridgeId: 'bridge', sourceDeviceId: 'bridge', bridgeEpoch: epoch, peerRevision: 1,
    peers: [{ deviceId: 'sender', publicKey: peerKey }] }));
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Sequence queue fixture</title>'); return; }
    if (req.url === '/api/v1/e2e/policy') { res.end(JSON.stringify({ enabled: true, accountScope: 'selfhost:queue-test' })); return; }
    if (req.url === '/api/v1/cc/device-keys') {
      let body = ''; for await (const chunk of req) body += chunk;
      peerKey = (JSON.parse(body) as { publicKey: string }).publicKey; res.end('{}'); return;
    }
    if (req.url?.startsWith('/api/v1/cc/peer-keys?')) {
      res.end(JSON.stringify({ revision: 1, peers: [{ deviceId: 'bridge', publicKey: identity.publicKeyB64 }] })); return;
    }
    if (req.url === '/api/v1/cc/session-keys/lookup' && options.lookup && options.lookup !== 'absent') {
      requests.lookups++;
      if (options.lookup === 'busy') { res.statusCode = 429; res.end('{"error":"rate_limited"}'); return; }
      if (options.lookup === 'drop') { req.socket.destroy(); return; }
      let body = ''; for await (const chunk of req) body += chunk;
      const wanted = (JSON.parse(body) as { requests: Array<{ sessionId: string; keyRevision: number }> }).requests;
      res.end(JSON.stringify({ keys: wanted.map(({ sessionId }) => ({ sessionId, keyRevision: 1, peerRevision: 1, bridgeId: 'bridge',
        bridgePublicKey: identity.publicKeyB64, wrappedCek: wrapCEK(keys.cekFor(sessionId), peerKey, sessionId) })) })); return;
    }
    if (req.url?.startsWith('/api/v1/cc/session-keys?')) {
      requests.singles++;
      const sessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId')!;
      if (sessionId === 'held') { keyHeld = true; await heldKey; }
      res.end(JSON.stringify({ sessionId, keyRevision: 1, peerRevision: 1, bridgeId: 'bridge',
        bridgePublicKey: identity.publicKeyB64, wrappedCek: wrapCEK(keys.cekFor(sessionId), peerKey, sessionId) })); return;
    }
    res.statusCode = 404; res.end('{}');
  });
  const sockets: WebSocket[] = [], outbound: Frame[] = [];
  const ws = new WebSocketServer({ server });
  ws.on('connection', socket => { sockets.push(socket); socket.on('message', value => outbound.push(JSON.parse(value.toString()) as Frame)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const executable = configured ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  const page = await browser.newPage();
  await page.addInitScript(`
    window.sequenceReceived = 0;
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) { super(...args); this.addEventListener('message', () => { window.sequenceReceived++; }); }
    };
  `);
  t.after(async () => {
    releaseKey(); await browser.close(); for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await page.goto(origin); await page.addScriptTag({ content: script.outputFiles[0]!.text });
  // tsx preserves callback names in page.evaluate with this harmless helper.
  await page.addScriptTag({ content: 'globalThis.__name = value => value;' });
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:00Z'));
  await page.evaluate(async origin => {
    const frames: Frame[] = [], states: Array<{ state: ConnectionState; detail: string }> = [];
    const client = new window.sequenceClient.AgentClient({ version: 1, serverUrl: origin, accountScope: 'selfhost:queue-test',
      web: { deviceId: 'sender', token: 'synthetic-token-with-at-least-thirty-two-characters', bridges: { cc: 'bridge' } } }, 'cc',
    { frame: frame => { frames.push(frame); }, state: (state, detail) => { states.push({ state, detail }); }, unknown() {} });
    window.sequenceTest = { client, frames, states }; await client.start();
  }, origin);
  await until(() => outbound.some(frame => frame.type === 'selfhost_auth'), 'Web authentication');
  let sent = 0;
  const send = (frame: Frame) => { sent++; sockets.at(-1)!.send(JSON.stringify(frame)); };
  const delivered = () => until(() => page.evaluate(count => window.sequenceReceived === count, sent), 'all queued controls reached the browser');
  const snapshot = (sessionIds: string[]) => {
    for (const sessionId of sessionIds) keys.cekFor(sessionId);
    send(codec.encryptOutbound({ type: 'cc_snapshot', e2ePeerRevision: 1,
      sessions: sessionIds.map(sessionId => ({ sessionId, title: `Synthetic ${sessionId}`, projectPath: '/synthetic', recentMessages: [] })) }) as Frame);
  };
  const hello = (epoch = 'epoch-1') => send({ type: 'cc_hello', bridgeId: 'bridge', sourceDeviceId: 'bridge',
    e2eBridgeEpoch: epoch, sequenceRecovery: SEQUENCE_RECOVERY });
  send({ type: 'selfhost_ready', engine: 'cc', bridgeId: 'bridge', deviceId: 'sender', epoch: 'relay-1', peerRevision: 1, status: 'ready' });
  hello(); snapshot([]);
  const nextSequence = async (type: string, index = 0, timeout = 3000) => {
    const matching = () => outbound.filter(frame => (frame.frame as Frame | undefined)?.type === type);
    await until(() => matching().length > index, type, timeout);
    return matching()[index]!.frame as SequenceFrame;
  };
  const begin = await nextSequence('selfhost_sequence_begin');
  const challenge = receiver.handle(begin);
  return { page, outbound, sockets, send, delivered, snapshot, hello, receiver, challenge, nextSequence, requests,
    setEpoch: (value: string) => { epoch = value; codec = new EnvelopeCodec(keys, () => true, 'bridge', epoch); },
    keyHeld: () => keyHeld, releaseKey, holdSnapshot: async (count = 400) => {
      snapshot(['held', ...Array.from({ length: count - 1 }, (_, i) => `synthetic-${i}`)]);
      await until(() => keyHeld, 'snapshot is waiting on its first session key');
    } };
}

async function canSend(page: Page): Promise<boolean> { return page.evaluate(() => window.sequenceTest.client.canSend); }

test('a missing sequence challenge starts a fresh exchange on the same socket and requires a fresh proof before sending', { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  // A slow link or a computer between catalogs never answered: the client
  // abandons that exchange and starts another on the same socket.
  const begin = await f.nextSequence('selfhost_sequence_begin', 1, 25_000);
  assert.equal(f.sockets.length, 1, 'no reconnect (it would force the computer to republish its catalog)');
  assert.equal(await canSend(f.page), false);
  assert.notEqual(begin.requestId, f.challenge.requestId);
  const fresh = f.receiver.handle(begin);
  // The abandoned exchange's late challenge is ignored, never answered.
  f.send(f.challenge); await f.delivered();
  assert.equal(f.outbound.filter(frame => (frame.frame as Frame | undefined)?.type === 'selfhost_sequence_confirm').length, 0);
  f.send(fresh);
  const confirm = await f.nextSequence('selfhost_sequence_confirm');
  assert.equal(confirm.requestId, begin.requestId);
  f.send(f.receiver.handle(confirm));
  await until(() => canSend(f.page), 'verified proof from the fresh exchange');
  assert.equal(await errorDetail(f.page), undefined);
});

test('sequence proof completes while a large encrypted snapshot is awaiting a session key', { timeout: 30_000 }, async t => {
  const f = await fixture(t); await f.holdSnapshot(); f.snapshot([]); f.send(f.challenge);
  const confirm = await f.nextSequence('selfhost_sequence_confirm');
  f.send(f.receiver.handle(confirm));
  await until(() => canSend(f.page), 'authenticated readiness before the held directory finishes');
  assert.equal(f.keyHeld(), true);
  assert.equal(await f.page.evaluate(() => window.sequenceTest.frames.filter(frame => frame.type === 'cc_snapshot').length), 1);
  f.releaseKey();
  await until(() => f.page.evaluate(() => window.sequenceTest.frames.filter(frame => frame.type === 'cc_snapshot').length === 3), 'queued snapshots still arrive in data order');
  assert.deepEqual(await f.page.evaluate(() => window.sequenceTest.frames.filter(frame => frame.type === 'cc_snapshot')
    .map(frame => Array.isArray(frame.sessions) ? frame.sessions.length : -1)), [0, 400, 0]);
  assert.equal(await canSend(f.page), true);
  assert.equal(f.outbound.some(frame => frame.type === 'selfhost_send'), false, 'sequence recovery never sends a business command');
});

async function storedSequence(page: Page): Promise<unknown> {
  return page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const opening = indexedDB.open('nexting-selfhost-client-v1', 1);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const request = db.transaction('private', 'readonly').objectStore('private')
        .get(`sequence:${JSON.stringify([location.origin, 'selfhost:queue-test', 'sender', 'cc'])}`);
      request.onsuccess = () => { resolve(request.result); db.close(); };
      request.onerror = () => { reject(request.error); db.close(); };
    };
  }));
}

async function holdNextDecrypt(page: Page): Promise<void> {
  await page.evaluate(() => {
    const original = crypto.subtle.decrypt.bind(crypto.subtle);
    crypto.subtle.decrypt = async (...args: Parameters<SubtleCrypto['decrypt']>) => {
      crypto.subtle.decrypt = original;
      window.sequenceTest.decryptHeld = true;
      await new Promise<void>(resolve => { window.sequenceTest.releaseDecrypt = resolve; });
      return original(...args);
    };
  });
}

async function heldFloor(f: Awaited<ReturnType<typeof fixture>>): Promise<SequenceFrame> {
  f.send(f.challenge);
  const floor = f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm'));
  await holdNextDecrypt(f.page); f.send(floor);
  await until(() => f.page.evaluate(() => window.sequenceTest.decryptHeld === true), 'floor decrypt is held');
  return floor;
}

async function releaseDecrypt(page: Page): Promise<void> { await page.evaluate(() => window.sequenceTest.releaseDecrypt?.()); }
async function errorDetail(page: Page): Promise<string | undefined> {
  return page.evaluate(() => window.sequenceTest.states.find(value => value.state === 'error')?.detail);
}

test('a challenge arriving at the original 15-second deadline is still rejected, then a fresh exchange starts', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.page.clock.setFixedTime(new Date('2026-01-01T00:00:15Z')); f.send(f.challenge);
  const begin = await f.nextSequence('selfhost_sequence_begin', 1, 8000);
  assert.notEqual(begin.requestId, f.challenge.requestId);
  assert.equal(await canSend(f.page), false); assert.equal(await storedSequence(f.page), undefined);
  assert.equal(f.outbound.some(frame => (frame.frame as Frame | undefined)?.type === 'selfhost_sequence_confirm'), false);
  assert.equal(await errorDetail(f.page), undefined, 'a late reply is not a protocol violation');
  assert.equal(f.sockets.length, 1);
});

test('expiry during floor decryption cannot persist a floor or publish readiness', { timeout: 15_000 }, async t => {
  const f = await fixture(t); await heldFloor(f);
  await f.page.clock.setFixedTime(new Date('2026-01-01T00:00:15Z')); await releaseDecrypt(f.page);
  await f.nextSequence('selfhost_sequence_begin', 1, 8000);
  assert.equal(await storedSequence(f.page), undefined); assert.equal(await canSend(f.page), false);
  assert.equal(await errorDetail(f.page), undefined);
});

for (const change of ['epoch', 'peer', 'relay', 'offline'] as const) {
  test(`${change} change fences in-flight floor and old snapshot before accepting a fresh exchange`, { timeout: 20_000 }, async t => {
    const f = await fixture(t); await f.holdSnapshot(1); await heldFloor(f);
    if (change === 'epoch') { f.setEpoch('epoch-2'); f.hello('epoch-2'); }
    if (change === 'peer') {
      f.send({ type: 'e2e_peer_keys_changed', revision: 1 });
      f.send({ type: 'selfhost_status', engine: 'cc', bridgeId: 'bridge', epoch: 'relay-1', status: 'ready' });
    }
    if (change === 'relay') f.send({ type: 'selfhost_ready', engine: 'cc', bridgeId: 'bridge', deviceId: 'sender',
      epoch: 'relay-2', peerRevision: 1, status: 'ready' });
    if (change === 'offline') {
      f.send({ type: 'selfhost_status', engine: 'cc', bridgeId: 'bridge', epoch: 'relay-1', status: 'offline' });
      f.send({ type: 'selfhost_status', engine: 'cc', bridgeId: 'bridge', epoch: 'relay-1', status: 'ready' });
    }
    await f.delivered(); await releaseDecrypt(f.page); f.releaseKey(); f.snapshot([]);
    const begin = await f.nextSequence('selfhost_sequence_begin', 1);
    assert.equal(await canSend(f.page), false); assert.equal(await storedSequence(f.page), undefined);
    assert.equal(await f.page.evaluate(() => window.sequenceTest.frames.some(frame => Array.isArray(frame.sessions) && frame.sessions.length === 1)), false,
      'a key response from the prior control generation must not publish its snapshot');
    f.send(f.receiver.handle(begin));
    f.send(f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm', 1)));
    await until(() => canSend(f.page), 'fresh exchange can complete');
    assert.equal(typeof await storedSequence(f.page), 'number'); assert.equal(await errorDetail(f.page), undefined);
  });
}

for (const [name, invalid, message] of [
  ['downgrade', { type: 'e2e_policy', enabled: false }, 'Encryption downgrade refused'],
  ['relay identity', { type: 'selfhost_ready', engine: 'cc', bridgeId: 'foreign', deviceId: 'sender', epoch: 'relay-1' }, 'Wrong connection identity'],
  ['status identity', { type: 'selfhost_status', engine: 'cc', bridgeId: 'foreign', epoch: 'relay-1', status: 'offline' }, 'Wrong connection status identity'],
  ['bridge identity', { type: 'cc_hello', bridgeId: 'foreign', e2eBridgeEpoch: 'epoch-2' }, 'Bridge handshake is missing its identity'],
] as const) {
  test(`${name} violation cannot be hidden by a later control generation`, { timeout: 15_000 }, async t => {
    const f = await fixture(t); await heldFloor(f);
    // Both controls queue behind the held floor. The second invalidates the
    // first control's async fence, but must never cancel protocol validation.
    f.send(invalid); f.send({ type: 'e2e_peer_keys_changed', revision: 2 });
    await f.delivered(); await releaseDecrypt(f.page);
    await until(async () => (await errorDetail(f.page)) === message, 'connection fails on the original protocol violation');
    assert.equal(await canSend(f.page), false); assert.equal(await storedSequence(f.page), undefined);
  });
}

test('a stopped socket cannot publish a late floor or snapshot into a newly started client', { timeout: 20_000 }, async t => {
  const f = await fixture(t); await f.holdSnapshot(1); await heldFloor(f);
  await f.page.evaluate(async () => { window.sequenceTest.client.stop(); await window.sequenceTest.client.start(); });
  await until(() => f.outbound.filter(frame => frame.type === 'selfhost_auth').length === 2, 'replacement socket authenticated');
  await releaseDecrypt(f.page); f.releaseKey();
  f.send({ type: 'selfhost_ready', engine: 'cc', bridgeId: 'bridge', deviceId: 'sender', epoch: 'relay-2', peerRevision: 1, status: 'ready' });
  f.hello(); f.snapshot([]);
  const begin = await f.nextSequence('selfhost_sequence_begin', 1);
  assert.equal(await storedSequence(f.page), undefined); assert.equal(await canSend(f.page), false);
  f.send(f.receiver.handle(begin));
  f.send(f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm', 1)));
  await until(() => canSend(f.page), 'new socket authenticates independently');
  assert.equal(await f.page.evaluate(() => window.sequenceTest.frames.some(frame => Array.isArray(frame.sessions) && frame.sessions.length === 1)), false);
  assert.equal(await errorDetail(f.page), undefined);
});

test('a replayed completed floor fails closed without changing the persisted counter', { timeout: 15_000 }, async t => {
  const f = await fixture(t); f.send(f.challenge);
  const floor = f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm')); f.send(floor);
  await until(() => canSend(f.page), 'first proof completes');
  const before = await storedSequence(f.page); f.send(floor);
  await until(async () => (await errorDetail(f.page)) === 'Unexpected sequence synchronization response', 'one-use floor protection');
  assert.equal(await canSend(f.page), false); assert.equal(await storedSequence(f.page), before);
});

test('a fast-lane challenge with another source identity cannot advance storage', { timeout: 15_000 }, async t => {
  const f = await fixture(t); await f.holdSnapshot(1);
  f.send({ ...f.challenge, sourceDeviceId: 'another-computer' });
  await until(async () => (await errorDetail(f.page)) === 'Wrong sequence synchronization identity', 'authenticated sequence scope remains mandatory');
  assert.equal(await canSend(f.page), false); assert.equal(await storedSequence(f.page), undefined);
  assert.equal(f.outbound.some(frame => (frame.frame as Frame | undefined)?.type === 'selfhost_sequence_confirm'), false);
});

test('pending encryption and queued sends cannot cross offline recovery on the same socket and epoch', { timeout: 20_000 }, async t => {
  const f = await fixture(t); f.send(f.challenge);
  f.send(f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm')));
  await until(() => canSend(f.page), 'initial proof completes');
  f.releaseKey(); f.snapshot(['held']);
  await until(() => f.page.evaluate(() => window.sequenceTest.frames.some(frame => Array.isArray(frame.sessions) && frame.sessions.length === 1)), 'send session key is cached');
  await f.page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      crypto.subtle.encrypt = original; window.sequenceTest.encryptHeld = true;
      await new Promise<void>(resolve => { window.sequenceTest.releaseEncrypt = resolve; });
      return original(...args);
    };
    const results: string[] = []; window.sequenceTest.sendResults = results;
    for (const requestId of ['already-encrypting', 'still-queued']) {
      void window.sequenceTest.client.send({ type: 'cc_send', sessionId: 'held', requestId, content: 'Synthetic unsent input' })
        .then(() => { results.push('sent'); }, error => { results.push(String(error.message)); });
    }
  });
  await until(() => f.page.evaluate(() => window.sequenceTest.encryptHeld === true), 'first send encryption is held');
  f.send({ type: 'selfhost_status', engine: 'cc', bridgeId: 'bridge', epoch: 'relay-1', status: 'offline' });
  f.send({ type: 'selfhost_status', engine: 'cc', bridgeId: 'bridge', epoch: 'relay-1', status: 'ready' });
  f.snapshot([]);
  f.send(f.receiver.handle(await f.nextSequence('selfhost_sequence_begin', 1)));
  f.send(f.receiver.handle(await f.nextSequence('selfhost_sequence_confirm', 1)));
  await until(() => canSend(f.page), 'same socket and epoch recover with a new proof');
  await f.page.evaluate(() => window.sequenceTest.releaseEncrypt?.());
  await until(() => f.page.evaluate(() => window.sequenceTest.sendResults?.length === 2), 'both previous-generation sends are rejected');
  assert.deepEqual(await f.page.evaluate(() => window.sequenceTest.sendResults), [
    'Connection changed before sending; your draft is safe', 'Connection changed before sending; your draft is safe',
  ]);
  assert.equal(f.outbound.some(frame => frame.type === 'selfhost_send'), false);
});

test('a large snapshot fetches its session keys in one batch request', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { lookup: 'serve' });
  const singlesBefore = f.requests.singles;
  f.snapshot(Array.from({ length: 50 }, (_, i) => `batched-${i}`));
  await until(() => f.page.evaluate(() => window.sequenceTest.frames.filter(frame => frame.type === 'cc_snapshot'
    && Array.isArray(frame.sessions) && frame.sessions.length === 50).length === 1), 'batched snapshot decrypted');
  assert.equal(f.requests.lookups, 1);
  assert.equal(f.requests.singles, singlesBefore);
});

test('a busy server reconnects instead of failing the pairing', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { lookup: 'busy' });
  const socketsBefore = f.sockets.length;
  f.snapshot(Array.from({ length: 20 }, (_, i) => `busy-${i}`));
  await until(() => f.page.evaluate(() => window.sequenceTest.states.some(entry => entry.state === 'offline' && entry.detail.includes('busy'))), 'busy notice');
  assert.equal(await f.page.evaluate(() => window.sequenceTest.states.some(entry => entry.state === 'error')), false);
  await until(() => f.sockets.length > socketsBefore, 'automatic reconnect');
});

test('a request lost to the network reconnects instead of failing the pairing', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { lookup: 'drop' });
  const socketsBefore = f.sockets.length;
  f.snapshot(Array.from({ length: 20 }, (_, i) => `dropped-${i}`));
  await until(() => f.page.evaluate(() => window.sequenceTest.states.some(entry => entry.state === 'offline' && entry.detail.includes('Reconnecting'))), 'network notice');
  assert.equal(await f.page.evaluate(() => window.sequenceTest.states.some(entry => entry.state === 'error')), false);
  await until(() => f.sockets.length > socketsBefore, 'automatic reconnect');
});

test('a backgrounded phone neither retries the exchange nor closes its socket; returning restarts it', { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => window.sequenceTest.client.pause());
  // Past the 15 s deadline and the 2 s retry: nothing happens while paused.
  await new Promise(resolve => setTimeout(resolve, 19_000));
  assert.equal(f.outbound.filter(frame => (frame.frame as Frame | undefined)?.type === 'selfhost_sequence_begin').length, 1);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0]!.readyState, WebSocket.OPEN);
  await f.page.evaluate(() => window.sequenceTest.client.resume());
  await until(() => f.sockets.length === 2, 'returning replaces the stalled exchange', 5000);
});
