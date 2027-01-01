import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { WebSocket } from 'ws';
import { startAndroidAsset } from './helpers/android-asset.js';
import { initializeState } from '../../../packages/relay/src/state.js';
import { createAgentControlService } from '../../../packages/relay/src/server.js';
import { generateDeviceKeyPair, wrapCEK, unwrapCEK, openBytes } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { codexInputFromContent, createCodexAdapter } from '../../../packages/bridge/cc-bridge/src/engine/codex-adapter.js';
import { materializePhoneMediaReferences } from '../../../packages/bridge/cc-bridge/src/e2e/phone-media.js';
import { collectPromptImages } from '../../../packages/bridge/cc-bridge/src/image-refs.js';
import { prepareCcPhoneContent } from '../../../packages/bridge/cc-bridge/src/cc-phone-media.js';
import { createAsyncQuestionStore } from '../../../packages/bridge/cc-bridge/src/engine/codex-async-questions.js';
import { normalizeCodexControlRequest } from '../../../packages/bridge/cc-bridge/src/engine/codex-control.js';
import { buildGrokHistoryResult } from '../../../packages/bridge/cc-bridge/src/engine/grok/history-result.js';
import { grokSessionMeta } from '../../../packages/bridge/cc-bridge/src/engine/grok/permission.js';
import { bindSessionRowIdentity } from '../src/session-identity.js';
import { SelfHostedSequenceRecovery } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-recovery.js';
import { SEQUENCE_RECOVERY, isSequenceType } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

type Frame = Record<string, any>;
type Engine = 'cc' | 'codex' | 'cursor' | 'grok';
const SESSION = 'synthetic-browser-session';
const TITLE = 'Synthetic private conversation';
const HISTORY = 'Synthetic encrypted history — 你好';

test('Android phone asset opens encrypted Codex history and sends only to the confirmed source', { timeout: 45000 }, async t => {
  const f = await fixture(t, 'codex');
  const { page } = f;
  page.setDefaultTimeout(8000);
  await page.goto(f.origin);
  await startAndroidAsset(page, f.pairing);
  await page.waitForFunction(() => window.chatView?.state === 'ready' && window.chatView.rows.length > 0);
  const row = await page.evaluate(() => window.chatView!.rows[0]);
  assert.equal(row.title, TITLE);
  assert.equal(row.source, f.bridgeId);
  const route = { source: row.source, id: row.id, engine: 'codex' };
  await page.evaluate(route => window.sessionAction('select', route), route);
  await page.waitForFunction(text => window.chatView?.editable && JSON.stringify(window.chatView.messages).includes(text), HISTORY);
  const text = 'Synthetic Android reply to the computer';
  await page.evaluate(args => window.sessionAction('send', args), { ...route, source: 'other', text });
  await page.waitForFunction(() => window.rejectedSend);
  assert.equal(f.commands.filter(c => c.type === 'cc_send').length, 0);
  await page.evaluate(args => window.sessionAction('send', args), { ...route, text });
  await eventually(() => f.commands.some(c => c.type === 'cc_send'), 'native Android command');
  const commands = f.commands.filter(c => c.type === 'cc_send');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].sessionId, SESSION);
  assert.equal(commands[0].content, text);
  assert.equal(JSON.stringify(f.wires).includes(text), false);
  assert.equal(await page.evaluate(token => window.phoneNotices.some(item => item.includes(token)), f.pairing.token), false);
  await page.evaluate(() => window.sessionAction('close'));
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.pageErrors, []);
});

test('real browser: self-hosted Desktop control restriction preserves history and draft and fences stale approval clicks', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'codex'); const { page } = f;
  await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(f.pairing)).toString('base64url'));
  await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  await page.locator('#draft').fill('Synthetic draft retained while Desktop owns this conversation');
  f.send({ type: 'cc_control_request', sessionId: SESSION, controlRequestId: 'desktop-restricted-request',
    toolName: 'Synthetic Desktop permission', input: normalizeCodexControlRequest({
      id: 'native-desktop-restricted', method: 'item/commandExecution/requestApproval',
      params: { command: 'echo synthetic', availableDecisions: ['accept', 'decline'] },
    }, 'desktop-restricted-request').input });
  await loaded(page, '#approvals', 'Synthetic Desktop permission');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll<HTMLButtonElement>('#approvals button')].find(b => b.textContent === 'Allow once')!;
    (window as unknown as { staleApproval: () => void }).staleApproval = () => button.click();
    (window as unknown as { approvalIsConnected: () => boolean }).approvalIsConnected = () => button.isConnected;
  });
  f.send({ type: 'cc_snapshot', sessions: [{ sessionId: SESSION, title: 'Synthetic ordinary snapshot', cwd: '/synthetic/project',
    projectPath: '/synthetic/project', recentMessages: [] }] });
  await loaded(page, '#sessions', 'Synthetic ordinary snapshot');
  assert.equal(await page.evaluate(() => (window as unknown as { approvalIsConnected: () => boolean }).approvalIsConnected()), true,
    'An ordinary snapshot must not replace the pending form or discard its input');
  f.send({ type: 'cc_snapshot', sessions: [{ sessionId: SESSION, title: TITLE, cwd: '/synthetic/project',
    projectPath: '/synthetic/project', recentMessages: [], controlDisabledReason: 'codex_desktop_control_disabled_for_selfhost' }] });
  await loaded(page, '#approvals', 'Respond to requests in Codex on your computer');
  assert.equal(await page.locator('#approvals button').count(), 0);
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#stop').isDisabled(), true);
  await page.evaluate(() => (window as unknown as { staleApproval: () => void }).staleApproval());
  await page.locator('#draft').press('Control+Enter');
  await page.locator('#composer').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await loaded(page, '#notice', 'Codex Desktop');
  assert.equal(f.commands.some(frame => ['cc_send', 'cc_answer', 'cc_deny', 'cc_interrupt'].includes(frame.type)), false);
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft retained while Desktop owns this conversation');
  await loaded(page, '#messages', HISTORY);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cc', 'cursor', 'grok'] as const) {
  test(`real browser: ${engine} engine restriction blocks empty-catalog creation and stale forms while retaining history`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(f.pairing)).toString('base64url'));
    await loaded(page, '#sessions', TITLE);
    await page.locator('#sessions .session').click();
    await loaded(page, '#messages', HISTORY);
    await page.locator('#draft').fill('Synthetic draft kept during native isolation refusal');
    await page.locator('#new-session').click();
    await page.locator('#cwd').fill('/synthetic/project');
    await page.locator('#first-message').fill('Synthetic unsent first message');
    const commandsBefore = f.commands.length;
    f.send({ type: engine === 'cc' ? 'cc_snapshot' : engine === 'cursor' ? 'cursor_snapshot' : 'gb_snapshot',
      sessions: [], executionAvailable: false, executionUnavailableCode: 'synthetic_execution_unavailable', executionUnavailableReason: 'Synthetic native configuration restriction' });
    await loaded(page, '#engine-execution-status', 'history here');
    assert.equal(await page.locator('#sessions .session').count(), 0);
    assert.equal(await page.locator('#new-session').isDisabled(), true);
    f.send({ type: engine === 'cc' ? 'cc_snapshot' : engine === 'cursor' ? 'cursor_snapshot' : 'gb_snapshot',
      sessions: [], executionAvailable: true });
    // An empty catalog has no session AEAD proof in the existing protocol.
    // It cannot upgrade this prior conservative denial into an execution grant.
    f.sessionCapabilities({ title: 'Synthetic capability barrier' });
    await loaded(page, '#sessions', 'Synthetic capability barrier');
    assert.equal(await page.locator('#new-session').isDisabled(), true);
    await page.locator('#create-form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await loaded(page, '#create-error', 'on your computer');
    assert.equal(await page.locator('#first-message').inputValue(), 'Synthetic unsent first message');
    await page.locator('#cancel-create').click();
    assert.equal(await page.locator('#send').isDisabled(), true);
    assert.equal(await page.locator('#stop').isDisabled(), true);
    assert.equal(await page.locator('#image-file').isDisabled(), true);
    await page.locator('#draft').press('Control+Enter');
    await page.locator('#composer').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await page.locator('#terminal-form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await loaded(page, '#notice', 'on your computer');
    assert.equal(f.commands.length, commandsBefore, 'Blocked stale forms must not dispatch a native command');
    assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft kept during native isolation refusal');
    await loaded(page, '#messages', HISTORY);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

async function eventually(check: () => Promise<boolean> | boolean, label: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${label}`);
}

for (const engine of ['cc', 'cursor'] as const) {
  test(`real browser: ${engine} restriction arriving during create key lookup preserves the first draft`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(f.pairing)).toString('base64url'));
    await loaded(page, '#sessions', TITLE);
    let held = false; let release = () => {};
    t.after(() => release());
    await page.route(`**/api/v1/${engine}/peer-keys?**`, async route => {
      if (!held) { held = true; await new Promise<void>(resolve => { release = resolve; }); }
      await route.continue();
    });
    await page.locator('#new-session').click();
    await page.locator('#cwd').fill('/synthetic/project');
    const draft = 'Synthetic first draft held during key lookup';
    await page.locator('#first-message').fill(draft);
    await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
    await eventually(() => held, 'creation key lookup is held');
    f.send({ type: engine === 'cc' ? 'cc_snapshot' : 'cursor_snapshot', sessions: [], executionAvailable: false });
    await loaded(page, '#engine-execution-status', 'history here');
    release();
    await loaded(page, '#create-error', 'Your draft is safe');
    assert.equal(f.createdIds().length, 0, 'No creation may be sent after execution is refused');
    assert.equal(await page.locator('#first-message').inputValue(), draft);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

for (const engine of ['cursor', 'grok'] as const) {
  test(`real browser: ${engine} restriction arriving during encryption preserves the draft and history refresh`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await page.addInitScript(() => {
      const globals = window as any;
      const original = crypto.subtle.encrypt.bind(crypto.subtle);
      globals.syntheticEncryptionWaits = [];
      crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
        if (globals.pauseSyntheticEncryption) await new Promise<void>(resolve => globals.syntheticEncryptionWaits.push(resolve));
        return original(...args);
      };
    });
    await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(f.pairing)).toString('base64url'));
    await loaded(page, '#sessions', TITLE); await page.locator('#sessions .session').click();
    await loaded(page, '#messages', HISTORY);
    const draft = 'Synthetic draft held during encryption';
    await page.locator('#draft').fill(draft);
    await page.evaluate(() => { (window as any).pauseSyntheticEncryption = true; });
    await page.locator('#send').click();
    await eventually(() => page.evaluate(() => (window as any).syntheticEncryptionWaits.length > 0), 'send encryption is held');
    f.send({ type: engine === 'cursor' ? 'cursor_snapshot' : 'gb_snapshot', sessions: [], executionAvailable: false });
    await loaded(page, '#engine-execution-status', 'history here');
    f.sessionCapabilities({ title: 'Synthetic restricted session' });
    await loaded(page, '#sessions', 'Synthetic restricted session');
    await page.evaluate(() => {
      const globals = window as any; globals.pauseSyntheticEncryption = false;
      for (const resolve of globals.syntheticEncryptionWaits.splice(0)) resolve();
    });
    await loaded(page, '#notice', 'Your draft is safe');
    assert.equal(f.commands.some(frame => ['cursor_send', 'gb_prompt'].includes(frame.type)), false);
    assert.equal(await page.locator('#draft').inputValue(), draft);
    const historyType = engine === 'cursor' ? 'cursor_load_history' : 'gb_history';
    const readsBefore = f.commands.filter(frame => frame.type === historyType).length;
    await page.locator('#refresh').click();
    await eventually(() => f.commands.filter(frame => frame.type === historyType).length > readsBefore, 'history remains readable after execution refusal');
    await loaded(page, '#messages', HISTORY);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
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
async function fixture(t: TestContext, engine: Engine = 'codex', holdCreation = false, holdSequence = false,
  initialBridge: 'online' | 'offline' = 'online') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-browser-test-'));
  let browser: Browser | undefined;
  let socket: WebSocket | undefined;
  let queue = Promise.resolve();
  let releaseCreation = () => {};
  let creationReceipt: Frame = { ok: true };
  let releaseHistory = () => {};
  let releaseSequence = () => {};
  let sequenceHeld = false;
  const singleSnapshot = holdSequence;
  let snapshotEnabled = !singleSnapshot;
  let snapshotCount = 0;
  let holdHistory = false;
  let manualCursorHistory = false;
  let terminalRefusal = '';
  let historyText = HISTORY;
  let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
  t.after(async () => {
    releaseCreation(); releaseHistory(); releaseSequence();
    await browser?.close(); socket?.terminate();
    await queue; await service?.close(); await rm(directory, { recursive: true, force: true });
  });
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
  const failures: string[] = [];
  t.after(() => { if (failures.length) t.diagnostic(`Synthetic bridge failures: ${JSON.stringify(failures)}`); });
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
      queue = queue.then(async () => {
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
          if (command.type === 'gb_history') send({ type: 'gb_event', sessionId: command.sessionId, kind: 'history_snapshot', payload: buildGrokHistoryResult({
            requestId: command.requestId, sessionId: command.sessionId,
            slice: { startIndex: 0, total: 1, turns: [{ kind: 'text', text: HISTORY }] },
          }) });
        }
      }).catch(error => { failures.push(error instanceof Error ? error.message : 'synthetic_bridge_failure'); });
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
      await queue;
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

test('real browser: pairing before the selected bridge starts explains the next step and recovers on the same page', { timeout: 90_000 }, async t => {
  // Pair before the first connection. Starting and closing a bridge here
  // races with its initial key publication and leaves a send on a closed socket.
  const f = await fixture(t, 'cursor', false, false, 'offline');
  const { page } = f;
  assert.equal(f.wires.length, 0, 'No snapshot before the first connection');
  page.setDefaultTimeout(10_000);
  await page.goto(f.origin);
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-pairing');
  // Wait for a browser round trip after arming Playwright's native dialog interception.
  // Keep keyboard activation on the element actually reached by Tab.
  const choosing = page.waitForEvent('filechooser');
  assert.equal(await page.locator('#open-pairing').evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  const chooser = await choosing;
  await chooser.setFiles({ name: 'browser.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'Cursor bridge is offline');
  assert.equal(await page.locator('#new-session').isDisabled(), true);
  const offline = await page.locator('#connection').textContent();
  // The real relay and WebSocket continue running while the bridge is absent.
  // Exercise the browser watchdog in the same time domain as the connection.
  await new Promise(resolve => setTimeout(resolve, 21_000));
  assert.equal(await page.locator('#connection').textContent(), offline);
  await f.connectBridge();
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#new-session').click();
  await page.locator('#cwd').fill('/synthetic/first-project');
  await page.locator('#first-message').fill('Synthetic first task');
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await loaded(page, '#sessions', 'Synthetic created conversation');
  assert.equal(f.commands.filter(frame => frame.type === 'cursor_create_turn').length, 1);
  assert.deepEqual(f.pageErrors, []);
  assert.deepEqual(f.failures, []);
});

async function loaded(page: Page, selector: string, text: string): Promise<void> {
  try { await eventually(async () => (await page.locator(selector).textContent())?.includes(text) ?? false, `${selector} contains expected synthetic content`); }
  catch {
    throw new Error(`Synthetic browser did not render ${selector}; status=${await page.locator('#connection').textContent()}; notice=${await page.locator('#notice').textContent()}`);
  }
}

// Inject directly at the browser transport boundary. The independent service
// rejects obsolete generations too, so routing these frames through it would
// hide a regression in the browser's own admission order.
async function captureBrowserSocket(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        (window as any).syntheticIncomingSocket = this;
      }
    };
  });
}
async function injectBrowserFrames(page: Page, frames: Frame[]): Promise<void> {
  await page.evaluate(values => {
    for (const frame of values) (window as any).syntheticIncomingSocket.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(frame) }),
    );
  }, frames);
}
function unpublishedEvent(f: Awaited<ReturnType<typeof fixture>>, engine: Engine): Frame {
  const sessionId = 'synthetic-unpublished-session';
  f.keys.cekFor(sessionId);
  if (engine === 'grok') f.keys.rotate('__grok_control__');
  return engine === 'cursor'
    ? { type: 'cursor_event', sessionId, sourceDeviceId: f.bridgeId, kind: 'content',
      payload: { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic obsolete content' } } } }
    : engine === 'grok'
      ? { type: 'gb_event', sessionId, kind: 'content', payload: { text: 'Synthetic obsolete content' } }
      : { type: 'cc_event', sessionId, kind: 'term_turn', payload: { running: true } };
}

test('real browser: ready binds the only Codex snapshot to its authenticated computer without replacing selection or draft', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'codex', false, true); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  // The peer key is registered over HTTP before the browser joins the socket.
  // Deliver this test's only snapshot after the relay has admitted the browser.
  await loaded(page, '#connection', 'Synchronizing encrypted sessions');
  await f.publishConnectedSnapshot();
  await loaded(page, '#sessions', TITLE);
  await eventually(f.sequenceHeld, 'authenticated sequence response is held after the snapshot');
  const row = page.locator('#sessions .session');
  assert.equal(await row.getAttribute('data-source-device-id'), null, 'A pending handshake cannot supply a trusted fallback source');
  await row.click(); await page.locator('#draft').fill('Keep this draft across readiness');
  f.releaseSequence(); await loaded(page, '#connection', 'end-to-end encrypted');
  assert.deepEqual(await row.evaluate(element => ({ engine: element.getAttribute('data-engine'), source: element.getAttribute('data-source-device-id'), session: element.getAttribute('data-session-id') })),
    { engine: 'codex', source: f.bridgeId, session: SESSION });
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await page.locator('#draft').inputValue(), 'Keep this draft across readiness');
  assert.equal(f.snapshotCount(), 1, 'Readiness repair cannot depend on another snapshot');
  await row.click(); await loaded(page, '#messages', HISTORY);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cc', 'codex', 'cursor', 'grok'] as const) test(`real browser: ${engine} session identity distinguishes conversations sharing a project`, { timeout: 90_000 }, async t => {
  const f = await fixture(t, engine); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await f.addSession('synthetic-same-project', 'Same project, different conversation', '/synthetic/project');
  await loaded(page, '#sessions', 'Same project, different conversation');
  const identities = await page.locator('#sessions .session').evaluateAll(rows => rows.map(row => ({
    engine: row.getAttribute('data-engine'), sourceDeviceId: row.getAttribute('data-source-device-id'), sessionId: row.getAttribute('data-session-id'),
    project: row.querySelector('small')?.textContent,
  })));
  assert.deepEqual(identities, [SESSION, 'synthetic-same-project'].map(sessionId => ({ engine, sourceDeviceId: f.bridgeId, sessionId, project: '/synthetic/project' })));
  await page.locator('#sessions .session').filter({ hasText: 'Same project, different conversation' }).click();
  await eventually(() => f.commands.some(command => command.sessionId === 'synthetic-same-project' && ['cc_get_transcript', 'cursor_load_history', 'gb_history'].includes(command.type)), 'selected canonical history read');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: explicit source identities remain separate and attribute text cannot create markup', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  const escapedSource = 'synthetic" data-injected="yes"><img src=x onerror=alert(1)>';
  f.send({ type: 'cursor_snapshot', sessions: [
    { sessionId: SESSION, sourceDeviceId: 'synthetic-computer-a', capabilityRevision: 'synthetic-caps', cwd: '/synthetic/project', title: 'Computer A' },
    { sessionId: SESSION, sourceDeviceId: escapedSource, capabilityRevision: 'synthetic-caps', cwd: '/synthetic/project', title: 'Computer B' },
  ] });
  await loaded(page, '#sessions', 'Computer B');
  const attributes = await page.locator('#sessions .session').evaluateAll(rows => rows.map(row => ({
    engine: row.getAttribute('data-engine'), source: row.getAttribute('data-source-device-id'), session: row.getAttribute('data-session-id'),
    injected: row.getAttribute('data-injected'), images: row.querySelectorAll('img').length,
  })));
  assert.deepEqual(attributes, [
    { engine: 'cursor', source: 'synthetic-computer-a', session: SESSION, injected: null, images: 0 },
    { engine: 'cursor', source: escapedSource, session: SESSION, injected: null, images: 0 },
  ]);
  // The native protocol already rejects missing required source IDs. Exercise
  // the renderer's absent-identity path directly on a real DOM node too.
  const first = page.locator('#sessions .session').first();
  await first.evaluate(bindSessionRowIdentity, undefined);
  assert.equal(await first.getAttribute('data-session-id'), null);
  assert.equal(await first.getAttribute('data-source-device-id'), null);
  assert.equal(await first.getAttribute('data-engine'), null);
  assert.equal((await first.textContent())?.includes('Computer A'), true);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cc', 'codex', 'cursor', 'grok'] as const) {
  test(`real browser: ${engine} ignores noncurrent peer generations before fetching unavailable keys`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await captureBrowserSocket(page); await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await loaded(page, '#sessions', TITLE);
    const keyRequests: string[] = [];
    page.on('request', request => { if (request.url().includes('/session-keys?')) keyRequests.push(request.url()); });
    const event = unpublishedEvent(f, engine);
    const stale = f.encryptFrame(event, f.peerRevision() - 1);
    const future = f.encryptFrame(event, f.peerRevision() + 1);
    // Both frames have valid native proofs, but their CEK wrapping is absent
    // from the service. A decrypt-first implementation makes a real HTTP 404.
    await injectBrowserFrames(page, [stale, future, { type: 'selfhost_error', code: 'synthetic_revision_barrier' }]);
    await loaded(page, '#notice', 'synthetic_revision_barrier');
    assert.deepEqual(keyRequests, [], 'Out-of-generation frames must not fetch keys or consume replay state');
    assert.equal(f.closedBrowserSockets(), 0);
    await loaded(page, '#connection', 'end-to-end encrypted');
    await loaded(page, '#sessions', TITLE);
    assert.equal((await page.locator('body').textContent())?.includes('Synthetic obsolete content'), false);
    await f.addSession('synthetic-current-after-obsolete', 'Synthetic current generation remains usable');
    await loaded(page, '#sessions', 'Synthetic current generation remains usable');
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });

  test(`real browser: ${engine} current-generation missing key remains an explicit failure`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await captureBrowserSocket(page); await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    const keyRequests: string[] = [];
    page.on('request', request => { if (request.url().includes('/session-keys?')) keyRequests.push(request.url()); });
    await injectBrowserFrames(page, [f.encryptFrame(unpublishedEvent(f, engine))]);
    await loaded(page, '#connection', 'Server request refused (404)');
    await eventually(() => f.closedBrowserSockets() === 1, 'current-generation key failure closes the socket');
    assert.equal(keyRequests.length, 1, 'A missing current key is never silently retried');
    assert.equal(await page.locator('#send').isDisabled(), true);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

for (const [engine, revision] of [['cc', undefined], ['codex', -1], ['cursor', '2'], ['grok', 1.5], ['codex', Number.MAX_SAFE_INTEGER + 1]] as const) {
  test(`real browser: ${engine} malformed peer revision ${String(revision)} fails before key lookup`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await captureBrowserSocket(page); await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    const keyRequests: string[] = [];
    page.on('request', request => { if (request.url().includes('/session-keys?')) keyRequests.push(request.url()); });
    await injectBrowserFrames(page, [{ ...f.encryptFrame(unpublishedEvent(f, engine)), e2ePeerRevision: revision }]);
    await loaded(page, '#connection', 'Invalid encryption peer revision');
    await eventually(() => f.closedBrowserSockets() === 1, 'malformed revision closes socket');
    assert.deepEqual(keyRequests, []);
    assert.equal(await page.locator('#send').isDisabled(), true);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

test('real browser: isolated pairing, encrypted transcript/send/approval/media, mobile layout and disconnect safety', { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await loaded(page, '#sessions', TITLE);
  assert.equal(JSON.stringify(f.wires).includes(TITLE), false, 'Session title must stay encrypted on the wire');
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  assert.equal(JSON.stringify(f.wires).includes(HISTORY), false, 'Transcript must stay encrypted on the wire');

  const message = 'Synthetic confidential browser message';
  await page.locator('#draft').fill(message);
  await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_send' && frame.content === message), 'native decryption of browser send');
  const command = f.commands.find(frame => frame.type === 'cc_send' && frame.content === message)!;
  assert.equal(JSON.stringify(f.wires).includes(message), false, 'Message must stay encrypted on the wire');
  await loaded(page, '#messages', 'Sending');
  assert.equal((await page.locator('#messages').textContent())!.includes('Received by agent'), false, 'Relay admission is not an execution receipt');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'send_receipt', payload: { requestId: command.requestId, ok: true } });
  await loaded(page, '#messages', 'Received by agent');

  f.send({ type: 'cc_control_request', sessionId: SESSION, controlRequestId: 'synthetic-approval',
    toolName: 'Synthetic command permission', input: normalizeCodexControlRequest({
      id: 'synthetic-native-approval', method: 'item/commandExecution/requestApproval',
      params: { command: 'echo synthetic approval', availableDecisions: ['accept', 'decline'] },
    }, 'synthetic-approval').input });
  await loaded(page, '#approvals', 'Synthetic command permission');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_answer' && frame.controlRequestId === 'synthetic-approval'), 'native approval answer');
  assert.equal(f.commands.find(frame => frame.type === 'cc_answer')?.updatedInput.decision, 'accept');

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6xkAAAAASUVORK5CYII=', 'base64');
  await page.locator('#image-file').setInputFiles({ name: 'synthetic-pixel.png', mimeType: 'image/png', buffer: png });
  await loaded(page, '#attachments', 'synthetic-pixel.png');
  await page.locator('#draft').fill('Synthetic image send');
  await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_send' && String(frame.content).includes('nexting-e2e-media:v1:')), 'native encrypted media reference');
  const imageCommand = f.commands.find(frame => frame.type === 'cc_send' && String(frame.content).includes('nexting-e2e-media:v1:'))!;
  const marker = /nexting-e2e-media:v1:([A-Za-z0-9_-]+)/.exec(imageCommand.content)![1];
  const media = JSON.parse(Buffer.from(marker, 'base64url').toString('utf8'));
  assert.equal(new URL(media.url).origin, f.origin);
  const downloaded = Buffer.from(await (await fetch(media.url)).arrayBuffer());
  assert.equal(downloaded.equals(png), false, 'Stored media must be ciphertext');
  assert.deepEqual(openBytes(downloaded, f.keys.cekFor(SESSION), `${SESSION}|0|media`), png);
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'transcript_append', payload: { startIndex: 1, entries: [{
    uuid: 'synthetic-image-history', kind: 'user_text', text: '', media: {
      url: media.url, thumbUrl: media.url, filename: 'synthetic-pixel.png', mimeType: 'image/png',
      encrypted: true, e2eSessionId: SESSION, width: 1, height: 1,
    },
  }] } });
  await page.getByRole('button', { name: 'View synthetic-pixel.png', exact: true }).click();
  await eventually(async () => page.locator('img.conversation-image').evaluateAll(images => images.some(image => (image as HTMLImageElement).naturalWidth === 1)), 'authenticated decrypted image displayed from a blob URL');
  assert.ok((await page.locator('img.conversation-image').getAttribute('src'))?.startsWith('blob:'), 'Only decrypted local blobs may be displayed');

  const evidence = await mkdtemp(path.join(os.tmpdir(), 'nexting-agent-web-evidence-'));
  await page.screenshot({ path: path.join(evidence, 'desktop.png'), fullPage: true });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await page.locator('.conversation').isVisible(), true);
  assert.equal(await page.locator('.sidebar').isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Mobile layout must not overflow horizontally');
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true, 'Mobile workspace must keep scrolling inside the conversation');
  await page.screenshot({ path: path.join(evidence, 'mobile.png') });
  t.diagnostic(`Synthetic UI screenshots: ${evidence}`);
  await page.locator('#back').click();
  assert.equal(await page.locator('.sidebar').isVisible(), true);
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.locator('#draft').fill('Synthetic message with an uncertain result');
  await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.content === 'Synthetic message with an uncertain result'), 'uncertain operation was forwarded once');
  const draft = 'Synthetic draft kept through a disconnected computer';
  await page.locator('#draft').fill(draft);
  const mutationsBeforeDisconnect = f.commands.filter(frame => frame.type === 'cc_send').length;
  await f.disconnectBridge();
  await loaded(page, '#connection', 'offline');
  await loaded(page, '#messages', 'Result unknown');
  assert.equal(await page.locator('#draft').inputValue(), draft);
  assert.equal(await page.locator('#send').isDisabled(), true);
  await f.connectBridge();
  await loaded(page, '#connection', 'end-to-end encrypted');
  assert.equal(await page.locator('#draft').inputValue(), draft);
  assert.equal(f.commands.filter(frame => frame.type === 'cc_send').length, mutationsBeforeDisconnect, 'Reconnect must not replay a mutation');
  await page.locator('#forget').click();
  const secondPairing = await f.newPairing();
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-second-browser.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(secondPairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await loaded(page, '#sessions', TITLE);
  assert.equal(await page.locator('#draft').inputValue(), '', 'A different grant must never restore the old draft');
  assert.equal((await page.locator('#messages').textContent())!.includes(HISTORY), false, 'A different grant must not inherit the old transcript before selecting a session');
  assert.equal((await page.locator('#messages').textContent())!.includes(message), false, 'A different grant must not inherit optimistic or pending content');
  assert.equal(await page.locator('#approvals').textContent(), '');
  assert.equal(await page.locator('#attachments').textContent(), '');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(f.commands.filter(frame => frame.type === 'cc_send').length, mutationsBeforeDisconnect);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.pageErrors, []);
});

test('real browser: replacing or forgetting a pairing clears old DOM before asynchronous storage completes', { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-first-browser.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  await page.locator('#draft').fill('Synthetic old grant draft');
  const secondPairing = await f.newPairing();
  // Hold only the completion callback of the real pairing write. Native IDB
  // commits normally, but pair() cannot continue to connect/render yet.
  await page.evaluate(String.raw`(() => {
    const original = IDBObjectStore.prototype.put;
    let intercepted = false;
    const testState = window;
    IDBObjectStore.prototype.put = function(value, key) {
      const request = original.call(this, value, key);
      if (key === 'pairing' && !intercepted) {
        intercepted = true;
        const transaction = this.transaction;
        let handler;
        Object.defineProperty(transaction, 'oncomplete', {
          configurable: true,
          get: () => handler,
          set: value => {
            handler = value;
            transaction.addEventListener('complete', event => {
              testState.pairingStorageHeld = true;
              testState.releasePairingStorage = () => { handler?.call(transaction, event); };
            }, { once: true });
          },
        });
      }
      return request;
    };
  })()`);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-second-browser.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(secondPairing)) });
  await eventually(() => page.evaluate(() => (window as unknown as { pairingStorageHeld?: boolean }).pairingStorageHeld === true), 'new pairing write is held before connect').catch(async error => {
    t.diagnostic(`Synthetic pairing error: ${await page.locator('#pairing-error').textContent()}; page errors: ${JSON.stringify(f.pageErrors)}`); throw error;
  });
  assert.equal(await page.locator('#workspace').isVisible(), true, 'The visible workspace must be sanitized during direct grant replacement');
  assert.equal((await page.locator('#messages').textContent())!.includes(HISTORY), false, 'Old grant history must disappear before the new pairing write completes');
  assert.equal((await page.locator('#sessions').textContent())!.includes(TITLE), false);
  assert.equal((await page.locator('#title').textContent())!.includes(TITLE), false);
  assert.equal((await page.locator('#connection').textContent())!.includes('end-to-end encrypted'), false, 'A reset workspace must not claim the previous connection is ready');
  assert.equal(await page.locator('#draft').inputValue(), '');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#approvals').textContent(), '');
  assert.equal(await page.locator('#attachments').textContent(), '');
  await page.evaluate(() => (window as unknown as { releasePairingStorage: () => void }).releasePairingStorage());
  await loaded(page, '#connection', 'end-to-end encrypted');
  await loaded(page, '#sessions', TITLE);
  assert.equal((await page.locator('#messages').textContent())!.includes(HISTORY), false, 'A new grant must not select the previous conversation automatically');
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  await page.locator('#forget').click();
  assert.equal(await page.locator('#workspace').isVisible(), false);
  assert.equal((await page.locator('#messages').textContent())!.includes(HISTORY), false, 'Forget must erase private DOM even while the workspace is hidden');
  assert.equal((await page.locator('#sessions').textContent())!.includes(TITLE), false);
  assert.equal((await page.locator('#connection').textContent())!.includes('end-to-end encrypted'), false);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.pageErrors, []);
});

async function storedGrantDevice(page: Page): Promise<string | undefined> {
  return page.evaluate(String.raw`new Promise((resolve, reject) => {
    const opened = indexedDB.open('nexting-selfhost-client-v1', 1);
    opened.onerror = () => reject(new Error('synthetic_storage_read_failed'));
    opened.onsuccess = () => {
      const request = opened.result.transaction('private', 'readonly').objectStore('private').get('pairing');
      request.onsuccess = () => { resolve(request.result?.web?.deviceId); opened.result.close(); };
      request.onerror = () => reject(new Error('synthetic_storage_read_failed'));
    };
  })`);
}

test('real browser: a delayed pairing file cannot replace a newer chosen grant', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.evaluate(String.raw`(() => {
    const original = File.prototype.text;
    File.prototype.text = function() {
      const result = original.call(this);
      return this.name === 'synthetic-delayed-old.json' ? result.then(text => new Promise(resolve => {
        window.oldFileHeld = true; window.releaseOldFile = () => resolve(text);
      })) : result;
    };
  })()`);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-delayed-old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await eventually(() => page.evaluate(() => (window as any).oldFileHeld === true), 'old grant file read is held');
  const newer = await f.newPairing();
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-newer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
  await eventually(async () => await storedGrantDevice(page) === newer.deviceId, 'new grant persisted');
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.evaluate(String.raw`new Promise(resolve => { window.releaseOldFile(); setTimeout(resolve, 0); })`);
  assert.equal(await storedGrantDevice(page), newer.deviceId, 'Late file completion must not persist the old grant over the newer choice');
  assert.equal(await page.locator('#pairing-error').textContent(), '');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: delayed startup pairing read cannot replace a newly imported grant', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-saved.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.addInitScript(String.raw`(() => {
    const original = IDBObjectStore.prototype.get; let intercepted = false;
    IDBObjectStore.prototype.get = function(key) {
      const request = original.call(this, key);
      if (key === 'pairing' && !intercepted) {
        intercepted = true; let handler;
        Object.defineProperty(request, 'onsuccess', { configurable: true, get: () => handler, set: value => {
          handler = value; request.addEventListener('success', event => {
            window.bootReadHeld = true; window.releaseBootRead = () => handler.call(request, event);
          }, { once: true });
        } });
      }
      return request;
    };
  })()`);
  await page.reload();
  await eventually(() => page.evaluate(() => (window as any).bootReadHeld === true), 'startup saved-grant read is held');
  const newer = await f.newPairing();
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-newer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
  await eventually(async () => await storedGrantDevice(page) === newer.deviceId, 'new grant persisted before startup read returns');
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.evaluate(String.raw`new Promise(resolve => { window.releaseBootRead(); setTimeout(resolve, 0); })`);
  assert.equal(await storedGrantDevice(page), newer.deviceId, 'Late startup completion must not restore the previously saved grant');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: an old create failure cannot clear the new grant first turn', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cc', true); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-first.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await page.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await loaded(page, '#connection', 'end-to-end encrypted');
  let held = false; let release!: () => void;
  await page.route('**/api/v1/cc/peer-keys?**', async route => {
    if (held) { await route.continue(); return; }
    held = true; await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  });
  await page.locator('#new-session').click(); await page.locator('#cwd').fill('/synthetic/old-grant');
  await page.locator('#first-message').fill('Synthetic old grant creation');
  await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
  await eventually(() => held, 'old create key lookup is held');
  await page.locator('#cancel-create').click(); await page.locator('#forget').click();
  const newer = await f.newPairing();
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-next.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#new-session').click();
  const start = page.getByRole('button', { name: 'Start conversation', exact: true });
  assert.equal(await start.isDisabled(), false, 'Reset must release the old create button independently of its unfinished request');
  const first = 'Synthetic new grant first turn';
  await page.locator('#cwd').fill('/synthetic/new-grant'); await page.locator('#first-message').fill(first); await start.click();
  await eventually(() => f.createdIds().length === 1, 'only the new grant creation reached the bridge');
  await page.locator('#create-dialog').waitFor({ state: 'hidden' });
  const rejectedLookup = page.waitForResponse(response => response.url().includes('/api/v1/cc/peer-keys?') && response.status() === 503);
  release(); await (await rejectedLookup).finished();
  assert.equal(await page.locator('#draft').evaluate((input: HTMLTextAreaElement) => input.readOnly), true, 'An old create failure must not clear the current first-turn guard');
  assert.equal(await page.locator('#create-error').textContent(), '');
  f.confirmCreation();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_term_input' && frame.data === first + '\r'), 'new grant first turn is sent once after its own terminal ACK');
  assert.equal(f.commands.filter(frame => frame.type === 'cc_term_input' && frame.data === first + '\r').length, 1);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cc', 'codex', 'cursor', 'grok'] as const) test(`real browser: ${engine} waits for the actual image upload before allowing text to send`, { timeout: 90_000 }, async t => {
  const f = await fixture(t, engine); const { page } = f;
  const isSend = (frame: Frame) => ['cc_term_input', 'cc_send', 'cursor_send', 'gb_prompt'].includes(frame.type);
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.evaluate(() => {
    const globals = window as any; const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      const aad = (args[0] as AesGcmParams).additionalData;
      if (aad && new TextDecoder().decode(aad).endsWith('|0|media')) await new Promise<void>(resolve => { globals.releaseImageEncryption = resolve; });
      return encrypt(...args);
    };
  });
  let release = () => {}; let held = false;
  await page.route(`**/api/v1/${engine}/media`, async route => {
    await new Promise<void>(resolve => { release = resolve; held = true; }); await route.continue();
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6GkAAAAASUVORK5CYII=', 'base64');
  await page.locator('#draft').fill('Describe the attached image');
  const filename = 'delayed-]image(.png';
  await page.locator('#image-file').setInputFiles({ name: filename, mimeType: 'image/png', buffer: png });
  await eventually(async () => page.evaluate(() => typeof (window as any).releaseImageEncryption === 'function'), 'real image encryption is pending');
  assert.equal(held, false, 'Encryption has not reached the upload route');
  assert.equal(await page.locator('#send').isDisabled(), true);
  await page.locator('#composer').evaluate((form: HTMLFormElement) => form.requestSubmit());
  await loaded(page, '#notice', 'image');
  assert.equal(f.commands.some(isSend), false);
  await page.evaluate(() => (window as any).releaseImageEncryption());
  await eventually(() => held, 'real encrypted upload is pending');
  assert.equal(await page.locator('#send').isDisabled(), true);
  await page.locator('#draft').press('Control+Enter');
  await loaded(page, '#notice', 'image');
  assert.equal(f.commands.some(isSend), false);
  assert.equal(await page.locator('#draft').inputValue(), 'Describe the attached image');
  release(); await loaded(page, '#attachments', filename);
  await eventually(async () => !(await page.locator('#send').isDisabled()), 'completed attachment enables explicit send');
  assert.equal(f.commands.some(isSend), false, 'Upload completion never sends automatically');
  if (engine === 'cc') {
    await page.locator('#send').click();
    await page.locator('#terminal-panel').waitFor({ state: 'visible' });
    assert.equal(f.commands.some(isSend), false, 'Opening a terminal is not image execution');
  }
  await page.locator('#send').click();
  await eventually(() => f.commands.some(isSend), 'one complete image message reaches the bridge');
  const sent = f.commands.filter(isSend);
  assert.equal(sent.length, 1); assert.equal(sent[0].sessionId, SESSION);
  const content = engine === 'cc' ? String(sent[0].data).replace(/\r$/, '') : String(sent[0].content);
  const marker = /nexting-e2e-media:v1:([A-Za-z0-9_-]+)/.exec(content);
  assert.ok(marker);
  const ref = JSON.parse(Buffer.from(marker[1], 'base64url').toString());
  assert.equal(ref.filename, filename, 'Filename metadata survives without becoming Markdown syntax');
  const encrypted = Buffer.from(await (await fetch(ref.url)).arrayBuffer());
  assert.deepEqual(openBytes(encrypted, f.keys.cekFor(SESSION), `${SESSION}|0|media`), png);

  // Consume the actual decrypted Web command with the production bridge media
  // pipeline. Successful upload/decryption alone cannot prove image delivery.
  const outputDir = await mkdtemp(path.join(os.tmpdir(), 'agent-browser-media-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const previousState = process.env.NEXTING_SELF_HOSTED_STATE_DIR;
  const previousOrigin = process.env.NEXTING_SELF_HOSTED_MEDIA_ORIGIN;
  let prepared: string;
  try {
    process.env.NEXTING_SELF_HOSTED_STATE_DIR = outputDir;
    process.env.NEXTING_SELF_HOSTED_MEDIA_ORIGIN = f.origin;
    const decrypt = (text: string) => materializePhoneMediaReferences(text, {
      sessionId: SESSION, cek: f.keys.cekFor(SESSION), engine, outputDir,
    });
    prepared = engine === 'cc' ? await prepareCcPhoneContent({
      type: 'cc_term_input', content, mediaDir: () => outputDir, decrypt,
      localize: async () => { throw new Error('Encrypted Web media must use the decrypt path'); },
    }) : await decrypt(content);
  } finally {
    if (previousState === undefined) delete process.env.NEXTING_SELF_HOSTED_STATE_DIR;
    else process.env.NEXTING_SELF_HOSTED_STATE_DIR = previousState;
    if (previousOrigin === undefined) delete process.env.NEXTING_SELF_HOSTED_MEDIA_ORIGIN;
    else process.env.NEXTING_SELF_HOSTED_MEDIA_ORIGIN = previousOrigin;
  }
  if (engine === 'codex') {
    const inputs = codexInputFromContent(prepared, new Map(), outputDir);
    const images = inputs.filter(input => input.type === 'localImage');
    assert.equal(images.length, 1, 'The real Web attachment must become a Codex image input');
    assert.deepEqual(await readFile(images[0].path), png);
    assert.equal(inputs.filter(input => input.type === 'text').map(input => input.text).join('\n'), 'Describe the attached image');
  } else {
    const collected = await collectPromptImages(prepared, async () => { throw new Error('Materialized images must be local'); });
    assert.equal(collected.images.length, 1, 'The real Web attachment must remain image markup after materialization');
    assert.equal(collected.images[0].mimeType, 'image/png');
    assert.deepEqual(Buffer.from(collected.images[0].data, 'base64'), png);
    assert.equal(collected.text, 'Describe the attached image');
  }
  assert.match(content, /^Describe the attached image\n!\[image\]\(nexting-e2e-media:v1:[A-Za-z0-9_-]+\)$/);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: rejected image upload preserves the draft and supports explicit retry or removal', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  let attempts = 0;
  await page.route('**/api/v1/codex/media', async route => { attempts++; if (attempts <= 2) await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }); else await route.continue(); });
  await page.locator('#draft').fill('Retained image draft');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6GkAAAAASUVORK5CYII=', 'base64');
  await page.locator('#image-file').setInputFiles({ name: 'retry-image.png', mimeType: 'image/png', buffer: png });
  await loaded(page, '#attachments', 'Upload failed');
  assert.equal(await page.locator('#send').isDisabled(), true);
  await page.locator('#draft').press('Control+Enter');
  assert.equal(await page.locator('#draft').inputValue(), 'Retained image draft');
  assert.equal(f.commands.some(frame => frame.type === 'cc_send'), false);
  await page.getByRole('button', { name: 'Retry retry-image.png', exact: true }).click();
  await eventually(() => attempts === 2, 'explicit retry reaches real upload route'); await loaded(page, '#attachments', 'Upload failed');
  await page.getByRole('button', { name: 'Remove retry-image.png', exact: true }).click();
  assert.equal(await page.locator('#send').isDisabled(), false); assert.equal(await page.locator('#draft').inputValue(), 'Retained image draft');
  await page.locator('#image-file').setInputFiles({ name: 'retry-image.png', mimeType: 'image/png', buffer: png });
  await eventually(async () => !(await page.locator('#send').isDisabled()), 'a later successful upload clears its failure');
  await page.locator('#send').click(); await eventually(() => f.commands.some(frame => frame.type === 'cc_send'), 'retained draft and image send after recovery');
  assert.match(f.commands.find(frame => frame.type === 'cc_send')!.content, /nexting-e2e-media:v1:/);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const destination of ['conversation', 'engine'] as const) test(`real browser: delayed image completion stays with its original draft across a ${destination} switch`, { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...f.pairing, bridges: f.allBridges })) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await f.addSession('second-image-session', 'Second image conversation'); await loaded(page, '#sessions', 'Second image conversation');
  await page.locator('#sessions .session').filter({ hasText: TITLE }).click(); await loaded(page, '#messages', HISTORY);
  let release = () => {}; let held = false;
  await page.route('**/api/v1/codex/media', async route => { await new Promise<void>(resolve => { release = resolve; held = true; }); await route.continue(); });
  await page.locator('#draft').fill('Original draft with image');
  await page.locator('#image-file').setInputFiles({ name: 'original-image.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6GkAAAAASUVORK5CYII=', 'base64') });
  await eventually(() => held, 'original upload is held');
  if (destination === 'conversation') {
    await page.locator('#sessions .session').filter({ hasText: 'Second image conversation' }).click();
    await page.locator('#draft').fill('Second untouched draft');
  } else await page.getByRole('button', { name: 'Cursor', exact: true }).click();
  const response = page.waitForResponse(res => res.url().endsWith('/api/v1/codex/media'));
  release(); await (await response).finished();
  assert.equal(await page.locator('#attachments').textContent(), '', 'Old upload cannot appear in the new target');
  if (destination === 'conversation') {
    assert.equal(await page.locator('#draft').inputValue(), 'Second untouched draft');
    await page.locator('#sessions .session').filter({ hasText: TITLE }).click();
  } else { await page.getByRole('button', { name: 'Codex', exact: true }).click(); await loaded(page, '#connection', 'end-to-end encrypted'); }
  await loaded(page, '#attachments', 'original-image.png');
  assert.equal(await page.locator('#draft').inputValue(), 'Original draft with image');
  await page.locator('#send').click(); await eventually(() => f.commands.some(frame => frame.type === 'cc_send'), 'original image and draft send together');
  const sent = f.commands.filter(frame => frame.type === 'cc_send'); assert.equal(sent.length, 1); assert.equal(sent[0].sessionId, SESSION); assert.match(sent[0].content, /nexting-e2e-media:v1:/);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const outcome of ['failure', 'success'] as const) test(`real browser: old image upload ${outcome} cannot clear a new grant upload status`, { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-first.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const releases: Array<() => void> = [];
  await page.route('**/api/v1/codex/media', async route => {
    const ordinal = releases.length;
    await new Promise<void>(resolve => { releases.push(resolve); });
    if (ordinal === 0 && outcome === 'failure') await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
    else await route.continue();
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6GkAAAAASUVORK5CYII=', 'base64');
  await page.locator('#image-file').setInputFiles({ name: 'synthetic-old.png', mimeType: 'image/png', buffer: png });
  await eventually(() => releases.length === 1, 'old upload is held');
  await page.locator('#forget').click(); const newer = await f.newPairing();
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-next.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.locator('#image-file').setInputFiles({ name: 'synthetic-new.png', mimeType: 'image/png', buffer: png });
  await eventually(() => releases.length === 2, 'new upload is held');
  const oldResponse = page.waitForResponse(response => response.url().endsWith('/api/v1/codex/media') && (outcome === 'failure' ? response.status() === 503 : response.ok()));
  releases[0](); await (await oldResponse).finished();
  assert.equal(await page.locator('#attachments').textContent(), 'Encrypting image…', 'Old upload finally must not clear the current upload status');
  assert.equal(await page.locator('#notice').textContent(), '', 'Old upload catch must not show its failure in the new grant');
  assert.equal(await page.locator('#send').isDisabled(), true, 'Old completion cannot unblock the new grant upload');
  releases[1](); await loaded(page, '#attachments', 'synthetic-new.png');
  assert.equal((await page.locator('#attachments').textContent())!.includes('synthetic-old.png'), false);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const mode of ['terminal input', 'first-turn hello'] as const) {
  test(`real browser: old grant ${mode} completion cannot restore terminal state or erase new input`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, 'cc'); const { page } = f;
    await page.addInitScript(String.raw`(() => {
      const original = crypto.subtle.encrypt.bind(crypto.subtle);
      let heldFrameId;
      let completeHeldTerminal;
      crypto.subtle.encrypt = async (...args) => {
        const aadText = new TextDecoder().decode(args[0].additionalData);
        const aad = aadText.startsWith('[') ? JSON.parse(aadText) : [];
        if (new TextDecoder().decode(args[2]) === 'Synthetic held terminal input\r') {
          heldFrameId = aad[2];
          window.heldTerminalCompletion = new Promise(resolve => { completeHeldTerminal = resolve; });
          window.heldTerminalEncryption = true;
          await new Promise(resolve => { window.releaseHeldTerminal = resolve; });
        }
        const result = await original(...args);
        // Field encryption is followed by another native encryption for the
        // frame proof. Match its manifest identity so unrelated new-grant
        // work cannot satisfy this barrier. After that proof completes, the
        // dispatch rejection and UI continuations contain only Promise jobs.
        if (typeof heldFrameId === 'string' && aad[0] === 'nexting-e2e-frame-proof' && JSON.parse(aad[4]).e2eFrameId === heldFrameId) {
          window.heldTerminalProofCompleted = true;
          setTimeout(completeHeldTerminal, 0);
        }
        return result;
      };
    })()`);
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-first.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
    if (mode === 'first-turn hello') {
      await page.locator('#new-session').click(); await page.locator('#cwd').fill('/synthetic/held-terminal');
      await page.locator('#first-message').fill('Synthetic held terminal input');
      await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
      await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    } else {
      await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
      await page.locator('#draft').fill('Synthetic terminal opener'); await page.locator('#send').click();
      await page.locator('#terminal-panel').waitFor({ state: 'visible' });
      await page.locator('#terminal-panel').evaluate((panel: HTMLDetailsElement) => { panel.open = true; });
      await page.locator('#terminal-input').fill('Synthetic held terminal input');
      await page.getByRole('button', { name: 'Send input', exact: true }).click();
    }
    await eventually(() => page.evaluate(() => (window as any).heldTerminalEncryption === true), 'old terminal input is held in real encryption');
    await page.locator('#forget').click(); const newer = await f.newPairing();
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-next.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    const title = mode === 'first-turn hello' ? 'Synthetic created conversation' : TITLE;
    await loaded(page, '#sessions', title); await page.locator('#sessions .session').filter({ hasText: title }).click(); await loaded(page, '#messages', HISTORY);
    if (mode === 'terminal input') {
      await page.locator('#draft').fill('Synthetic new terminal opener'); await page.locator('#send').click();
      await page.locator('#terminal-panel').waitFor({ state: 'visible' });
      await page.locator('#terminal-panel').evaluate((panel: HTMLDetailsElement) => { panel.open = true; });
      await page.locator('#terminal-input').fill('Synthetic new grant unsent input');
    }
    const before = await page.locator('#notice').textContent();
    await page.evaluate(String.raw`(async () => { window.releaseHeldTerminal(); await window.heldTerminalCompletion; })()`);
    assert.equal(await page.evaluate(() => (window as any).heldTerminalProofCompleted), true, 'The held frame proof and its Promise continuations must finish before checking isolation');
    assert.equal(await page.locator('#notice').textContent(), before, 'Old terminal failure must not replace the current view notice');
    if (mode === 'terminal input') assert.equal(await page.locator('#terminal-input').inputValue(), 'Synthetic new grant unsent input');
    else assert.equal(await page.locator('#terminal-panel').isVisible(), false, 'Old hello continuation must not restore its terminal in a new grant');
    assert.equal(f.commands.some(frame => frame.type === 'cc_term_input' && frame.data === 'Synthetic held terminal input\r'), false, 'Stopped old client must never dispatch its held input');
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

test('real browser: Claude terminal opens explicitly and binds encrypted Stop to the current native turn', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cc');
  const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await page.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  const message = 'Synthetic terminal message';
  await page.locator('#draft').fill(message);
  await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_term_start'), 'explicit terminal start');
  await page.locator('#terminal-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#draft').inputValue(), message, 'Opening a terminal must preserve the draft');
  assert.equal(f.commands.some(frame => frame.type === 'cc_term_input'), false, 'Terminal startup is not message execution');
  await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_term_input' && frame.data === message + '\r'), 'encrypted terminal input');
  const termId = f.commands.find(frame => frame.type === 'cc_term_start')!.termId;
  f.send({ type: 'cc_term_output', sessionId: SESSION, termId, data: Buffer.from('\x1b[31mSynthetic terminal output\x1b[0m\n<script>inert</script>').toString('base64') });
  await page.locator('#terminal-panel summary').click();
  await loaded(page, '#terminal-output', 'Synthetic terminal output');
  assert.equal(await page.locator('#terminal-output script').count(), 0, 'Terminal bytes must never become executable DOM');
  f.send({ type: 'cc_term_prompt', sessionId: SESSION, termId, promptId: 'synthetic-choice', kind: 'select', title: 'Synthetic terminal question', options: [{ index: 0, label: 'Proceed safely' }, { index: 1, label: 'Keep waiting' }] });
  await page.getByRole('button', { name: 'Proceed safely', exact: true }).click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_term_prompt_answer' && frame.optionIndex === 0), 'encrypted terminal approval');
  const submitted = f.commands.find(frame => frame.type === 'cc_term_input' && frame.data === message + '\r')!;
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'term_turn', payload: { running: true, requestId: submitted.requestId, turnId: 'synthetic-native-user' } });
  await loaded(page, '#send-status', 'Working');
  await page.locator('#stop').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_term_interrupt'), 'exact native turn interruption');
  assert.equal(f.commands.some(frame => frame.type === 'cc_term_stop'), false, 'Stop must interrupt the current turn, not destroy the terminal');
  const cancellation = f.commands.find(frame => frame.type === 'cc_term_interrupt')!;
  assert.equal(cancellation.expectedTurnId, 'synthetic-native-user'); assert.equal(cancellation.termId, termId);
  assert.equal(cancellation.sessionId, SESSION);
  assert.equal(f.commands.some(frame => frame.type === 'cc_term_input' && frame.data === '\x03'), false);
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'interrupt_receipt', payload: { requestId: cancellation.requestId, turnId: cancellation.expectedTurnId, termId, ok: true, accepted: true } });
  await loaded(page, '#send-status', 'waiting for the agent to confirm');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'term_turn', payload: { running: false, outcome: 'completed' } });
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: 'uncorrelated-stop-barrier', text: 'Synthetic uncorrelated terminal barrier' } });
  await loaded(page, '#messages', 'Synthetic uncorrelated terminal barrier');
  assert.match((await page.locator('#send-status').textContent())!, /Stop requested/);
  assert.equal(await page.locator('#stop').isDisabled(), true, 'Unconfirmed Stop cannot be dispatched a second time');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'term_turn', payload: { running: false, outcome: 'interrupted',
    requestId: submitted.requestId, turnId: cancellation.expectedTurnId, stopRequestId: cancellation.requestId,
    eventId: 'synthetic-native-interrupt-event', interruptedMessageId: 'msg_synthetic_assistant' } });
  await loaded(page, '#send-status', 'Stopped');
  assert.equal(JSON.stringify(f.wires).includes(message), false);
  await page.locator('#draft').fill('Synthetic draft preserved after invalid engine output');
  // This frame has a valid native signature and encryption, but its terminal
  // payload is malformed. A rejected UI callback must close the client stream
  // and disable actions, rather than create an unhandled rejection or keep a
  // misleading ready state. The service and bridge remain healthy.
  f.send({ type: 'cc_term_output', sessionId: SESSION, termId, data: 'not-base64!' });
  await eventually(async () => page.locator('#send').isDisabled(), 'malformed terminal output fails closed in browser');
  await eventually(() => f.closedBrowserSockets() > 0, 'rejected UI callback closes the actual browser socket');
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft preserved after invalid engine output');
  assert.equal((await fetch(f.origin + '/health')).status, 200);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cursor', 'grok'] as const) {
  test(`real browser: ${engine} reads native history, sends protected content and answers its native approval`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await loaded(page, '#sessions', TITLE);
    await page.locator('#sessions .session').click();
    await loaded(page, '#messages', HISTORY);
    const text = `Synthetic ${engine} private message`;
    await page.locator('#draft').fill(text); await page.locator('#send').click();
    await eventually(() => f.commands.some(frame => frame.content === text), `${engine} native send`);
    assert.equal(JSON.stringify(f.wires).includes(text), false);
    assert.equal(JSON.stringify(f.wires).includes(HISTORY), false);
    if (engine === 'cursor') {
      f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, capabilityRevision: 'synthetic-caps', kind: 'permission',
        payload: { kind: 'permission', requestId: 'synthetic-cursor-approval', payload: { toolCall: { title: 'Synthetic Cursor permission' }, options: [
          { optionId: 'synthetic:allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'synthetic:deny', name: 'Deny', kind: 'reject_once' },
        ] } } });
      await page.getByRole('button', { name: 'Allow once', exact: true }).click();
      await eventually(() => f.commands.some(frame => frame.type === 'cursor_control_response'), 'native Cursor control response');
      const answer = f.commands.find(frame => frame.type === 'cursor_control_response')!;
      assert.equal(answer.requestId, 'synthetic-cursor-approval');
      assert.equal(answer.capabilityRevision, 'synthetic-caps');
      assert.deepEqual(answer.result, { optionId: 'synthetic:allow-once' });
    } else {
      f.pendingPrompt('synthetic-grok-approval', 'Synthetic Grok permission');
      await page.locator('#reconnect').click();
      await loaded(page, '#connection', 'end-to-end encrypted');
      await loaded(page, '#approvals', 'Synthetic Grok permission');
      assert.equal(f.commands.some(frame => frame.type === 'gb_control_response'), false, 'Snapshot rehydration must not approve a pending request');
      f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_request', payload: {
        promptId: 'synthetic-grok-approval', title: 'Synthetic Grok permission', payload: { command: 'echo synthetic', options: [{ optionId: 'synthetic-once', kind: 'allow_once' }, { optionId: 'synthetic-deny', kind: 'reject_once' }] },
      } });
      await page.getByRole('button', { name: 'Allow once', exact: true }).click();
      await eventually(() => f.commands.some(frame => frame.type === 'gb_control_response'), 'native Grok control response');
      assert.equal(f.commands.find(frame => frame.type === 'gb_control_response')?.allow, true);
      assert.deepEqual(f.commands.find(frame => frame.type === 'gb_control_response')?.payload, { optionId: 'synthetic-once' });
      assert.equal(f.wires.some(frame => String(frame.type).startsWith('gb_')), false, 'Grok business frames must only travel inside the authenticated envelope');
    }
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

test('real browser: Grok snapshot reconciliation retains authenticated prompt details and cannot revive resolved permission', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'grok'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const promptId = 'synthetic-live-before-snapshot';
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_request', payload: { promptId, title: 'Synthetic exact permission', payload: { command: 'echo synthetic once', options: [
    { optionId: 'synthetic-always', kind: 'allow_always' }, { optionId: 'synthetic-once', kind: 'allow_once' }, { optionId: 'synthetic-deny', kind: 'reject_once' },
  ] } } });
  await loaded(page, '#approvals', 'Synthetic exact permission');
  assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).count(), 1);
  f.pendingPrompt(undefined, 'Synthetic old empty directory');
  f.pendingPrompt(promptId, 'Synthetic later directory');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'text', payload: { id: 'snapshot-barrier:1:0', text: 'Synthetic directory order barrier' } });
  await loaded(page, '#messages', 'Synthetic directory order barrier');
  assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).count(), 1, 'A delayed snapshot cannot discard authenticated details for the same live prompt');
  await loaded(page, '#approvals', 'echo synthetic once');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await eventually(() => f.commands.some(frame => frame.type === 'gb_control_response'), 'explicit permission reply');
  const response = f.commands.find(frame => frame.type === 'gb_control_response')!;
  assert.equal(response.promptId, promptId); assert.equal(response.allow, true);
  assert.deepEqual(response.payload, { optionId: 'synthetic-once' });
  f.pendingPrompt(undefined, 'Synthetic stale directory while answering'); f.pendingPrompt(promptId, 'Synthetic pending answer directory');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'text', payload: { id: 'snapshot-barrier:3:0', text: 'Synthetic unanswered reply barrier' } });
  await loaded(page, '#messages', 'Synthetic unanswered reply barrier');
  assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).isDisabled(), true, 'A directory refresh cannot authorize a second answer while its first result is unknown');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_resolved', payload: { promptId, ok: false, reason: 'no_matching_option' } });
  await loaded(page, '#notice', 'no_matching_option');
  assert.equal(await page.getByRole('button', { name: 'Deny', exact: true }).isDisabled(), false, 'A refused response does not mean the native prompt resolved');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_resolved', payload: { promptId, ok: true, reason: 'turn_ended' } });
  f.pendingPrompt(promptId, 'Synthetic stale resolved directory');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'text', payload: { id: 'snapshot-barrier:2:0', text: 'Synthetic resolved order barrier' } });
  await loaded(page, '#messages', 'Synthetic resolved order barrier');
  assert.equal(await page.locator('#approvals').textContent(), '');
  assert.equal(f.commands.filter(frame => frame.type === 'gb_control_response').length, 1, 'Snapshots and resolution never replay a permission answer');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Grok unchanged snapshots retain the approval card and focus while changed requests fence old buttons', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'grok'); const { page } = f;
  await page.goto(f.origin + '/#pair=' + Buffer.from(JSON.stringify(f.pairing)).toString('base64url'));
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const promptId = 'synthetic-stable-permission';
  const request = (id: string, command: string, optionId: string) => f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_request',
    payload: { promptId: id, title: 'Synthetic stable permission', payload: { command, options: [
      { optionId, kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' },
    ] } } });
  f.pendingPrompt(promptId, 'Synthetic stable permission'); request(promptId, 'echo original', 'once-original');
  await loaded(page, '#approvals', 'echo original');
  await page.evaluate(() => {
    const card = document.querySelector('#approvals .approval')!;
    const button = [...card.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === 'Allow once')!;
    button.focus();
    Object.assign(window, { originalApproval: card, originalApprovalButton: button });
  });
  f.pendingPrompt(promptId, 'Synthetic stable permission');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'text', payload: { id: 'stable-card-barrier:1:0', text: 'Synthetic unchanged snapshot applied' } });
  await loaded(page, '#messages', 'Synthetic unchanged snapshot applied');
  assert.deepEqual(await page.evaluate(() => {
    const saved = window as unknown as { originalApproval: Element; originalApprovalButton: HTMLButtonElement };
    return { sameCard: document.querySelector('#approvals .approval') === saved.originalApproval,
      sameFocus: document.activeElement === saved.originalApprovalButton };
  }), { sameCard: true, sameFocus: true }, 'An unrelated directory refresh must not dismantle the permission the user is reviewing');

  request(promptId, 'echo changed details', 'once-revised');
  await loaded(page, '#approvals', 'echo changed details');
  assert.equal(await page.evaluate(() => (window as unknown as { originalApproval: Element }).originalApproval.isConnected), false);
  await page.evaluate(() => {
    (window as unknown as { originalApprovalButton: HTMLButtonElement }).originalApprovalButton.click();
    Object.assign(window, { revisedApprovalButton: [...document.querySelectorAll<HTMLButtonElement>('#approvals button')].find(item => item.textContent === 'Allow once')! });
  });
  const replacement = 'synthetic-replacement-permission';
  f.pendingPrompt(replacement, 'Synthetic replacement permission'); request(replacement, 'echo replacement', 'once-replacement');
  await loaded(page, '#approvals', 'echo replacement');
  await page.evaluate(() => (window as unknown as { revisedApprovalButton: HTMLButtonElement }).revisedApprovalButton.click());
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await eventually(() => f.commands.some(frame => frame.type === 'gb_control_response' && frame.promptId === replacement), 'the current native request accepts one answer');
  assert.deepEqual(f.commands.filter(frame => frame.type === 'gb_control_response').map(frame => ({ promptId: frame.promptId, payload: frame.payload })),
    [{ promptId: replacement, payload: { optionId: 'once-replacement' } }], 'Detached buttons cannot answer a changed or replaced native request');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Grok one-time approval requires a current offered option and reconnect discards old details', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'grok'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  for (const options of [undefined, [{ optionId: 'synthetic-forever', kind: 'allow_always', name: 'Allow once' }, { optionId: 'synthetic-deny', kind: 'reject_once' }]]) {
    const promptId = options ? 'synthetic-always-only' : 'synthetic-no-options';
    f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_request', payload: { promptId, title: promptId, payload: { command: 'synthetic exact operation', ...(options ? { options } : {}) } } });
    await loaded(page, '#approvals', promptId);
    assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).count(), 0);
    await loaded(page, '#approvals', 'does not offer a one-time approval');
    await page.getByRole('button', { name: 'Deny', exact: true }).click();
    await eventually(() => f.commands.some(frame => frame.type === 'gb_control_response' && frame.promptId === promptId), 'explicit denial');
    const response = f.commands.find(frame => frame.type === 'gb_control_response' && frame.promptId === promptId)!;
    assert.equal(response.allow, false);
    if (options) assert.deepEqual(response.payload, { optionId: 'synthetic-deny' });
    f.send({ type: 'gb_event', sessionId: SESSION, kind: 'control_resolved', payload: { promptId, ok: true } });
    await eventually(async () => await page.locator('#approvals').textContent() === '', 'native resolution removes card');
  }
  const promptId = 'synthetic-reconnect-permission';
  const event = { type: 'gb_event', sessionId: SESSION, kind: 'control_request', payload: { promptId, title: promptId, payload: { command: 'synthetic once', options: [{ optionId: 'once', kind: 'allow_once' }] } } };
  f.pendingPrompt(promptId, promptId); f.send(event); await page.getByRole('button', { name: 'Allow once', exact: true }).waitFor();
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  await loaded(page, '#approvals', 'details have not arrived');
  assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).count(), 0);
  f.send(event); await page.getByRole('button', { name: 'Allow once', exact: true }).waitFor();
  assert.equal(f.commands.filter(frame => frame.type === 'gb_control_response').length, 2, 'Reconnection and restored details never answer automatically');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Cursor native event replay stays deduplicated across fresh encryption and manual reconnect', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const nativeEpoch = randomUUID();
  const event = { type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: 'content',
    eventId: randomUUID(), cursorStreamEpoch: nativeEpoch, cursorStreamSequence: 1,
    payload: { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic native once' } } } };
  f.send(event); await loaded(page, '#messages', 'Synthetic native once');
  f.send(event);
  f.send({ ...event, eventId: randomUUID(), cursorStreamSequence: 2, kind: 'activity', payload: { state: 'needs_input' } });
  await loaded(page, '#send-status', 'Waiting for your response');
  assert.equal((await page.locator('#messages').textContent())?.split('Synthetic native once').length, 2);
  const wires = f.wires.filter(frame => frame.eventId === event.eventId);
  assert.equal(wires.length, 2); assert.notEqual(wires[0]!.e2eSequence, wires[1]!.e2eSequence);
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  f.send(event);
  f.send({ ...event, eventId: randomUUID(), cursorStreamSequence: 3, kind: 'activity', payload: { state: 'working' } });
  await loaded(page, '#send-status', 'Working');
  assert.equal((await page.locator('#messages').textContent())?.split('Synthetic native once').length, 2);
  const nextEpoch = randomUUID();
  f.send({ ...event, eventId: randomUUID(), cursorStreamEpoch: nextEpoch, cursorStreamSequence: 1,
    payload: { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic next native epoch' } } } });
  await loaded(page, '#messages', 'Synthetic next native epoch');
  f.send({ ...event, cursorStreamSequence: 999 });
  f.send({ ...event, eventId: randomUUID(), cursorStreamEpoch: nextEpoch, cursorStreamSequence: 2, kind: 'activity', payload: { state: 'needs_input' } });
  await loaded(page, '#send-status', 'Waiting for your response');
  assert.equal((await page.locator('#messages').textContent())?.split('Synthetic native once').length, 2);
  f.manualCursorHistory();
  const reads = () => f.commands.filter(frame => frame.type === 'cursor_load_history');
  const previousReads = reads().length; await page.locator('#refresh').click();
  await eventually(() => reads().length === previousReads + 1, 'fresh request-bound native history');
  f.send({ ...event, eventId: randomUUID(), cursorStreamEpoch: nextEpoch, cursorStreamSequence: 3, kind: 'history_reconcile',
    payload: { requestIds: [reads().at(-1)!.requestId], source: 'bridge_native_events', events: [
      { kind: 'content', block: { id: 'fresh-history', sessionUpdate: 'agent_message_chunk', historical: true, content: { type: 'text', text: 'Synthetic fresh history still arrives' } } },
    ] } });
  await loaded(page, '#messages', 'Synthetic fresh history still arrives');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic native once'), false);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: failed Cursor key fetch and authentication never consume native event identity', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const nativeEpoch = randomUUID();
  const event = { type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: 'content',
    eventId: randomUUID(), cursorStreamEpoch: nativeEpoch, cursorStreamSequence: 1,
    payload: { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic key retry accepted' } } } };
  f.keys.rotate(SESSION); await f.synchronizeKeys();
  let refused = false;
  await page.route('**/api/v1/cursor/session-keys?**', async route => {
    const url = new URL(route.request().url());
    if (!refused && url.searchParams.get('sessionId') === SESSION && url.searchParams.get('keyRevision') === '2') {
      refused = true; await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"synthetic_key_fetch_failure"}' });
    } else await route.continue();
  });
  const beforeKeyFailure = f.closedBrowserSockets(); f.send(event);
  await eventually(() => refused && f.closedBrowserSockets() > beforeKeyFailure, 'failed key fetch closes encrypted stream');
  assert.equal(await page.locator('#notice').textContent(), 'Server request refused (503)', 'Socket closure must preserve the specific key API failure');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic key retry accepted'), false);
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  assert.equal(await page.locator('#notice').textContent(), '', 'Reconnect clears the previous connection error');
  f.send(event); await loaded(page, '#messages', 'Synthetic key retry accepted');
  const next = { ...event, eventId: randomUUID(), cursorStreamSequence: 2,
    payload: { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic proof retry accepted' } } } };
  const beforeProofFailure = f.closedBrowserSockets();
  f.send(next, wire => ({ ...wire, e2eFrameProof: wire.e2eFrameProof.slice(0, 30) + (wire.e2eFrameProof[30] === 'A' ? 'B' : 'A') + wire.e2eFrameProof.slice(31) }));
  await eventually(() => f.closedBrowserSockets() > beforeProofFailure, 'invalid AEAD proof closes encrypted stream');
  const proofError = await page.locator('#notice').textContent();
  assert.ok(proofError && !proofError.includes('Check this pairing') && !proofError.includes('(503)'), 'The new connection preserves its own decryption failure');
  assert.equal(await page.locator('#connection').textContent(), proofError);
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic proof retry accepted'), false);
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  assert.equal(await page.locator('#notice').textContent(), '');
  f.send(next); await loaded(page, '#messages', 'Synthetic proof retry accepted');
  assert.equal((await page.locator('#messages').textContent())?.split('Synthetic key retry accepted').length, 2);
  assert.equal((await page.locator('#messages').textContent())?.split('Synthetic proof retry accepted').length, 2);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Cursor requires request-bound history contents and preserves the last conversation on failure', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click();
  await loaded(page, '#messages', HISTORY);
  f.manualCursorHistory();
  const reads = () => f.commands.filter(frame => frame.type === 'cursor_load_history');
  const refresh = async () => {
    const previous = reads().length; await page.locator('#refresh').click();
    await eventually(() => reads().length === previous + 1, 'Cursor history read reaches the computer');
    return String(reads().at(-1)!.requestId);
  };
  const send = (kind: string, payload: Frame) => f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind, payload });
  const receiptOnly = await refresh();
  send('history_refresh_result', { requestId: receiptOnly, ok: true });
  await loaded(page, '#notice', 'has not returned this conversation');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));

  const failed = await refresh();
  send('history_reset', { requestIds: [failed] });
  send('content', { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic incomplete replay' } } });
  send('activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic incomplete replay'), false);
  send('history_refresh_result', { requestId: failed, ok: false, error: 'synthetic_history_unavailable' });
  await loaded(page, '#notice', 'Could not load history');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal(await page.locator('#send').isDisabled(), false);

  const stale = await refresh(); const malformed = await refresh();
  const events = (value: string) => [{ kind: 'content', block: { id: 'synthetic-native-row', sessionUpdate: 'agent_message_chunk', historical: true, content: { type: 'text', text: value } } }];
  send('history_reconcile', { requestIds: [malformed], source: 'bridge_native_events', events: {} });
  await loaded(page, '#notice', 'invalid history page');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  send('history_reconcile', { requestIds: [malformed], source: 'bridge_native_events', events: events('Synthetic retired malformed read') });
  const current = await refresh();
  send('history_reconcile', { requestIds: [current], source: 'bridge_native_events', events: events('Synthetic complete native history') });
  send('history_refresh_result', { requestId: current, ok: true });
  send('history_reconcile', { requestIds: [stale], source: 'bridge_native_events', events: events('Synthetic stale native history') });
  send('history_reset', { requestIds: [stale] });
  send('history_refresh_result', { requestId: stale, ok: false });
  send('activity', { state: 'needs_input' });
  await loaded(page, '#send-status', 'Waiting for your response');
  const content = await page.locator('#messages').textContent();
  assert.ok(content?.includes('Synthetic complete native history'));
  assert.equal(content?.includes('Synthetic stale native history'), false);
  assert.equal(content?.includes('Synthetic retired malformed read'), false);
  assert.equal(content?.includes(HISTORY), false);
  assert.equal(await page.locator('#notice').isHidden(), true);

  const streamed = await refresh();
  send('history_reset', { requestIds: [streamed] });
  send('content', { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic complete replay' } } });
  send('history_refresh_result', { requestId: streamed, ok: true });
  await loaded(page, '#messages', 'Synthetic complete replay');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic complete native history'), false);
  assert.equal(await page.locator('#send').isDisabled(), false);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: a newer Cursor refresh quarantines the rest of an older failed replay', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  f.manualCursorHistory();
  const reads = () => f.commands.filter(frame => frame.type === 'cursor_load_history');
  const refresh = async () => {
    const count = reads().length; await page.locator('#refresh').click();
    await eventually(() => reads().length === count + 1, 'overlapping Cursor history request reaches bridge');
    return String(reads().at(-1)!.requestId);
  };
  const send = (kind: string, payload: Frame) => f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind, payload });
  const content = (text: string) => send('content', { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  const old = await refresh();
  send('history_reset', { requestIds: [old] }); content('Synthetic obsolete replay beginning'); send('activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  const current = await refresh();
  await page.locator('#draft').fill('Synthetic draft while replay is quarantined');
  content('Synthetic obsolete replay after second refresh'); send('activity', { state: 'needs_input' });
  await loaded(page, '#send-status', 'Waiting for your response');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic obsolete replay'), false);
  assert.equal(await page.locator('#send').isDisabled(), true);
  send('history_refresh_result', { requestId: old, ok: false }); send('activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  send('history_reconcile', { requestIds: [current], source: 'bridge_native_events', events: [
    { kind: 'content', block: { id: 'current-refresh', historical: true, sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic newest authoritative history' } } },
  ] });
  send('history_refresh_result', { requestId: current, ok: true });
  await loaded(page, '#messages', 'Synthetic newest authoritative history');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic obsolete replay'), false);
  assert.equal((await page.locator('#messages').textContent())?.includes(HISTORY), false);
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft while replay is quarantined');
  assert.equal(await page.locator('#send').isDisabled(), false);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: oversized Cursor replay stays quarantined until receipt and a later atomic refresh recovers', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  f.manualCursorHistory();
  const reads = () => f.commands.filter(frame => frame.type === 'cursor_load_history');
  const refresh = async () => {
    const count = reads().length; await page.locator('#refresh').click();
    await eventually(() => reads().length === count + 1, 'bounded Cursor refresh reaches bridge');
    return String(reads().at(-1)!.requestId);
  };
  const send = (kind: string, payload: Frame) => f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind, payload });
  const content = (text: string) => send('content', { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  const oversized = await refresh();
  send('history_reset', { requestIds: [oversized] }); content('X'.repeat(1024 * 1024));
  await loaded(page, '#notice', 'exceeds the browser read limit');
  content('Synthetic late content after overflow'); send('activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic late content'), false);
  assert.equal(await page.locator('#send').isDisabled(), true);
  send('history_refresh_result', { requestId: oversized, ok: true });
  await eventually(async () => !(await page.locator('#send').isDisabled()), 'oversized producer receipt releases quarantine');
  assert.ok((await page.locator('#notice').textContent())?.includes('exceeds the browser read limit'));
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  const recovered = await refresh();
  send('history_reconcile', { requestIds: [recovered], source: 'bridge_native_events', events: [
    { kind: 'content', block: { id: 'recovered-small-history', historical: true, sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic bounded history recovered' } } },
  ] });
  send('history_refresh_result', { requestId: recovered, ok: true });
  await loaded(page, '#messages', 'Synthetic bounded history recovered');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic late content'), false);
  assert.equal(await page.locator('#notice').isHidden(), true);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Cursor replay quarantine survives switching away and returning before completion', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  const otherId = 'synthetic-cursor-other'; const otherTitle = 'Synthetic other Cursor conversation';
  await f.addSession(otherId, otherTitle); await loaded(page, '#sessions', otherTitle);
  const select = (title: string) => page.locator('#sessions .session').filter({ hasText: title }).click();
  await select(otherTitle); await loaded(page, '#messages', HISTORY);
  await select(TITLE); await loaded(page, '#messages', HISTORY);
  f.manualCursorHistory();
  const reads = () => f.commands.filter(frame => frame.type === 'cursor_load_history' && frame.sessionId === SESSION);
  const count = reads().length; await page.locator('#refresh').click();
  await eventually(() => reads().length === count + 1, 'first Cursor replay requested');
  const old = String(reads().at(-1)!.requestId);
  const send = (sessionId: string, kind: string, payload: Frame) => f.send({ type: 'cursor_event', sessionId, sourceDeviceId: f.bridgeId, kind, payload });
  const content = (text: string) => send(SESSION, 'content', { kind: 'content', block: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  send(SESSION, 'history_reset', { requestIds: [old] }); content('Synthetic abandoned view replay'); send(SESSION, 'activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  await select(otherTitle); await page.locator('#draft').fill('Synthetic other conversation draft');
  content('Synthetic replay while inactive'); send(otherId, 'activity', { state: 'needs_input' });
  await loaded(page, '#send-status', 'Waiting for your response');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic replay while inactive'), false);
  const beforeReturn = reads().length; await select(TITLE);
  await eventually(() => reads().length === beforeReturn + 1, 'returned Cursor view requests a fresh snapshot');
  const current = String(reads().at(-1)!.requestId);
  content('Synthetic abandoned replay after returning'); send(SESSION, 'activity', { state: 'working' });
  await loaded(page, '#send-status', 'Working');
  assert.ok((await page.locator('#messages').textContent())?.includes(HISTORY));
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic abandoned'), false);
  assert.equal(await page.locator('#send').isDisabled(), true);
  send(SESSION, 'history_refresh_result', { requestId: old, ok: false });
  send(SESSION, 'history_reconcile', { requestIds: [current], source: 'bridge_native_events', events: [
    { kind: 'content', block: { id: 'returned-refresh', historical: true, sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic returned conversation history' } } },
  ] });
  send(SESSION, 'history_refresh_result', { requestId: current, ok: true });
  await loaded(page, '#messages', 'Synthetic returned conversation history');
  assert.equal((await page.locator('#messages').textContent())?.includes('Synthetic abandoned'), false);
  assert.equal(await page.locator('#send').isDisabled(), false);
  await select(otherTitle);
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic other conversation draft');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cc', 'codex', 'cursor', 'grok'] as const) {
  test(`real browser: ${engine} creates a session and continues on the confirmed native identity`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine, true); const { page } = f;
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await page.locator('#new-session').click();
    await page.locator('#cwd').fill('/synthetic/new-project');
    const first = `Synthetic first ${engine} request`;
    await page.locator('#first-message').fill(first);
    await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
    const creationType = engine === 'cc' ? 'cc_term_start' : engine === 'grok' ? 'gb_session_new' : engine === 'cursor' ? 'cursor_create_turn' : 'cc_create_turn';
    await eventually(() => f.commands.some(frame => frame.type === creationType), `${engine} creation admitted and natively decrypted`);
    await eventually(() => f.createdIds().length === 1, `${engine} native session created`);
    assert.equal(await page.locator('#send').isDisabled(), true, 'Send must wait for native creation confirmation');
    f.confirmCreation();
    const canonical = f.createdIds()[0];
    const creation = f.commands.find(frame => frame.type === creationType)!;
    assert.equal(creation.cwd, '/synthetic/new-project');
    if (engine === 'grok') {
      assert.equal(creation.permissionMode, 'ask');
      assert.deepEqual(grokSessionMeta(creation.permissionMode), { permissionMode: 'default' }, 'The Web wire mode must map to native interactive permission semantics');
    }
    if (engine === 'cc' || engine === 'grok') {
      await eventually(() => f.commands.some(frame => frame.sessionId === canonical && (frame.content === first || frame.data === first + '\r')), `${engine} first message after native confirmation`);
    } else assert.equal(creation.content, first);
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    await eventually(async () => !(await page.locator('#send').isDisabled()), `${engine} created session ready`);
    const followup = `Synthetic follow-up ${engine} request`;
    await page.locator('#draft').fill(followup); await page.locator('#send').click();
    await eventually(() => f.commands.some(frame => frame.sessionId === canonical && (frame.content === followup || frame.data === followup + '\r')), `${engine} follow-up uses confirmed identity`);
    assert.equal(f.commands.filter(frame => frame.type === creationType).length, 1);
    assert.equal(JSON.stringify(f.wires).includes(first), false);
    assert.equal(JSON.stringify(f.wires).includes('/synthetic/new-project'), false);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

for (const engine of ['codex', 'cursor'] as const) for (const inactive of [false, true]) {
  test(`real browser: ${engine} confirmed session survives an uncertain first turn in ${inactive ? 'inactive' : 'active'} view`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine, true); const { page } = f;
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await page.locator('#new-session').click(); await page.locator('#cwd').fill('/synthetic/new-project');
    const first = `Synthetic uncertain ${engine} first turn`;
    await page.locator('#first-message').fill(first);
    await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
    await eventually(() => f.createdIds().length === 1, 'native session is created before its first turn acknowledgement');
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    const canonical = f.createdIds()[0];
    if (inactive) {
      await page.locator('#sessions .session').filter({ hasText: TITLE }).click();
      await page.locator('#draft').fill('Synthetic other conversation draft');
    }
    f.completeCreation({ ok: false, error: 'turn_ack_timeout', ...(engine === 'cursor' ? { state: 'unknown' } : {}) });
    await loaded(page, '#sessions', 'Synthetic created conversation');
    if (!inactive) await loaded(page, '#notice', 'turn_ack_timeout');
    else {
      // The queued history response follows the receipt, proving the inactive
      // receipt has been processed before we return to its canonical row.
      await loaded(page, '#messages', HISTORY);
      assert.equal(await page.locator('#draft').inputValue(), 'Synthetic other conversation draft');
      await loaded(page, '#title', TITLE);
    }
    const sends = () => f.commands.filter(frame => ['cc_send', 'cursor_send'].includes(frame.type));
    assert.equal(sends().length, 0, 'A failure receipt never resubmits the first turn');
    await page.locator('#sessions .session').filter({ hasText: 'Synthetic created conversation' }).click();
    await loaded(page, '#messages', HISTORY);
    assert.equal(await page.locator('#send').isDisabled(), false, 'Selecting the confirmed native session cannot restore a provisional creation lock');
    await loaded(page, '.send-receipts', first);
    await loaded(page, '.send-receipts', 'Result unknown');
    assert.equal((await page.locator('.send-receipts').textContent())?.includes('Not accepted'), false);
    assert.equal(sends().length, 0);
    const followup = 'Synthetic explicit follow-up after reading the native conversation';
    await page.locator('#draft').fill(followup); await page.locator('#send').click();
    await eventually(() => sends().length === 1, 'explicit new turn reaches the confirmed session');
    assert.equal(sends()[0].sessionId, canonical); assert.equal(sends()[0].content, followup);
    assert.equal(f.commands.filter(frame => ['cc_create_turn', 'cursor_create_turn'].includes(frame.type)).length, 1);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

for (const engine of ['codex', 'cursor', 'grok'] as const) {
  test(`real browser: ${engine} creation failure survives the first confirmation deadline`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine, true); const { page } = f;
    await page.clock.install();
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await page.locator('#new-session').click(); await page.locator('#cwd').fill('/synthetic/new-project');
    const first = `Synthetic retained ${engine} first request`;
    await page.locator('#first-message').fill(first);
    await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
    const creationType = engine === 'grok' ? 'gb_session_new' : engine === 'cursor' ? 'cursor_create_turn' : 'cc_create_turn';
    await eventually(() => f.commands.some(frame => frame.type === creationType), 'creation reaches synthetic native engine');
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    const command = f.commands.find(frame => frame.type === creationType)!;
    const request = command.provisionalSessionId ?? command.requestId;
    const error = 'Synthetic native creation error';
    f.send(engine === 'grok'
      ? { type: 'gb_event', sessionId: 'new', kind: 'send_receipt', payload: { requestId: request, ok: false, error } }
      : { type: engine === 'cursor' ? 'cursor_event' : 'cc_event', sessionId: request, kind: 'create_turn_receipt',
        ...(engine === 'cursor' ? { sourceDeviceId: f.bridgeId } : {}),
        payload: { intentId: request, ok: false, error,
          ...(engine === 'cursor' ? { provisionalSessionId: request, state: 'unknown', nativeError: true } : {}) } });
    await loaded(page, '#notice', error);
    const failure = await page.locator('#notice').textContent();
    await page.clock.fastForward(31_000);
    assert.equal(await page.locator('#notice').textContent(), failure, 'An explicit native failure is not missing confirmation');
    assert.equal(await page.locator('#send').isDisabled(), true, 'Failed creation must not authorize provisional-session sends');
    assert.equal(f.commands.filter(frame => frame.type === creationType).length, 1, 'Failure must not retry creation');
    assert.equal(f.commands.some(frame => ['cc_send', 'cursor_send', 'gb_send', 'cc_term_input'].includes(frame.type)), false);
    if (engine === 'grok') assert.equal(await page.locator('#draft').inputValue(), first);
    else assert.ok((await page.locator('#messages').textContent())?.includes(first), 'The original request remains visible');
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

for (const engine of ['cc', 'grok'] as const) {
  test(`real browser: ${engine} late creation confirmation does not submit the first turn`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine, true); const { page } = f;
    await page.clock.install(); await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await page.locator('#new-session').click(); await page.locator('#cwd').fill('/synthetic/new-project');
    const first = `Synthetic late ${engine} draft`; await page.locator('#first-message').fill(first);
    await page.getByRole('button', { name: 'Start conversation', exact: true }).click();
    await eventually(() => f.createdIds().length === 1, 'synthetic native creation held before acknowledgement');
    await page.locator('#create-dialog').waitFor({ state: 'hidden' });
    await page.clock.fastForward(31_000); await loaded(page, '#notice', 'Creation is not yet confirmed');
    f.confirmCreation();
    if (engine === 'cc') await page.locator('#terminal-panel').waitFor({ state: 'visible' });
    else await eventually(async () => !(await page.locator('#send').isDisabled()), 'late canonical acknowledgement arrives');
    assert.equal(await page.locator('#draft').inputValue(), first);
    assert.equal(f.commands.some(frame => ['gb_send', 'cc_term_input'].includes(frame.type)), false, 'A late acknowledgement must not send the expired first-turn intent');
    if (engine === 'cc') {
      assert.equal(await page.locator('#send').isDisabled(), false, 'The confirmed terminal enables explicit user sending');
      await page.locator('#send').click();
      await eventually(() => f.commands.some(frame => frame.type === 'cc_term_input' && frame.data === first + '\r'), 'user explicitly sends the retained first draft');
      const turns = f.commands.filter(frame => frame.type === 'cc_term_input');
      assert.equal(turns.length, 1, 'Late confirmation and explicit send together must dispatch exactly one turn');
      assert.equal(turns[0].sessionId, f.createdIds()[0]);
      assert.equal(await page.locator('#draft').inputValue(), '');
    }
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

test('real browser: switching views during encryption clears only the accepted originating draft', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.addInitScript(() => {
    const globals = window as any;
    globals.syntheticEncryptionWaits = [];
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (globals.pauseSyntheticEncryption) await new Promise<void>(resolve => globals.syntheticEncryptionWaits.push(resolve));
      return original(...args);
    };
  });
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await f.addSession('synthetic-second-session', 'Synthetic second conversation');
  await loaded(page, '#sessions', 'Synthetic second conversation');
  await page.locator('#sessions .session').filter({ hasText: TITLE }).click();
  await loaded(page, '#messages', HISTORY);
  await page.locator('#draft').fill('Synthetic draft sent from the first view');
  await page.evaluate(() => { (window as any).pauseSyntheticEncryption = true; });
  await page.locator('#send').click();
  await eventually(async () => page.evaluate(() => (window as any).syntheticEncryptionWaits.length > 0), 'browser send paused inside real encryption');
  await page.locator('#sessions .session').filter({ hasText: 'Synthetic second conversation' }).click();
  await page.locator('#draft').fill('Synthetic unsent draft for the second view');
  await page.evaluate(() => {
    const globals = window as any; globals.pauseSyntheticEncryption = false;
    for (const resolve of globals.syntheticEncryptionWaits.splice(0)) resolve();
  });
  await eventually(() => f.commands.some(frame => frame.type === 'cc_send' && frame.sessionId === SESSION && frame.content === 'Synthetic draft sent from the first view'), 'original session receives exactly the accepted draft');
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic unsent draft for the second view');
  await page.locator('#sessions .session').filter({ hasText: TITLE }).click();
  assert.equal(await page.locator('#draft').inputValue(), '', 'Accepted original draft must not remain cached for a duplicate send');
  await page.locator('#sessions .session').filter({ hasText: 'Synthetic second conversation' }).click();
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic unsent draft for the second view');
  assert.equal(f.commands.filter(frame => frame.type === 'cc_send').length, 1);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: inactive conversation approvals survive view changes and consume native cancellations and receipts', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  const secondId = 'synthetic-background-session'; const secondTitle = 'Synthetic background conversation';
  await f.addSession(secondId, secondTitle); await loaded(page, '#sessions', secondTitle);
  const select = async (title: string) => { await page.locator('#sessions .session').filter({ hasText: title }).click(); await loaded(page, '#messages', HISTORY); };
  const request = (id: string) => f.send({ type: 'cc_control_request', sessionId: secondId, controlRequestId: id,
    toolName: 'Synthetic background permission', input: normalizeCodexControlRequest({
      id: `native-${id}`, method: 'item/commandExecution/requestApproval', params: { command: 'echo synthetic background', availableDecisions: ['accept', 'decline'] },
    }, id).input });
  const flushToVisibleView = async (id: string) => {
    f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: id, text: id } });
    await loaded(page, '#messages', id);
  };
  await select(TITLE); request('background-cancel'); await flushToVisibleView('synthetic-background-request-observed');
  assert.equal(await page.locator('#approvals').textContent(), '', 'Another conversation must not display an actionable card in this view');
  await select(secondTitle); await loaded(page, '#approvals', 'Synthetic background permission');
  await select(TITLE); await select(secondTitle); await loaded(page, '#approvals', 'Synthetic background permission');
  await select(TITLE);
  f.send({ type: 'cc_control_cancel', sessionId: secondId, controlRequestId: 'background-cancel', intent: 'cc_control_cancel' });
  await flushToVisibleView('synthetic-background-cancel-observed');
  await select(secondTitle); assert.equal(await page.locator('#approvals').textContent(), '');
  request('background-receipt'); await loaded(page, '#approvals', 'Synthetic background permission');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_answer' && frame.controlRequestId === 'background-receipt'), 'native answer for the correct background session');
  const answer = f.commands.find(frame => frame.type === 'cc_answer' && frame.controlRequestId === 'background-receipt')!;
  assert.equal(answer.sessionId, secondId); assert.equal(answer.updatedInput.decision, 'accept');
  await select(TITLE);
  f.send({ type: 'cc_event', sessionId: secondId, kind: 'control_receipt', payload: { controlRequestId: 'background-receipt', ok: true, status: 'accepted' } });
  await flushToVisibleView('synthetic-background-receipt-observed');
  await select(secondTitle); assert.equal(await page.locator('#approvals').textContent(), '');
  assert.equal(f.commands.filter(frame => frame.type === 'cc_answer').length, 1, 'Cancelled requests are never answered automatically');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: actual Codex cumulative deltas and completion trio render one canonical bubble', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  const adapter = createCodexAdapter({ asyncQuestionStore: createAsyncQuestionStore() });
  t.after(() => adapter.dispose?.());
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  const translate = (method: string, params: Frame) => {
    const frames = adapter.translate({ method, params }, { write() {} });
    for (const frame of frames) if (frame.type === 'event') f.send({ type: 'cc_event', sessionId: SESSION, kind: frame.kind, payload: frame.payload });
    return frames;
  };
  translate('turn/started', { turn: { id: 'synthetic-stream-turn' } });
  translate('item/agentMessage/delta', { turnId: 'synthetic-stream-turn', itemId: 'synthetic-stream-answer', delta: 'He' });
  await loaded(page, '#messages', 'He');
  translate('item/agentMessage/delta', { turnId: 'synthetic-stream-turn', itemId: 'synthetic-stream-answer', delta: 'llo' });
  await loaded(page, '#messages', 'Hello');
  const final = translate('item/completed', { turnId: 'synthetic-stream-turn', item: { id: 'synthetic-stream-answer', type: 'agentMessage', text: 'Hello' } });
  for (const kind of ['stream_text_delta', 'assistant', 'transcript_append']) assert.ok(final.some(frame => frame.type === 'event' && frame.kind === kind));
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: 'synthetic-stream-barrier', text: 'Synthetic completion observed' } });
  await loaded(page, '#messages', 'Synthetic completion observed');
  assert.deepEqual(await page.locator('#messages .message > div').allTextContents(), [HISTORY, 'Hello', 'Synthetic completion observed']);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Codex Stop binds the observed turn and distinguishes request acceptance from interruption', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.clock.install();
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  f.holdNextHistory('Synthetic stop observation barrier');
  await page.locator('#sessions .session').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_get_transcript'), 'history request queued');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'codex_observation', payload: { observationState: 'observing', generationId: 'synthetic-owner', connectionEpoch: 1, status: 'running', activeTurnId: 'synthetic-turn-a', turnId: 'synthetic-turn-a' } });
  f.releaseHistory(); await loaded(page, '#messages', 'Synthetic stop observation barrier');
  await page.locator('#stop').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_interrupt'), 'native interrupt request');
  const first = f.commands.find(frame => frame.type === 'cc_interrupt')!;
  assert.equal(first.expectedTurnId, 'synthetic-turn-a');
  const receipt = (state: string, ok: boolean, extra: Frame = {}) => f.send({ type: 'cc_event', sessionId: SESSION, kind: 'interrupt_receipt', payload: { requestId: first.requestId, expectedTurnId: first.expectedTurnId, ok, state, ...extra } });
  receipt('accepted', true);
  await loaded(page, '#send-status', 'waiting for Codex to confirm');
  assert.equal(await page.locator('#stop').isDisabled(), true, 'An accepted Stop remains pending and must not be repeated');
  await page.clock.fastForward(20_001);
  await loaded(page, '#send-status', 'Stop not confirmed');
  receipt('unconfirmed', false, { error: 'dispatch_unconfirmed' });
  await loaded(page, '#send-status', 'Stop not confirmed');
  receipt('rejected', false, { error: 'turn_mismatch' });
  await loaded(page, '#send-status', 'Stop refused: turn_mismatch');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'codex_observation', payload: { observationState: 'observing', generationId: 'synthetic-owner', connectionEpoch: 1, status: 'running', activeTurnId: 'synthetic-turn-b', turnId: 'synthetic-turn-b' } });
  await loaded(page, '#send-status', 'Working');
  receipt('interrupted', true, { cancelled: true });
  await page.locator('#stop').click();
  await eventually(() => f.commands.filter(frame => frame.type === 'cc_interrupt').length === 2, 'new turn remains independently stoppable');
  const second = f.commands.filter(frame => frame.type === 'cc_interrupt')[1];
  assert.equal(second.expectedTurnId, 'synthetic-turn-b');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'interrupt_receipt', payload: { requestId: second.requestId, expectedTurnId: second.expectedTurnId, ok: true, state: 'interrupted', cancelled: true } });
  await loaded(page, '#send-status', 'Stopped');
  assert.equal(await page.locator('#stop').isDisabled(), true);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Codex Stop cannot borrow history, another session or a disconnected observation', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await f.addSession('synthetic-other-stop-session', 'Synthetic other stop conversation');
  await page.locator('#sessions .session').filter({ hasText: TITLE }).click(); await loaded(page, '#messages', HISTORY);
  assert.equal(await page.locator('#stop').isDisabled(), true);
  const observe = (sessionId: string, turnId: string, activeTurnId?: string) => f.send({ type: 'cc_event', sessionId, kind: 'codex_observation', payload: { observationState: 'observing', generationId: 'synthetic-stop-owner', connectionEpoch: 1, status: 'running', turnId, ...(activeTurnId ? { activeTurnId } : {}) } });
  observe(SESSION, 'history-only-turn'); await loaded(page, '#send-status', 'Working');
  assert.equal(await page.locator('#stop').isDisabled(), true, 'A running rollout without activeTurnId is not controllable');
  observe('synthetic-other-stop-session', 'other-turn', 'other-turn');
  observe(SESSION, 'current-turn', 'current-turn');
  await eventually(async () => !await page.locator('#stop').isDisabled(), 'current native target enables Stop');
  await page.locator('#stop').click();
  await eventually(() => f.commands.filter(frame => frame.type === 'cc_interrupt').length === 1, 'first exact Stop');
  assert.equal(f.commands.find(frame => frame.type === 'cc_interrupt')?.expectedTurnId, 'current-turn');
  await page.locator('#sessions .session').filter({ hasText: 'Synthetic other stop conversation' }).click();
  await loaded(page, '#title', 'Synthetic other stop conversation');
  assert.equal(await page.locator('#stop').isDisabled(), true, 'Selecting a cached session requires fresh native observation');
  observe('synthetic-other-stop-session', 'other-current-turn', 'other-current-turn');
  await eventually(async () => !await page.locator('#stop').isDisabled(), 'fresh selected observation enables Stop');
  await page.locator('#reconnect').click(); await loaded(page, '#connection', 'end-to-end encrypted');
  assert.equal(await page.locator('#stop').isDisabled(), true, 'Reconnect must not reuse the last connection stop target');
  assert.equal(f.commands.filter(frame => frame.type === 'cc_interrupt').length, 1, 'Reconnection never retries the uncertain Stop');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: image upload cannot erase a pending or unconfirmed Codex Stop', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.clock.install(); await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'codex_observation', payload: { observationState: 'observing', generationId: 'synthetic-image-stop', connectionEpoch: 1, status: 'running', activeTurnId: 'image-turn', turnId: 'image-turn' } });
  await loaded(page, '#send-status', 'Working'); await page.locator('#stop').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_interrupt'), 'stop request dispatched');
  const stop = f.commands.find(frame => frame.type === 'cc_interrupt')!;
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'interrupt_receipt', payload: { requestId: stop.requestId, expectedTurnId: stop.expectedTurnId, ok: true, state: 'accepted' } });
  await loaded(page, '#send-status', 'waiting for Codex to confirm');
  for (const uncertain of [false, true]) {
    let release = () => {}; let held = false;
    const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
    await page.route('**/api/v1/codex/media', async route => { held = true; await gate; await route.continue(); });
    const name = uncertain ? 'synthetic-unconfirmed-stop.png' : 'synthetic-pending-stop.png';
    await page.locator('#image-file').setInputFiles({ name, mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6xkAAAAASUVORK5CYII=', 'base64') });
    await eventually(() => held, 'image upload held independently of native stop');
    if (uncertain) f.send({ type: 'cc_event', sessionId: SESSION, kind: 'interrupt_receipt', payload: { requestId: stop.requestId, expectedTurnId: stop.expectedTurnId, ok: false, state: 'unconfirmed', error: 'dispatch_unconfirmed' } });
    const expected = uncertain ? 'Stop not confirmed' : 'waiting for Codex to confirm';
    await loaded(page, '#send-status', expected);
    release(); await loaded(page, '#attachments', name);
    await loaded(page, '#send-status', expected);
    await page.unroute('**/api/v1/codex/media');
  }
  assert.equal(f.commands.filter(frame => frame.type === 'cc_interrupt').length, 1);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: encryption delay preserves refreshed history and serializes Send before Stop', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.addInitScript(() => {
    const globals = window as any; globals.syntheticEncryptionWaits = [];
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (globals.pauseSyntheticEncryption) await new Promise<void>(resolve => globals.syntheticEncryptionWaits.push(resolve));
      return original(...args);
    };
  });
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'codex_observation', payload: { observationState: 'observing', generationId: 'synthetic-ordered-owner', connectionEpoch: 1, status: 'running', activeTurnId: 'synthetic-ordered-turn', turnId: 'synthetic-ordered-turn' } });
  await loaded(page, '#send-status', 'Working');
  f.holdNextHistory('Synthetic fresh history arriving during encryption');
  const reads = f.commands.filter(frame => frame.type === 'cc_get_transcript').length;
  await page.locator('#refresh').click();
  await eventually(() => f.commands.filter(frame => frame.type === 'cc_get_transcript').length > reads, 'native transcript request is held');
  await page.locator('#draft').fill('Synthetic ordered send');
  await page.evaluate(() => { (window as any).pauseSyntheticEncryption = true; });
  await page.locator('#send').click();
  await eventually(async () => page.evaluate(() => (window as any).syntheticEncryptionWaits.length > 0), 'composer paused in native browser encryption');
  f.releaseHistory(); await loaded(page, '#messages', 'Synthetic fresh history arriving during encryption');
  await page.locator('#stop').click();
  assert.equal(f.commands.some(frame => frame.type === 'cc_send' || frame.type === 'cc_interrupt'), false);
  await page.evaluate(() => {
    const globals = window as any; globals.pauseSyntheticEncryption = false;
    for (const resolve of globals.syntheticEncryptionWaits.splice(0)) resolve();
  });
  await eventually(() => f.commands.some(frame => frame.type === 'cc_interrupt'), 'native ordered interrupt');
  assert.deepEqual(f.commands.filter(frame => frame.type === 'cc_send' || frame.type === 'cc_interrupt').map(frame => frame.type), ['cc_send', 'cc_interrupt']);
  assert.equal(f.commands.find(frame => frame.type === 'cc_interrupt')?.expectedTurnId, 'synthetic-ordered-turn');
  await loaded(page, '#messages', 'Synthetic ordered send');
  await loaded(page, '#messages', 'Synthetic fresh history arriving during encryption');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: one grant cannot drive the same engine from two active tabs', { timeout: 90_000 }, async t => {
  const f = await fixture(t); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted'); await loaded(page, '#sessions', TITLE);
  const second = await page.context().newPage();
  second.on('pageerror', error => f.pageErrors.push(error.message));
  await second.goto(f.origin);
  await loaded(second, '#notice', 'another tab');
  assert.equal(await second.locator('#send').isDisabled(), true);
  assert.equal((await page.locator('#connection').textContent())!.includes('end-to-end encrypted'), true, 'The original owner remains connected');
  await page.locator('#forget').click();
  await second.locator('#reconnect').click();
  await loaded(second, '#connection', 'end-to-end encrypted'); await loaded(second, '#sessions', TITLE);
  await second.locator('#sessions .session').click(); await loaded(second, '#messages', HISTORY);
  await second.locator('#draft').fill('Synthetic send after tab handoff'); await second.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_send' && frame.content === 'Synthetic send after tab handoff'), 'new tab owns the grant after explicit release');
  assert.equal(f.commands.filter(frame => frame.type === 'cc_send').length, 1);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

for (const engine of ['cursor', 'grok'] as const) {
  test(`real browser: ${engine} Stop reports native outcomes and keeps uncertain cancellation isolated`, { timeout: 90_000 }, async t => {
    const f = await fixture(t, engine); const { page } = f;
    await page.goto(f.origin);
    await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
    await loaded(page, '#connection', 'end-to-end encrypted');
    await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
    const event = (kind: string, payload: Frame, sessionId = SESSION) => f.send({ type: engine === 'cursor' ? 'cursor_event' : 'gb_event', sessionId, ...(engine === 'cursor' ? { sourceDeviceId: f.bridgeId } : {}), kind, payload });
    const working = (intent: string) => event(engine === 'cursor' ? 'activity' : 'activity_status', engine === 'cursor' ? { state: 'working', intentId: intent } : { active: true, requestId: intent });
    const finish = (intent: string, outcome: 'cancelled' | 'completed' | 'failed') => event(engine === 'cursor' ? 'delivery' : 'activity_status', engine === 'cursor'
      ? { state: 'completed', intentId: intent, stopReason: outcome === 'completed' ? 'end_turn' : outcome === 'failed' ? 'error' : 'cancelled' }
      : { active: false, requestId: intent, outcome });
    const cancelType = engine === 'cursor' ? 'cursor_cancel' : 'gb_session_cancel';
    working('synthetic-native-turn-a'); await loaded(page, '#send-status', 'Working');
    await page.locator('#stop').click();
    await eventually(() => f.commands.some(frame => frame.type === cancelType), 'first native cancel');
    const first = f.commands.find(frame => frame.type === cancelType)!;
    event(engine === 'cursor' ? 'cancel_result' : 'send_receipt', { requestId: first.requestId, ok: true, requested: true });
    await loaded(page, '#send-status', 'waiting for the agent to confirm');
    assert.equal(await page.locator('#stop').isDisabled(), true);
    finish('synthetic-native-turn-a', 'cancelled'); await loaded(page, '#send-status', 'Stopped');
    event(engine === 'cursor' ? 'activity' : 'activity_status', engine === 'cursor' ? { state: 'idle' } : { active: false, outcome: 'completed' });
    // A new native target can be stopped even when the previous target's
    // terminal events or transport acknowledgments arrive again afterwards.
    working('synthetic-native-turn-b'); await loaded(page, '#send-status', 'Working');
    finish('synthetic-native-turn-a', 'completed');
    await page.locator('#stop').click();
    await eventually(() => f.commands.filter(frame => frame.type === cancelType).length === 2, 'new native turn is independently stoppable');
    finish('synthetic-native-turn-b', 'failed'); await loaded(page, '#send-status', 'ended with an error');
    working('synthetic-native-turn-c'); await loaded(page, '#send-status', 'Working');
    await page.locator('#stop').click();
    await eventually(() => f.commands.filter(frame => frame.type === cancelType).length === 3, 'third turn cancel dispatched');
    await f.disconnectBridge(); await loaded(page, '#send-status', 'result not confirmed');
    const published = f.snapshotCount();
    await f.connectBridge();
    assert.ok(f.snapshotCount() > published, 'the new synthetic bridge has published its own snapshot');
    await loaded(page, '#connection', 'end-to-end encrypted');
    assert.equal(f.commands.filter(frame => frame.type === cancelType).length, 3, 'Reconnect must not resend an uncertain cancellation');
    assert.equal(await page.locator('#stop').isDisabled(), true);
    assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
  });
}

test('real browser: capability explanations distinguish local-only continuation from an unknown route', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor'); const { page } = f;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.locator('#session-capabilities summary').click();
  await loaded(page, '#session-capabilities', 'Conversation history was returned');
  assert.equal(await page.locator('#send').isDisabled(), false, 'Unknown capability must preserve the existing send route');
  f.sessionCapabilities({ runtimeKind: 'desktop', protocol: 'desktop_bridge', desktopCanSend: false, desktopCanCancel: false });
  await loaded(page, '#session-capabilities', 'Open this conversation in Cursor');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#stop').isDisabled(), true);
  f.sessionCapabilities({ desktopCanSend: true });
  await loaded(page, '#session-capabilities', 'same conversation in Cursor');
  assert.equal(await page.locator('#send').isDisabled(), false);
  f.send({ type: 'cursor_event', sessionId: SESSION, sourceDeviceId: f.bridgeId, kind: 'request_error', payload: { error: 'cursor_desktop_thread_not_sendable' } });
  await loaded(page, '#notice', 'Open it in Cursor on your computer and try again');
  await page.locator('#draft').fill('Synthetic draft during disconnect');
  await f.disconnectBridge();
  await eventually(async () => await page.locator('#send').isDisabled(), 'transport loss blocks mutation independently of capability');
  await loaded(page, '#conversation-connection', 'offline');
  assert.equal(await page.locator('#conversation-connection').isVisible(), true, 'Mobile conversation keeps transport state visible');
  await loaded(page, '#messages', HISTORY);
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft during disconnect');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: a refused Claude terminal leaves its reason and the draft on screen', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cc'); const { page } = f;
  f.refuseTerminal('Synthetic reason and next step.');
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await page.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.locator('#draft').fill('Synthetic refused draft'); await page.locator('#send').click();
  await loaded(page, '#notice', 'Synthetic reason and next step. Your draft is kept.');
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic refused draft');
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: a conversation Nexting did not start says what to do and keeps the typed text', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'grok'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.locator('#draft').fill('Synthetic refused message'); await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'gb_prompt'), 'prompt reached the computer');
  const { requestId } = f.commands.find(frame => frame.type === 'gb_prompt')!;
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'send_receipt', payload: { requestId, ok: false, error: 'external_session_unavailable' } });
  await loaded(page, '#notice', 'or start a new conversation');
  await loaded(page, '#messages', 'Synthetic refused message');
  f.send({ type: 'gb_event', sessionId: SESSION, kind: 'history_snapshot', payload: { requestId: 'synthetic-refused-read', ok: false, outcome: 'unavailable', error: 'external_session_unavailable', failure: { code: 'external_session_unavailable' } } });
  await page.locator('#draft').fill('Synthetic kept draft');
  f.sessionCapabilities({ controlDisabledReason: 'external_session_unavailable' });
  await eventually(async () => (await page.locator('#capability-summary').innerText()).includes('or start a new conversation'), 'the next step is visible without opening the panel');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#draft').inputValue(), 'Synthetic kept draft');
  assert.doesNotMatch(await page.locator('body').innerText(), /external_session/);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('real browser: Codex continuation evidence belongs to this connection and a submitted request', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'codex'); const { page } = f;
  await page.goto(f.origin);
  await page.locator('#pairing-file').setInputFiles({ name: 'synthetic-web-bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(f.pairing)) });
  await loaded(page, '#connection', 'end-to-end encrypted');
  await page.locator('#sessions .session').click(); await loaded(page, '#messages', HISTORY);
  await page.locator('#session-capabilities summary').click();
  const continuation = page.locator('[data-capability="continue"]');
  assert.equal(await continuation.getAttribute('data-state'), 'unknown');
  await page.locator('#draft').fill('Synthetic continuation proof'); await page.locator('#send').click();
  await eventually(() => f.commands.some(frame => frame.type === 'cc_send'), 'native send');
  const request = f.commands.find(frame => frame.type === 'cc_send')!;
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'send_receipt', payload: { requestId: 'unsubmitted-request', ok: true } });
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: 'receipt-barrier', text: 'Synthetic unmatched receipt barrier' } });
  await loaded(page, '#messages', 'Synthetic unmatched receipt barrier');
  assert.equal(await continuation.getAttribute('data-state'), 'unknown');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'send_receipt', payload: { requestId: request.requestId, ok: true, queued: true } });
  await eventually(async () => await continuation.getAttribute('data-state') === 'supported', 'matching native acceptance proves continuation route');
  await loaded(page, '#session-capabilities', 'Each new send');
  await f.disconnectBridge();
  await eventually(async () => await continuation.getAttribute('data-state') === 'unknown', 'disconnection retires live capability evidence');
  await f.connectBridge(); await loaded(page, '#connection', 'end-to-end encrypted');
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'send_receipt', payload: { requestId: request.requestId, ok: true } });
  f.send({ type: 'cc_event', sessionId: SESSION, kind: 'assistant', payload: { uuid: 'old-receipt-barrier', text: 'Synthetic old connection receipt barrier' } });
  await loaded(page, '#messages', 'Synthetic old connection receipt barrier');
  assert.equal(await continuation.getAttribute('data-state'), 'unknown', 'A retained send receipt cannot establish a new connection capability');
  await loaded(page, '#messages', HISTORY);
  assert.deepEqual(f.failures, []); assert.deepEqual(f.pageErrors, []);
});

test('phone invite opens encrypted history at a mobile viewport and reopens from the clean origin', { timeout: 90_000 }, async t => {
  const f = await fixture(t, 'cursor');
  await f.page.setViewportSize({ width: 390, height: 844 });
  const link = await f.invitation();
  await f.page.goto(link);
  await loaded(f.page, '#sessions', TITLE);
  assert.equal(f.page.url(), f.origin + '/');
  await f.page.locator('#sessions .session').click();
  await loaded(f.page, '#messages', HISTORY);
  await f.page.goto(f.origin);
  await loaded(f.page, '#sessions', TITLE);
  assert.deepEqual(f.pageErrors, []);
});
