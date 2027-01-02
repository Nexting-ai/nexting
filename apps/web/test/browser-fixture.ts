import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { WebSocket } from 'ws';
import { syntheticBridgeQueue } from './helpers/synthetic-bridge-queue.js';
import { initializeState } from '../../../packages/relay/src/state.js';
import { createAgentControlService } from '../../../packages/relay/src/server.js';
import { generateDeviceKeyPair, wrapCEK, unwrapCEK } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { buildGrokHistoryResult } from '../../../packages/bridge/cc-bridge/src/engine/grok/history-result.js';
import { SelfHostedSequenceRecovery } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-recovery.js';
import { SEQUENCE_RECOVERY, isSequenceType } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

type Frame = Record<string, any>;
type Engine = 'cc' | 'codex' | 'cursor' | 'grok';
const SESSION = 'synthetic-browser-session';
const TITLE = 'Synthetic private conversation';
const HISTORY = 'Synthetic encrypted history — 你好';

async function eventually(check: () => Promise<boolean> | boolean, label: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${label}`);
}

function executablePath(): string {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist');
    return explicit;
  }
  const bundled = chromium.executablePath();
  if (existsSync(bundled)) return bundled;
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (process.platform === 'darwin' && existsSync(chrome)) return chrome;
  throw new Error('Install the matching Playwright Chromium browser or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
}

/** Real loopback HTTP/WebSocket service and production native crypto, with only
 * synthetic identities and in-memory session keys. Never starts an Agent CLI,
 * reads an engine home, connects an official account or accesses Keychain. */
async function fixture(t: TestContext, engine: Engine = 'codex', options: {
  holdCreation?: boolean;
  holdSequence?: boolean;
  initialBridge?: 'online' | 'offline';
  history?: 'automatic' | 'manual';
} = {}) {
  const { initialBridge = 'online', history = 'automatic' } = options;
  let { holdCreation = false, holdSequence = false } = options;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-browser-test-'));
  let browser: Browser | undefined;
  let socket: WebSocket | undefined;
  const queue = syntheticBridgeQueue();
  const { failures } = queue;
  let releaseCreation = () => {};
  let creationReceipt: Frame = { ok: true };
  let releaseHistory = () => {};
  let releaseSequence = () => {};
  let sequenceHeld = false;
  const singleSnapshot = holdSequence;
  let snapshotEnabled = !singleSnapshot;
  let snapshotCount = 0;
  let holdHistory = false;
  let manualCursorHistory = history === 'manual';
  let terminalRefusal = '';
  let historyText = HISTORY;
  let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
  t.after(() => queue.close(() => {
    holdCreation = false; holdHistory = false; holdSequence = false;
    releaseCreation(); releaseHistory(); releaseSequence();
  }, async () => {
    try {
      await browser?.close();
    } finally {
      socket?.terminate();
      try { await service?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  }));
  const owner = await initializeState(directory, 'http://127.0.0.1:0');
  const staticDirectory = fileURLToPath(new URL('../dist/', import.meta.url));
  assert.ok(existsSync(path.join(staticDirectory, 'index.html')), 'Build the Web package before running browser tests');
  service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl, staticDirectory });
  const origin = await service.listen(0);
  const bridge = owner.bridges[engine];
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, {
    accountScope: owner.accountScope, engine, persistence: memorySessionKeyPersistence(),
  });
  keys.cekFor(SESSION);
  if (engine === 'grok') keys.cekFor('__grok_control__');
  const sessions = new Map([[SESSION, { title: TITLE, cwd: '/synthetic/project' }]]);
  const epoch = randomUUID();
  const codec = new EnvelopeCodec(keys, () => true, bridge.bridgeId, epoch);
  let peerRevision = 0;
  let recoveryPeers: Array<{ deviceId: string; publicKey: string }> = [];
  const sequenceRecovery = new SelfHostedSequenceRecovery(keys, () => ({ accountScope: owner.accountScope, engine,
    bridgeId: bridge.bridgeId, sourceDeviceId: bridge.bridgeId, bridgeEpoch: epoch, peerRevision, peers: recoveryPeers }));
  const commands: Frame[] = [];
  const wires: Frame[] = [];
  const api = async (route: string, body?: unknown): Promise<Frame> => {
    const result = await fetch(origin + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${bridge.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(result.ok, true, `Synthetic bridge API ${route} returned ${result.status}`);
    return result.json() as Promise<Frame>;
  };
  const encryptFrame = (frame: Frame, revision = peerRevision): Frame => codec.encryptOutbound(engine === 'grok'
    ? { type: 'selfhost_grok_event', sessionId: '__grok_control__', requestId: randomUUID(), payload: frame, e2ePeerRevision: revision }
    : { ...frame, e2ePeerRevision: revision }) as Frame;
  const send = (frame: Frame, alterWire?: (wire: Frame) => Frame): void => {
    assert.equal(socket?.readyState, WebSocket.OPEN, 'Synthetic bridge must be connected');
    const wire = encryptFrame(frame);
    wires.push(wire);
    socket!.send(JSON.stringify(alterWire ? alterWire(wire) : wire));
  };
  const snapshot = () => {
    if (!snapshotEnabled || (singleSnapshot && recoveryPeers.length === 0)) return;
    if (singleSnapshot && snapshotCount > 0) return;
    snapshotCount++;
    send({ type: engine === 'cursor' ? 'cursor_snapshot' : engine === 'grok' ? 'gb_snapshot' : 'cc_snapshot',
    sessions: [...sessions].map(([sessionId, value]) => ({ sessionId, ...value,
      ...(engine === 'cursor' ? {} : { projectPath: value.cwd, recentMessages: [] }),
      ...(engine === 'cursor' ? { sourceDeviceId: bridge.bridgeId, capabilityRevision: 'synthetic-caps' } : {}),
      ...(engine === 'grok' ? { e2eKeyRevision: keys.currentRevision(sessionId) } : {}),
    })),
    });
  };
  const synchronize = async (publish = true) => {
    const peers = await api(`/api/v1/${engine}/peer-keys?exclude=${bridge.bridgeId}`);
    peerRevision = peers.revision;
    recoveryPeers = peers.peers.map((peer: Frame) => ({ deviceId: peer.deviceId, publicKey: peer.publicKey }));
    for (const sessionId of [...sessions.keys(), ...(engine === 'grok' ? ['__grok_control__'] : [])]) {
      await api(`/api/v1/${engine}/session-keys`, { sessionId, keyRevision: keys.currentRevision(sessionId), peerRevision,
        keys: peers.peers.map((peer: Frame) => ({ deviceId: peer.deviceId, wrappedCek: wrapCEK(keys.cekFor(sessionId), peer.publicKey, sessionId) })),
      });
    }
    if (publish) snapshot();
    if (engine === 'grok') socket!.send(JSON.stringify({ type: 'e2e_policy_ack', enabled: true, revision: 1, snapshotSynchronized: true, e2ePeerRevision: peerRevision }));
  };
  await api(`/api/v1/${engine}/device-keys`, { deviceId: bridge.bridgeId, deviceKind: 'bridge', publicKey: identity.publicKeyB64 });
  const connectBridge = async () => {
    let initialPolicyApplied = false;
    const next = socket = new WebSocket(origin.replace('http:', 'ws:') + (engine === 'cursor' ? '/api/v1/cursor-bridge/connect' : `/${engine}-bridge/connect`), { headers: { authorization: `Bearer ${bridge.token}` } });
    next.on('error', error => failures.push(error.message));
    next.on('message', bytes => {
      const wire = JSON.parse(bytes.toString()) as Frame;
      queue.enqueue(async () => {
        if (isSequenceType(wire.type)) {
          if (holdSequence) {
            holdSequence = false; sequenceHeld = true;
            await new Promise<void>(resolve => { releaseSequence = resolve; });
          }
          next.send(JSON.stringify(sequenceRecovery.handle(wire)));
        }
        else if (wire.type === 'e2e_policy') {
          next.send(JSON.stringify({ type: 'e2e_policy_ack', enabled: true, revision: 1 }));
          await synchronize();
          initialPolicyApplied = true;
        } else if (wire.type === 'e2e_peer_keys_changed' || ['cc_refresh_sessions', 'cursor_refresh_sessions', 'gb_refresh_sessions'].includes(wire.type)) await synchronize();
        else if (wire.type === 'cc_get_transcript') {
          commands.push(wire);
          if (history === 'manual') return;
          if (holdHistory) { holdHistory = false; await new Promise<void>(resolve => { releaseHistory = resolve; }); }
          send({ type: 'cc_transcript_result', sessionId: wire.sessionId, requestId: wire.requestId, entries: [{ uuid: 'synthetic-history', kind: 'assistant', text: historyText }] });
        } else if (wire.type === 'cc_watch' || wire.type === 'cc_unwatch' || wire.type === 'heartbeat_ack') {
          // Read subscriptions and policy readiness need no synthetic engine.
        } else if (wire.type === 'selfhost_error') failures.push(String(wire.code));
        else if (wire.e2eFrameProof) {
          wires.push(wire);
          if (wire.e2eBootstrapVersion === 1) {
            const provisional = String(wire.provisionalSessionId ?? wire.sessionId);
            keys.setCek(provisional, unwrapCEK(wire.wrappedCek, identity.privateKeyB64, provisional), wire.keyEpoch);
          }
          codec.assertInboundBridgeEpoch(wire);
          const opened = codec.decryptInbound(wire) as Frame;
          const command = engine === 'grok' ? opened.payload as Frame : opened;
          commands.push(command);
          if (['cc_create_turn', 'cursor_create_turn', 'gb_session_new'].includes(command.type) || (command.type === 'cc_term_start' && command.e2eBootstrapVersion === 1)) {
            const provisional = String(command.provisionalSessionId ?? command.sessionId ?? command.requestId);
            const canonical = engine === 'cc' ? provisional : `created-${randomUUID()}`;
            if (engine === 'grok') keys.cekFor(canonical);
            else keys.setCek(canonical, keys.cekFor(provisional));
            sessions.set(canonical, { title: 'Synthetic created conversation', cwd: command.cwd });
            if (holdCreation) await new Promise<void>(resolve => { releaseCreation = resolve; });
            await synchronize();
            if (engine === 'grok') send({ type: 'gb_event', sessionId: 'new', kind: 'send_receipt', payload: { requestId: command.requestId, ok: true, sessionId: canonical } });
            else if (engine !== 'cc') send({ type: engine === 'cursor' ? 'cursor_event' : 'cc_event', sessionId: canonical,
              ...(engine === 'cursor' ? { sourceDeviceId: bridge.bridgeId, capabilityRevision: 'synthetic-caps' } : {}),
              kind: 'create_turn_receipt', payload: { ...creationReceipt, intentId: command.intentId, canonicalSessionId: canonical,
                ...(engine === 'cursor' ? { provisionalSessionId: provisional, capabilityRevision: 'synthetic-caps' } : {}),
              } });
          }
          if (command.type === 'cc_term_start' && terminalRefusal) {
            send({ type: 'cc_event', sessionId: command.sessionId, kind: 'result_error', payload: { errors: [terminalRefusal] } });
            send({ type: 'cc_term_bye', termId: command.termId });
          } else if (command.type === 'cc_term_start') send({ type: 'cc_term_hello', sessionId: command.sessionId, termId: command.termId,
            cwd: command.cwd ?? '/synthetic/project', title: TITLE, cols: 100, rows: 30 });
          if (command.type === 'cursor_load_history' && !manualCursorHistory) send({ type: 'cursor_event', sessionId: command.sessionId, sourceDeviceId: bridge.bridgeId, kind: 'history_reconcile', payload: { requestIds: [command.requestId], source: 'bridge_native_events', events: [
            { kind: 'content', block: { id: 'synthetic-cursor-history', sessionUpdate: 'agent_message_chunk', historical: true, content: { type: 'text', text: HISTORY } } },
          ] } });
          if (command.type === 'gb_history' && history === 'automatic') send({ type: 'gb_event', sessionId: command.sessionId, kind: 'history_snapshot', payload: buildGrokHistoryResult({
            requestId: command.requestId, sessionId: command.sessionId,
            slice: { startIndex: 0, total: 1, turns: [{ kind: 'text', text: HISTORY }] },
          }) });
        }
      });
    });
    await new Promise<void>((resolve, reject) => { next.once('open', resolve); next.once('error', reject); });
    next.send(JSON.stringify({ type: engine === 'cursor' ? 'cursor_hello' : engine === 'grok' ? 'gb_hello' : 'cc_hello', bridgeId: bridge.bridgeId,
      sourceDeviceId: bridge.bridgeId, e2eBridgeEpoch: epoch, sequenceRecovery: SEQUENCE_RECOVERY,
      ...(engine === 'cursor' ? { capabilityRevision: 'synthetic-caps' } : {}),
      ...(engine === 'grok' ? { protectedTransport: 'selfhost-grok-v2', controlSessionId: '__grok_control__' } : {}),
    }));
    // A socket open only confirms transport. Registering the browser during
    // the first publication can invalidate the fixture's peer revision.
    await eventually(() => initialPolicyApplied || failures.length > 0, 'synthetic bridge initial policy');
    assert.deepEqual(failures, []);
  };
  if (initialBridge === 'online') await connectBridge();
  browser = await chromium.launch({ headless: true, executablePath: executablePath() });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  let closedBrowserSockets = 0;
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('websocket', connection => connection.on('close', () => { closedBrowserSockets++; }));
  return {
    page, origin, commands, wires, keys, failures, pageErrors, bridgeId: bridge.bridgeId,
    async publishConnectedSnapshot() {
      await queue.drain();
      snapshotEnabled = true;
      await synchronize();
    },
    sequenceHeld: () => sequenceHeld, releaseSequence: () => releaseSequence(), snapshotCount: () => snapshotCount,
    createdIds: () => [...sessions.keys()].filter(id => id !== SESSION),
    confirmCreation: () => releaseCreation(),
    completeCreation(receipt: Frame) { creationReceipt = receipt; releaseCreation(); },
    holdNextHistory(text: string) { historyText = text; holdHistory = true; },
    manualCursorHistory() { manualCursorHistory = true; },
    refuseTerminal(reason: string) { terminalRefusal = reason; },
    releaseHistory: () => releaseHistory(),
    closedBrowserSockets: () => closedBrowserSockets,
    pendingPrompt(promptId: string | undefined, title: string) {
      Object.assign(sessions.get(SESSION)!, { pendingPromptId: promptId, pendingPromptTitle: title, activeFlags: ['waitingOnApproval'] });
      snapshot();
    },
    sessionCapabilities(value: Frame) { Object.assign(sessions.get(SESSION)!, value); snapshot(); },
    async invitation() {
      const response = await fetch(origin + '/selfhost/invitations', { method: 'POST',
        headers: { authorization: 'Bearer ' + owner.adminToken, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Test phone', engines: [engine] }),
      });
      assert.equal(response.status, 201);
      return String((await response.json()).url);
    },
    async newPairing() {
      const response = await fetch(origin + '/selfhost/pair', { method: 'POST',
        headers: { authorization: `Bearer ${owner.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Synthetic second browser', engines: [engine] }),
      });
      assert.equal(response.status, 201);
      return response.json();
    },
    async addSession(sessionId: string, title: string, cwd = '/synthetic/second-project') {
      keys.cekFor(sessionId); sessions.set(sessionId, { title, cwd });
      await synchronize();
    },
    pairing: { ...owner.web, accountScope: owner.accountScope, serverUrl: origin, bridges: { [engine]: bridge.bridgeId } },
    allBridges: Object.fromEntries(Object.entries(owner.bridges).map(([name, value]) => [name, value.bridgeId])),
    send, encryptFrame, peerRevision: () => peerRevision, connectBridge, synchronizeKeys: () => synchronize(false),
    async disconnectBridge() {
      const current = socket!;
      current.close(1000, 'synthetic_disconnect');
      await new Promise<void>(resolve => current.once('close', () => resolve()));
    },
  };
}

async function loaded(page: Page, selector: string, text: string): Promise<void> {
  try { await eventually(async () => (await page.locator(selector).textContent())?.includes(text) ?? false, `${selector} contains expected synthetic content`); }
  catch {
    throw new Error(`Synthetic browser did not render ${selector}; status=${await page.locator('#connection').textContent()}; notice=${await page.locator('#notice').textContent()}`);
  }
}

export { fixture, eventually, loaded, SESSION, TITLE, HISTORY, type Frame, type Engine };
