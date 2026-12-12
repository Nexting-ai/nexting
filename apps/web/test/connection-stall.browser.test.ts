// Reproduction of the "paired, then ~45 minutes before the first session list"
// stall with synthetic peers only: the real relay service, the real browser
// AgentClient in Chromium, and a synthetic computer bridge that behaves like
// the native one (full ~1 MB encrypted catalog snapshots every few seconds,
// a forced rescan when the relay nudges it, a closed sequence gate while it
// rescans). The phone link is a shared, bandwidth-limited TCP proxy standing
// in for cellular + a public tunnel. No CLI, engine home, Keychain, network
// outside 127.0.0.1, or real session is involved.
import assert from 'node:assert/strict';
import { createServer as createNetServer, connect as netConnect, type Socket, type AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import type { AgentClient, ConnectionState } from '../src/client.js';
import type { Frame } from '../src/crypto.js';
import { generateDeviceKeyPair, wrapCEK } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { SelfHostedSequenceRecovery } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-recovery.js';
import { SEQUENCE_RECOVERY, isSequenceType } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';
import { initializeState } from '../../../packages/relay/src/state.js';
import { createAgentControlService } from '../../../packages/relay/src/server.js';
import { BRIDGE_PATHS } from '../../../packages/relay/src/protocol.js';

declare global { interface Window {
  stallClient: { AgentClient: typeof AgentClient };
  stall: { client: AgentClient; states: Array<{ state: ConnectionState; detail: string; at: number }>; snapshots: number };
} }

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createNetServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address() as AddressInfo; server.close(() => resolve(port)); });
});

/** One shared downlink for every phone connection (WebSocket and HTTPS), like
 * a single cellular link behind a tunnel. The uplink is not limited. */
function throttledProxy(target: number, bytesPerSecond: number) {
  // Fair share between connections, like TCP flows on one bottleneck.
  const pending = new Map<Socket, Buffer[]>();
  const sockets = new Set<Socket>();
  const tick = 20;
  const timer = setInterval(() => {
    let budget = bytesPerSecond * tick / 1000;
    while (budget > 0 && pending.size) {
      const share = Math.max(1024, Math.floor(budget / pending.size));
      for (const [socket, chunks] of pending) {
        if (socket.destroyed || !chunks.length) { pending.delete(socket); continue; }
        let allowance = Math.min(share, budget);
        while (allowance > 0 && chunks.length) {
          const head = chunks[0]!;
          const part = head.subarray(0, allowance);
          socket.write(part);
          allowance -= part.length; budget -= part.length;
          if (part.length === head.length) chunks.shift(); else chunks[0] = head.subarray(part.length);
        }
        if (!chunks.length) pending.delete(socket);
        if (budget <= 0) break;
      }
    }
  }, tick);
  const server = createNetServer(client => {
    const upstream = netConnect(target, '127.0.0.1');
    sockets.add(client); sockets.add(upstream);
    client.on('data', chunk => upstream.write(chunk));
    upstream.on('data', chunk => { const list = pending.get(client) ?? []; list.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk); pending.set(client, list); });
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on('close', end); upstream.on('close', end); client.on('error', end); upstream.on('error', end);
  });
  return { server, close: () => { clearInterval(timer); for (const socket of sockets) socket.destroy(); server.close(); } };
}

type BridgeOptions = { sessions: number; periodicMs: number; rescanMs: number };
/** Behaves like the native catalog bridge for the parts that matter here. */
async function syntheticBridge(origin: string, owner: Awaited<ReturnType<typeof initializeState>>, options: BridgeOptions) {
  const grant = owner.bridges.cc;
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} },
    { accountScope: owner.accountScope, engine: 'cc', persistence: memorySessionKeyPersistence() });
  const epoch = crypto.randomUUID();
  const codec = new EnvelopeCodec(keys, () => true, grant.bridgeId, epoch);
  const api = async (route: string, body?: unknown) => {
    const response = await fetch(origin + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${grant.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${route} ${response.status}`);
    return response.json() as Promise<Frame>;
  };
  await api('/api/v1/cc/device-keys', { deviceId: grant.bridgeId, deviceKind: 'bridge', publicKey: identity.publicKeyB64 });
  const ids = Array.from({ length: options.sessions }, (_, i) => `synthetic-${String(i).padStart(4, '0')}`);
  // ~2 KB of authenticated catalog per session: the observed 418-session
  // catalog is ~930 KB on the wire.
  const filler = 'synthetic preview text '.repeat(40);
  let directory: { revision: number; peers: Array<{ deviceId: string; publicKey: string }> } = { revision: 0, peers: [] };
  const wrapped = new Set<string>();
  let gateOpen = false;
  let stats = { snapshots: 0, forced: 0, rejectedSequence: 0, nudges: 0 };
  const recovery = new SelfHostedSequenceRecovery(keys, () => !gateOpen ? null : ({ accountScope: owner.accountScope, engine: 'cc',
    bridgeId: grant.bridgeId, sourceDeviceId: grant.accountDeviceId, bridgeEpoch: epoch, peerRevision: directory.revision, peers: directory.peers }));
  const ws = new WebSocket(origin.replace('http:', 'ws:') + BRIDGE_PATHS.cc, { headers: { authorization: `Bearer ${grant.token}` } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const sendSnapshot = () => {
    if (ws.readyState !== WebSocket.OPEN || !directory.revision) return;
    stats.snapshots++;
    ws.send(JSON.stringify(codec.encryptOutbound({ type: 'cc_snapshot', e2ePeerRevision: directory.revision,
      sessions: ids.map((sessionId, index) => ({ sessionId, title: `Synthetic session ${index}`, projectPath: '/synthetic/project',
        status: 'idle', lastActiveAt: new Date(Date.UTC(2026, 10, 30, 0, 0, index)).toISOString(),
        recentMessages: [{ role: 'user', text: filler }, { role: 'assistant', text: filler }] })) })));
  };
  let rescan: Promise<void> = Promise.resolve();
  // A peer change or relay nudge closes the sequence gate until a fresh
  // catalog with keys for every peer has been published (native pushSnapshot(true)).
  const forcedRescan = () => {
    gateOpen = false; stats.forced++;
    rescan = rescan.then(async () => {
      await new Promise(resolve => setTimeout(resolve, options.rescanMs));
      directory = await api(`/api/v1/cc/peer-keys?exclude=${grant.bridgeId}`) as typeof directory;
      const missing: Array<{ sessionId: string; keyRevision: number; peerRevision: number; keys: Array<{ deviceId: string; wrappedCek: string }> }> = [];
      for (const sessionId of ids) {
        const peers = directory.peers.filter(peer => !wrapped.has(`${sessionId}:${peer.deviceId}`));
        if (!peers.length) continue;
        missing.push({ sessionId, keyRevision: 1, peerRevision: directory.revision,
          keys: peers.map(peer => ({ deviceId: peer.deviceId, wrappedCek: wrapCEK(keys.cekFor(sessionId), peer.publicKey, sessionId) })) });
      }
      for (let start = 0; start < missing.length; start += 32) {
        await api('/api/v1/cc/session-keys/batch', { entries: missing.slice(start, start + 32) });
      }
      for (const entry of missing) for (const key of entry.keys) wrapped.add(`${entry.sessionId}:${key.deviceId}`);
      sendSnapshot();
      gateOpen = true;
    }).catch(() => {});
  };
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as Frame;
    if (frame.type === 'e2e_policy') { ws.send(JSON.stringify({ type: 'e2e_policy_ack', enabled: true, revision: 1 })); forcedRescan(); return; }
    if (frame.type === 'e2e_peer_keys_changed') { stats.nudges++; forcedRescan(); return; }
    if (frame.type === 'heartbeat_ack') {
      const readiness = frame.bridgeReadiness as { snapshotSynchronized?: boolean } | undefined;
      if (readiness?.snapshotSynchronized === false && gateOpen) forcedRescan();
      return;
    }
    if (isSequenceType(frame.type)) {
      try { ws.send(JSON.stringify(recovery.handle(frame))); } catch { stats.rejectedSequence++; }
    }
  });
  ws.send(JSON.stringify({ type: 'cc_hello', bridgeId: grant.bridgeId, accountDeviceId: grant.accountDeviceId,
    e2eBridgeEpoch: epoch, sequenceRecovery: SEQUENCE_RECOVERY, computerName: 'Synthetic Mac' }));
  const periodic = setInterval(() => { if (gateOpen) sendSnapshot(); }, options.periodicMs);
  const heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'heartbeat' })); }, 5000);
  return { get stats() { return stats; }, stop() { clearInterval(periodic); clearInterval(heartbeat); ws.terminate(); } };
}

async function scenario(t: TestContext, options: BridgeOptions & { bytesPerSecond: number }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-control-stall-'));
  const publicPort = await freePort(), relayPort = await freePort();
  const staticDirectory = path.join(root, 'static');
  await mkdir(staticDirectory);
  const script = await build({ entryPoints: [fileURLToPath(new URL('../src/client.ts', import.meta.url))], bundle: true,
    format: 'iife', globalName: 'stallClient', platform: 'browser', write: false,
    plugins: [{ name: 'unused-node-imports', setup(b) { b.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false })); } }] });
  // The service's CSP allows same-origin scripts only.
  await mkdir(path.join(staticDirectory, 'assets'));
  await writeFile(path.join(staticDirectory, 'assets', 'client.js'), 'globalThis.__name = value => value;\n' + script.outputFiles[0]!.text);
  await writeFile(path.join(staticDirectory, 'index.html'), '<!doctype html><title>Synthetic phone</title><script src="/assets/client.js"></script>');
  const owner = await initializeState(path.join(root, 'service'), `http://127.0.0.1:${publicPort}`, ['cc']);
  const service = await createAgentControlService({ dataDirectory: path.join(root, 'service'), publicUrl: owner.serverUrl, localUrl: `http://127.0.0.1:${relayPort}`, staticDirectory });
  await service.listen(relayPort);
  const proxy = throttledProxy(relayPort, options.bytesPerSecond);
  await new Promise<void>(resolve => proxy.server.listen(publicPort, '127.0.0.1', resolve));
  // The bridge runs on the computer and reaches the relay on its loopback origin.
  const local = `http://127.0.0.1:${publicPort}`;
  const bridge = await syntheticBridge(`http://127.0.0.1:${relayPort}`, owner, options);
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const executable = configured ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    bridge.stop(); await browser.close(); proxy.close(); await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const pairing = { version: 1 as const, serverUrl: local, accountScope: owner.accountScope,
    web: { token: owner.web.token, deviceId: owner.web.deviceId, bridges: { cc: owner.bridges.cc.bridgeId } } };
  /** A phone in its own browser context (its own storage and tab lock). */
  /** Pair another phone through an owner invitation (its own device key). */
  const pairPhone = async () => {
    const issued = await fetch(`http://127.0.0.1:${relayPort}/selfhost/invitations`, { method: 'POST',
      headers: { authorization: `Bearer ${owner.adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ engines: ['cc'], label: 'Second phone' }) });
    const code = new URLSearchParams(new URL(String((await issued.json() as Frame).url)).hash.slice(1)).get('invite')!;
    const device = await (await fetch(`http://127.0.0.1:${relayPort}/selfhost/invitations/redeem`, { method: 'POST', headers: { authorization: `Bearer ${code}` } })).json() as Frame;
    return { ...pairing, web: { token: String(device.token), deviceId: String(device.deviceId), bridges: device.bridges as { cc: string } } };
  };
  const openPhone = async (phone = pairing) => {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(`
      window.wire = [];
      const NativeWebSocket = window.WebSocket;
      const at = () => Math.round(performance.now() / 1000);
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener('close', event => window.wire.push('close:' + event.code + '@' + at()));
          this.addEventListener('message', event => { try { const f = JSON.parse(event.data);
            window.wire.push('<' + (f.type === 'cc_snapshot' ? 'catalog' : f.type + (f.status ? ':' + f.status : '')) + '@' + at()); } catch {} });
        }
        send(data) { try { const f = JSON.parse(data); window.wire.push('>' + (f.frame?.type ?? f.type) + '@' + at()); } catch {} return super.send(data); }
      };
    `);
    await page.goto(local + '/');
    await page.waitForFunction(() => !!window.stallClient);
    await page.evaluate(async pairing => {
      const states: Window['stall']['states'] = [];
      const client = new window.stallClient.AgentClient(pairing, 'cc', {
        frame: frame => { if (frame.type === 'cc_snapshot') window.stall.snapshots++; },
        state: (state, detail) => { states.push({ state, detail, at: Date.now() }); }, unknown() {} });
      window.stall = { client, states, snapshots: 0 };
      await client.start();
    }, phone);
    return page;
  };
  const started = Date.now();
  const page = await openPhone();
  return { page, bridge, started, openPhone, pairPhone };
}

const syncedWithin = async (page: import('playwright').Page, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evaluate(() => window.stall.client.canSend)) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
};

const report = async (page: import('playwright').Page) => ({
  states: [...new Set(await page.evaluate(() => window.stall.states.map(s => `${s.state}:${s.detail}`)))].join(' | '),
  wire: await page.evaluate(() => (window as unknown as { wire: string[] }).wire.join(' ')),
  catalogs: await page.evaluate(() => window.stall.snapshots),
});
const SLOW_LINK = { sessions: 418, periodicMs: 6000, rescanMs: 1500, bytesPerSecond: 160_000 };

// 418 sessions (the real catalog), a full catalog every 6 s (the cadence in
// the computer's log while the phone was stuck), 160 KB/s to the phone.
// Before the fix this never became ready (reconnect loop, see PR).
test('a phone on a slow link finishes the encrypted handshake while the computer keeps pushing large catalogs', { timeout: 120_000 }, async t => {
  const { page, bridge, started } = await scenario(t, SLOW_LINK);
  const ready = await syncedWithin(page, 60_000);
  const elapsed = Date.now() - started;
  const seen = await report(page);
  t.diagnostic(`ready=${ready} after ${elapsed} ms; phone decrypted ${seen.catalogs} catalogs; bridge ${JSON.stringify(bridge.stats)}`);
  t.diagnostic(`states: ${seen.states}`); t.diagnostic(`wire: ${seen.wire}`);
  assert.equal(ready, true, 'the session list must become usable without user action');
  // Bandwidth-bound: one ~1.2 MB catalog at 160 KB/s plus the exchange (a
  // loaded test machine adds the synthetic computer's own rescan time).
  assert.ok(elapsed < 45_000, `ready took ${elapsed} ms`);
  // The exchange's replies never wait behind another catalog.
  const at = (marker: string) => Number(/@(\d+)/.exec(seen.wire.slice(seen.wire.lastIndexOf(marker)))![1]);
  assert.ok(at('<selfhost_sequence_floor') - at('>selfhost_sequence_begin') <= 3, seen.wire);
  assert.ok(bridge.stats.forced <= 2, `only pairing and this phone's key registration may force a rescan (forced ${bridge.stats.forced})`);
  assert.equal(seen.wire.includes('close:'), false, 'the socket is never torn down while synchronizing');
});

test('reconnecting phones reuse the current catalog: no rescan, other phones stay ready', { timeout: 300_000 }, async t => {
  const { page, bridge, openPhone, pairPhone } = await scenario(t, SLOW_LINK);
  assert.equal(await syncedWithin(page, 60_000), true, 'first phone ready');
  // Pairing a new phone is a real peer change: every phone re-proves once.
  const second = await openPhone(await pairPhone());
  const secondReady = await syncedWithin(second, 90_000);
  if (!secondReady) { const r = await report(second); t.diagnostic(`second: ${r.states} || ${r.wire}`); const f = await report(page); t.diagnostic(`first: ${f.states} || ${f.wire.slice(-1500)}; bridge ${JSON.stringify(bridge.stats)}`); }
  assert.equal(secondReady, true, 'second phone ready');
  const firstReady = await syncedWithin(page, 90_000);
  if (!firstReady) { const f = await report(page); t.diagnostic(`first: ${f.states} || ${f.wire.slice(-2500)}; bridge ${JSON.stringify(bridge.stats)}`); }
  assert.equal(firstReady, true, 'first phone ready after the new peer');
  const forced = bridge.stats.forced, nudges = bridge.stats.nudges;
  const firstStates = await page.evaluate(() => window.stall.states.length);
  // The second phone replaces its socket (network change, tap on retry).
  const reconnected = Date.now();
  await second.evaluate(() => window.stall.client.reconnect());
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(await syncedWithin(second, 40_000), true, 'reconnected phone ready again');
  const elapsed = Date.now() - reconnected;
  const firstAfter = await page.evaluate(n => window.stall.states.slice(n).map(s => s.state), firstStates);
  t.diagnostic(`reconnect ready after ${elapsed} ms; first phone states meanwhile ${JSON.stringify(firstAfter)}; bridge ${JSON.stringify(bridge.stats)}`);
  t.diagnostic(`second wire: ${(await report(second)).wire.split(' close:').at(-1)}`);
  assert.deepEqual(firstAfter.filter(state => state !== 'ready'), [], 'a reconnecting phone must not knock a synchronized phone out of ready');
  assert.ok(elapsed < 8000, `a reconnect reuses the catalog it already holds (took ${elapsed} ms)`);
  assert.equal(bridge.stats.forced, forced, 'a reconnect never forces a full computer rescan');
  assert.equal(bridge.stats.nudges, nudges);
});
