// A relay that swaps the computer's bridge key in its key directory must not
// be believed by a phone paired with a hosted (`#pair=v2`) code: the phone
// refuses to synchronize and does not store the relay's key as its pin.
// Synthetic HTTP/WebSocket relay and in-memory keys only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentClient, ConnectionState } from '../src/client.js';
import type { Frame } from '../src/crypto.js';
import { generateDeviceKeyPair, type DeviceKeyPair } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { SEQUENCE_RECOVERY } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

declare global { interface Window {
  pinClient: { AgentClient: typeof AgentClient };
  pinTest: { client: AgentClient; states: Array<{ state: ConnectionState; detail: string }> };
} }
async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`Timed out: ${label}`);
}

async function fixture(t: TestContext, bridge: DeviceKeyPair, relayKey: string, pinnedKey: string) {
  const approvals: Array<Record<string, string>> = [];
  // The real computer's bridge: its catalog is authentic either way.
  const keys = new SessionKeyStore({ load: () => bridge, save() {} }, { accountScope: 'hosted:pin-test', engine: 'cc', persistence: memorySessionKeyPersistence() });
  const codec = new EnvelopeCodec(keys, () => true, 'bridge', 'epoch-1');
  const script = await build({ entryPoints: [fileURLToPath(new URL('../src/client.ts', import.meta.url))], bundle: true,
    format: 'iife', globalName: 'pinClient', platform: 'browser', write: false,
    plugins: [{ name: 'unused-node-imports', setup(build) {
      build.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false }));
    } }],
  });
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Pin fixture</title>'); return; }
    if (req.url === '/api/v1/e2e/policy') { res.end(JSON.stringify({ enabled: true, accountScope: 'hosted:pin-test' })); return; }
    if (req.url === '/api/v1/cc/device-keys') { for await (const _ of req) { /* drain */ } res.end('{}'); return; }
    if (req.url === '/api/v1/cc/device-approval') {
      let body = ''; for await (const chunk of req) body += chunk;
      approvals.push(JSON.parse(body)); res.statusCode = 202; res.end('{}'); return;
    }
    if (req.url?.startsWith('/api/v1/cc/peer-keys?')) {
      // The relay under test answers with the key of its choice.
      res.end(JSON.stringify({ revision: 1, peers: [{ deviceId: 'bridge', publicKey: relayKey }] })); return;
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
  t.after(async () => {
    await browser.close(); for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await page.goto(origin); await page.addScriptTag({ content: script.outputFiles[0]!.text });
  await page.addScriptTag({ content: 'globalThis.__name = value => value;' });
  await page.evaluate(async ({ origin, pinnedKey }) => {
    const states: Array<{ state: ConnectionState; detail: string }> = [];
    const client = new window.pinClient.AgentClient({ version: 1, serverUrl: origin, accountScope: 'hosted:pin-test', computerId: 'AAAAAAAAAAAAAAAA',
      bridgeKeys: { cc: pinnedKey }, pairingSecret: 'S'.repeat(43), web: { deviceId: 'phone', token: 'synthetic-token-with-at-least-thirty-two-characters', bridges: { cc: 'bridge' } } }, 'cc',
    { frame() {}, state: (state, detail) => { states.push({ state, detail }); }, unknown() {} });
    window.pinTest = { client, states }; await client.start();
  }, { origin, pinnedKey });
  await until(() => outbound.some(frame => frame.type === 'selfhost_auth'), 'phone authentication');
  const auth = outbound.find(frame => frame.type === 'selfhost_auth')!;
  const send = (frame: Frame) => sockets.at(-1)!.send(JSON.stringify(frame));
  send({ type: 'selfhost_ready', engine: 'cc', bridgeId: 'bridge', deviceId: 'phone', epoch: 'relay-1', peerRevision: 1, status: 'ready' });
  send({ type: 'cc_hello', bridgeId: 'bridge', sourceDeviceId: 'bridge', e2eBridgeEpoch: 'epoch-1', sequenceRecovery: SEQUENCE_RECOVERY });
  send(codec.encryptOutbound({ type: 'cc_snapshot', e2ePeerRevision: 1, sessions: [] }) as Frame);
  const storedPin = () => page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const opening = indexedDB.open('nexting-selfhost-client-v1', 1);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const found: unknown[] = [];
      const cursor = db.transaction('private', 'readonly').objectStore('private').openCursor();
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const at = cursor.result;
        if (!at) { resolve(found); db.close(); return; }
        if (String(at.key).startsWith('bridge-key:')) found.push(at.value);
        at.continue();
      };
    };
  }));
  return { page, outbound, auth, storedPin, approvals };
}

test('a relay that swaps the bridge key is refused and never becomes the pin', { timeout: 30_000 }, async t => {
  const bridge = generateDeviceKeyPair(), relay = generateDeviceKeyPair().publicKeyB64;
  const f = await fixture(t, bridge, relay, bridge.publicKeyB64);
  assert.equal(f.auth.computerId, 'AAAAAAAAAAAAAAAA', 'the phone names its computer');
  assert.equal(f.approvals.length, 1, 'the phone asked its computer to approve its key');
  assert.match(f.approvals[0]!.proof!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.approvals[0]!.deviceId, 'phone');
  await until(() => f.page.evaluate(() => window.pinTest.states.some(entry => entry.state === 'error')), 'refusal');
  const detail = await f.page.evaluate(() => window.pinTest.states.find(entry => entry.state === 'error')!.detail);
  assert.match(detail, /differs from your pairing code/);
  assert.equal(f.outbound.some(frame => frame.type === 'selfhost_sequence'), false, 'no key exchange with the substituted key');
  assert.deepEqual(await f.storedPin(), [], 'the relay key was not stored');
});

test('the key from the pairing code is accepted when the relay agrees, and is what gets stored', { timeout: 30_000 }, async t => {
  const bridge = generateDeviceKeyPair();
  const f = await fixture(t, bridge, bridge.publicKeyB64, bridge.publicKeyB64);
  await until(() => f.outbound.some(frame => frame.type === 'selfhost_sequence'), 'sequence exchange starts');
  assert.deepEqual(await f.storedPin(), [bridge.publicKeyB64]);
  assert.equal(await f.page.evaluate(() => window.pinTest.states.some(entry => entry.state === 'error')), false);
});
