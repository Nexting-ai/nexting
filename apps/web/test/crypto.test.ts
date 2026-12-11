import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserCodec, createIdentity, loadIdentity, newStoredIdentity, unwrap, wrap, seal, open, sealBytes, openBytes, type Frame } from '../src/crypto.js';
import { generateDeviceKeyPair, wrapCEK, unwrapCEK, sealEnvelope, openEnvelope, sealBytes as nativeSealBytes, openBytes as nativeOpenBytes } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { EnvelopeCodec } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';

function pair() {
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { persistence: memorySessionKeyPersistence(), accountScope: 'isolated-test', engine: 'cc' });
  let sequence = 0;
  const browser = new BrowserCodec(async (session, revision) => {
    const value = keys.cekForRevision(session, revision);
    if (!value) throw new Error('Missing key');
    return value;
  }, 'web-device', async () => ++sequence);
  const native = new EnvelopeCodec(keys, () => true, 'test-bridge', 'test-epoch');
  return { keys, browser, native };
}
test('WebCrypto byte layout interoperates with native AES-GCM in both directions', async () => {
  const key = Buffer.alloc(32, 19); const aad = 'scope|会话|媒体'; const content = 'Hello 🧭\n你好';
  assert.equal(await open(sealEnvelope(content, key, aad), key, aad), content);
  assert.equal(openEnvelope(await seal(content, key, aad), key, aad), content);
  const bytes = Buffer.from([0, 255, 2, 4, 0, 12]);
  assert.deepEqual(Buffer.from(await openBytes(nativeSealBytes(bytes, key, aad), key, aad)), bytes);
  assert.deepEqual(nativeOpenBytes(Buffer.from(await sealBytes(bytes, key, aad)), key, aad), bytes);
  await assert.rejects(open(await seal(content, key, aad), key, 'other-session'));
});
test('X25519/HKDF session-key wrapping interoperates without exporting browser private key', async () => {
  const browser = await createIdentity(); const native = generateDeviceKeyPair(); const cek = Buffer.alloc(32, 123);
  assert.equal(browser.privateKey.extractable, false);
  assert.deepEqual(Buffer.from(await unwrap(wrapCEK(cek, browser.publicKey, 'thread-你好'), browser, 'thread-你好')), cek);
  assert.deepEqual(unwrapCEK(await wrap(cek, native.publicKeyB64, 'thread-你好'), native.privateKeyB64, 'thread-你好'), cek);
  await assert.rejects(unwrap(wrapCEK(cek, browser.publicKey, 'thread'), browser, 'other'));
});
test('browser sends authenticate using the bridge canonical schema and durable replay gate', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('session');
  const frame = { type: 'cc_send', sessionId: 'session', requestId: 'request', content: 'private 🧭' };
  const encrypted = await browser.encrypt(frame, 'test-epoch', 1, 1);
  assert.equal(JSON.stringify(encrypted).includes('private'), false);
  native.assertInboundBridgeEpoch(encrypted);
  const decrypted = native.decryptInbound(encrypted) as Frame;
  assert.equal(decrypted.content, frame.content);
  assert.throws(() => native.decryptInbound(encrypted), /replay/i);
  assert.throws(() => native.assertInboundBridgeEpoch({ ...encrypted, e2eBridgeEpoch: 'old-connection' }), /epoch/i);
});
test('native snapshots with different session keys decrypt in the browser', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('one'); keys.cekFor('two');
  const snapshot = { type: 'cc_snapshot', e2ePeerRevision: 1, sessions: [
    { sessionId: 'one', title: 'First private title', projectPath: '/work/project', recentMessages: [] },
    { sessionId: 'two', title: '第二个', projectPath: '/work/second', recentMessages: [] },
  ] };
  const wire = native.encryptOutbound(snapshot) as Frame;
  const decoded = await browser.decrypt(wire, 'test-bridge', 'test-epoch');
  assert.deepEqual((decoded.sessions as Frame[]).map(row => row.title), ['First private title', '第二个']);
  await assert.rejects(browser.decrypt(wire, 'test-bridge', 'test-epoch'), /replay/i);
});
test('a 400-session catalog snapshot is canonicalized a bounded number of times while it is authenticated', async () => {
  // A real 403-session Claude catalog (~780 KB) was re-canonicalized for every
  // session proof and protected field: ~17 s per snapshot, which starved the
  // page socket until the 15 s sequence exchange expired. Count real full
  // manifest traversals (not wall-clock time) of a frame sealed natively.
  const { keys, browser, native } = pair();
  const sessions = Array.from({ length: 400 }, (_, index) => {
    const sessionId = `catalog-${index}`; keys.cekFor(sessionId);
    return { sessionId, title: `Private ${index}`, projectPath: '/work/project', cwd: '/work/project', summary: 'Private summary',
      status: 'idle', recentMessages: [{ role: 'user', text: 'Private input' }, { role: 'assistant', text: 'Private output' }] };
  });
  const wire = native.encryptOutbound({ type: 'cc_snapshot', e2ePeerRevision: 1, sessions }) as Frame;
  const tampered = structuredClone(wire); (tampered.sessions as Frame[])[399]!.status = 'running';
  await assert.rejects(browser.decrypt(tampered, 'test-bridge', 'test-epoch'));
  const ownKeys = Reflect.ownKeys; let wholeSnapshotVisits = 0;
  Reflect.ownKeys = (value: object) => {
    if (Array.isArray(value) && value.length === 400 && value[0]?.sessionId === 'catalog-0') wholeSnapshotVisits++;
    return ownKeys(value);
  };
  let decoded: Frame;
  try { decoded = await browser.decrypt(wire, 'test-bridge', 'test-epoch'); } finally { Reflect.ownKeys = ownKeys; }
  assert.deepEqual((decoded.sessions as Frame[]).map(row => row.title), sessions.map(row => row.title));
  assert.ok(wholeSnapshotVisits > 0 && wholeSnapshotVisits <= 2, `full manifest traversals: ${wholeSnapshotVisits}`);
});
test('tampered routing and plaintext fail before consuming a valid frame sequence', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('session');
  const wire = native.encryptOutbound({ type: 'cc_event', sessionId: 'session', e2ePeerRevision: 1, kind: 'stream_text_delta', payload: { text: 'secret' } }) as Frame;
  await assert.rejects(browser.decrypt({ ...wire, e2eFrameId: 'tampered' }, 'test-bridge'));
  await assert.rejects(browser.decrypt({ ...wire, payload: { text: 'plaintext' } }, 'test-bridge'));
  await assert.rejects(browser.decrypt(wire, 'other-bridge'));
  assert.equal(((await browser.decrypt(wire, 'test-bridge')).payload as Frame).text, 'secret');
});
test('Grok whole-frame channel protects creation, approvals and direction against reflection', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('__grok_control__');
  const request = await browser.encrypt({ type: 'selfhost_grok_request', sessionId: '__grok_control__', requestId: 'request',
    payload: { type: 'gb_session_new', cwd: '/private/project', permissionMode: 'default' } }, 'test-epoch', 1, 1);
  assert.equal(JSON.stringify(request).includes('/private/project'), false);
  assert.equal(((native.decryptInbound(request) as Frame).payload as Frame).cwd, '/private/project');
  const event = native.encryptOutbound({ type: 'selfhost_grok_event', sessionId: '__grok_control__', requestId: 'event', e2ePeerRevision: 1,
    payload: { type: 'gb_control_request', sessionId: 'session', promptId: 'approval', payload: { command: 'private command' } } }) as Frame;
  assert.equal(JSON.stringify(event).includes('private command'), false);
  assert.equal(((await browser.decrypt(event, 'test-bridge')).payload as Frame).promptId, 'approval');
  assert.throws(() => native.decryptInbound({ ...event, type: 'selfhost_grok_request' }));
});
test('protected terminal bytes and prompt choices interoperate', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('session');
  const answer = await browser.encrypt({ type: 'cc_term_prompt_answer', termId: 'term', sessionId: 'session', promptId: 'prompt', optionIndex: 1 }, 'test-epoch', 1, 1);
  assert.equal((native.decryptInbound(answer) as Frame).optionIndex, 1);
  const wire = native.encryptOutbound({ type: 'cc_term_output', sessionId: 'session', termId: 'term', data: 'SGVsbG8=', e2ePeerRevision: 1 }) as Frame;
  assert.equal((await browser.decrypt(wire, 'test-bridge')).data, 'SGVsbG8=');
});

test('an older asynchronous decrypt cannot lower replay state after a newer frame commits', async () => {
  const { keys, native } = pair(); keys.cekFor('session');
  const older = native.encryptOutbound({ type: 'cc_event', sessionId: 'session', e2ePeerRevision: 1,
    kind: 'stream_text_delta', payload: { text: 'older' } }) as Frame;
  const newer = native.encryptOutbound({ type: 'cc_event', sessionId: 'session', e2ePeerRevision: 1,
    kind: 'stream_text_delta', payload: { text: 'newer' } }) as Frame;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let keyReads = 0;
  const browser = new BrowserCodec(async (session, revision) => {
    if (++keyReads === 1) await blocked;
    const key = keys.cekForRevision(session, revision); assert.ok(key); return key;
  }, 'web-device', async () => 1);
  const oldRead = browser.decrypt(older, 'test-bridge', 'test-epoch');
  const rejectOld = assert.rejects(oldRead, /replay/i);
  assert.equal(((await browser.decrypt(newer, 'test-bridge', 'test-epoch')).payload as Frame).text, 'newer');
  release();
  await rejectOld;
  await assert.rejects(browser.decrypt(newer, 'test-bridge', 'test-epoch'), /replay/i);
});

test('all Web create frames authenticate through the native engine schemas with separate provisional and machine identities', async () => {
  for (const engine of ['cc', 'codex', 'cursor'] as const) {
    const { keys, browser, native } = pair();
    const provisional = `${engine}-provisional`; const machine = 'account-device-not-bridge-id';
    const cek = keys.cekFor(provisional);
    const bootstrap = { e2eBootstrapVersion: 1, keyEpoch: 1, wrappedCek: wrapCEK(cek, keys.publicKeyB64(), provisional) };
    const frame: Frame = engine === 'cc'
      ? { type: 'cc_term_start', sessionId: provisional, termId: `web-${provisional}`, cwd: '/private/new-project',
          cols: 100, rows: 30, announceAsNew: true, permissionMode: 'default', preferredMachineId: machine, ...bootstrap }
      : { type: engine === 'cursor' ? 'cursor_create_turn' : 'cc_create_turn', provisionalSessionId: provisional,
          intentId: provisional, cwd: '/private/new-project', content: 'private first message', preferredMachineId: machine,
          ...bootstrap, ...(engine === 'cursor' ? { cursorProtocolVersion: 2, capabilityRevision: 'native-capability' } : {}) };
    const encrypted = await browser.encrypt(frame, 'test-epoch', 1, 1);
    assert.equal(JSON.stringify(encrypted).includes('/private/new-project'), false);
    assert.equal(JSON.stringify(encrypted).includes('private first message'), false);
    const opened = native.decryptInbound(encrypted) as Frame;
    for (const [key, value] of Object.entries(frame)) assert.deepEqual(opened[key], value, `${engine}: ${key}`);
  }
  const { keys, browser, native } = pair(); keys.cekFor('__grok_control__');
  const inner = { type: 'gb_session_new', requestId: 'grok-provisional', cwd: '/private/new-project', permissionMode: 'default' };
  const encrypted = await browser.encrypt({ type: 'selfhost_grok_request', sessionId: '__grok_control__', requestId: 'operation', payload: inner }, 'test-epoch', 1, 1);
  assert.deepEqual((native.decryptInbound(encrypted) as Frame).payload, inner);
  assert.equal(JSON.stringify(encrypted).includes('/private/new-project'), false);
});

test('a Cursor review request without its protected input is refused by the computer', async () => {
  const { keys, browser, native } = pair(); keys.cekFor('session');
  const request = { type: 'cursor_scm_request', sessionId: 'session', sourceDeviceId: 'machine', requestId: 'review', operation: 'diff' };
  await assert.rejects(async () => native.decryptInbound(await browser.encrypt(request, 'test-epoch', 1, 1)), /protected field required/);
});
test('Web history, send, cancel and approval frames match the native schema', async () => {
  const frames: Frame[] = [
    { type: 'cursor_load_history', sessionId: 'session', requestId: 'read', sourceDeviceId: 'machine' },
    { type: 'cursor_send', sessionId: 'session', requestId: 'send', intentId: 'send', sourceDeviceId: 'machine', capabilityRevision: 'caps', cursorProtocolVersion: 2, content: 'private message' },
    { type: 'cursor_cancel', sessionId: 'session', requestId: 'stop', sourceDeviceId: 'machine', intent: 'cursor_cancel' },
    // The phone's read-only review after an edit (apps/web/native/session.js).
    { type: 'cursor_scm_request', sessionId: 'session', sourceDeviceId: 'machine', requestId: 'review', operation: 'diff', input: {} },
    { type: 'cursor_control_response', sessionId: 'session', sourceDeviceId: 'machine', requestId: 'approval', responseId: 'answer', capabilityRevision: 'caps', result: { optionId: 'native-option' } },
    { type: 'cc_send', sessionId: 'session', requestId: 'send', content: 'private message', cwd: '/private/project' },
    { type: 'cc_interrupt', sessionId: 'session', requestId: 'stop' },
    { type: 'cc_answer', sessionId: 'session', controlRequestId: 'control', responseId: 'answer', updatedInput: { decision: 'accept' } },
    { type: 'cc_answer', sessionId: 'session', controlRequestId: 'question', responseId: 'answer', updatedInput: { answers: { nativeQuestion: { answers: ['Native label'] } } } },
    { type: 'cc_deny', sessionId: 'session', controlRequestId: 'control', responseId: 'answer', message: 'Denied by user' },
    { type: 'cc_term_input', sessionId: 'session', termId: 'term', requestId: 'interrupt', data: '\u0003' },
  ];
  for (const frame of frames) {
    const { keys, browser, native } = pair(); keys.cekFor('session');
    const opened = native.decryptInbound(await browser.encrypt(frame, 'test-epoch', 1, 1)) as Frame;
    for (const [key, value] of Object.entries(frame)) assert.deepEqual(opened[key], value, `${frame.type}: ${key}`);
  }
});

test('a persisted device key restores the same identity and rejects a different scope', async () => {
  const stored = structuredClone(await newStoredIdentity('first phone'));
  assert.equal(stored.wrappingKey.extractable, false);
  const identity = await loadIdentity(stored, 'first phone');
  assert.equal(identity.privateKey.extractable, false);
  const cek = Buffer.alloc(32, 17);
  assert.deepEqual(Buffer.from(await unwrap(wrapCEK(cek, stored.publicKey, 'thread'), identity, 'thread')), cek);
  await assert.rejects(loadIdentity(stored, 'other phone'));
  await assert.rejects(loadIdentity(null, 'first phone'), /fresh phone invitation/);
  assert.equal(await loadIdentity(identity, 'first phone'), identity);
});
