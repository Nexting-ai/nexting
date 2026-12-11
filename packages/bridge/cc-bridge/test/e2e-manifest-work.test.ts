import { expect, test, vi } from 'vitest';
import { EnvelopeCodec, e2eAADv2, e2eFrameManifestV2, e2eFrameProofAADv2, protectedFieldLocations } from '../src/e2e/codec.js';
import { generateDeviceKeyPair, openEnvelope } from '../src/e2e/crypto.js';
import { SessionKeyStore, memorySessionKeyPersistence } from '../src/e2e/key-store.js';
import { BrowserCodec, type Frame } from '../../../../apps/web/src/crypto.js';

function fixture(count: number) {
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} },
    { accountScope: 'manifest-work-fixture', engine: 'cc', persistence: memorySessionKeyPersistence() });
  const codec = new EnvelopeCodec(keys, () => true, 'fixture-bridge', 'fixture-epoch');
  const frame = { type: 'cc_snapshot', e2ePeerRevision: 1, sessions: Array.from({ length: count }, (_, index) => {
    const sessionId = `manifest-session-${index}`; keys.cekFor(sessionId);
    return { sessionId, status: 'idle', projectPath: '/synthetic', cwd: '/synthetic', projectId: 'project', projectRoot: '/synthetic',
      title: `Synthetic ${index}`, summary: 'Synthetic summary', recentMessages: [{ role: 'user', text: 'Synthetic input' }, { role: 'assistant', text: 'Synthetic output' }] };
  }) };
  return { keys, codec, frame };
}
function get(root: unknown, path: readonly (string | number)[]): unknown {
  return path.reduce<unknown>((value, part) => (value as Record<string | number, unknown>)[part], root);
}

// Count real canonical array validation, not a wall-clock threshold or a test
// seam in the codec. Each full manifest inspects the snapshot array once.
test.each([1, 8, 32])('a %i-session snapshot does a bounded number of full manifest traversals', count => {
  const { codec, frame } = fixture(count);
  const ownKeys = Reflect.ownKeys;
  let wholeSnapshotVisits = 0;
  const spy = vi.spyOn(Reflect, 'ownKeys').mockImplementation(value => {
    if (Array.isArray(value) && value.length === count && value[0]?.sessionId === 'manifest-session-0') wholeSnapshotVisits++;
    return ownKeys(value);
  });
  try { codec.encryptOutbound(frame); } finally { spy.mockRestore(); }
  expect(wholeSnapshotVisits).toBeGreaterThan(0);
  expect(wholeSnapshotVisits).toBeLessThanOrEqual(4);
});

test('every cached-manifest envelope and proof remains readable with the unchanged public AAD functions', async () => {
  const { keys, codec, frame } = fixture(8);
  const wire = codec.encryptOutbound(frame) as Frame;
  for (const field of protectedFieldLocations(frame, 'from-bridge')) {
    const value = openEnvelope(get(wire, field.path) as string, keys.cekFor(field.sessionId), e2eAADv2(wire, field.path, field.sessionId));
    expect(value).toBe(get(frame, field.path));
  }
  for (const row of frame.sessions) expect(openEnvelope((wire.e2eFrameProof as Record<string, string>)[row.sessionId],
    keys.cekFor(row.sessionId), e2eFrameProofAADv2(wire, row.sessionId))).toBe('nexting-e2e-frame-proof:v2');
  const browser = new BrowserCodec(async sessionId => keys.cekFor(sessionId), 'fixture-browser', async () => 1);
  expect((await browser.decrypt(wire, 'fixture-bridge', 'fixture-epoch')).sessions).toMatchObject(frame.sessions);
});

test('snapshot key insertion order, missing/empty/null values and concrete array positions retain their bindings', async () => {
  const { keys, codec, frame } = fixture(3);
  const input: Frame = { ...frame, sessions: [
    { sessionId: frame.sessions[0].sessionId, title: '', summary: null, projectPath: '', recentMessages: [] },
    { recentMessages: [{ text: '', role: 'user' }], title: null, sessionId: frame.sessions[1].sessionId, summary: '', projectPath: '/synthetic' },
    { sessionId: frame.sessions[2].sessionId, recentMessages: [], projectPath: '/synthetic' },
  ] };
  const wire = codec.encryptOutbound(input) as Frame;
  const reverseKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reverseKeys)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)])) : value;
  const reordered = reverseKeys(wire) as Frame;
  expect(e2eFrameManifestV2(reordered)).toBe(e2eFrameManifestV2(wire));
  const open = (value: Frame) => new BrowserCodec(async id => keys.cekFor(id), 'fixture-browser', async () => 1).decrypt(value, 'fixture-bridge', 'fixture-epoch');
  expect((await open(reordered)).sessions).toMatchObject(input.sessions as object[]);
  for (const alter of [
    (rows: Frame[]) => { delete rows[0].summary; },
    (rows: Frame[]) => { rows[2].title = null; },
    (rows: Frame[]) => { rows.reverse(); },
    (rows: Frame[]) => { rows[0].projectRevision = 'forged'; },
    (rows: Frame[]) => { rows[1].title = ''; },
  ]) {
    const tampered = structuredClone(wire); alter(tampered.sessions as Frame[]);
    await expect(open(tampered)).rejects.toThrow();
  }
});

test('protected nested JSON uses the unchanged public AAD oracle', () => {
  const { keys, codec } = fixture(1), sessionId = 'manifest-session-0';
  const result = { z: [{ b: null, a: ['', {}, []] }], a: { '2': 'two', '1': 'one', unicode: '中文 🧭' } };
  const frame = { type: 'cc_completion', sessionId, e2ePeerRevision: 1, result };
  const wire = codec.encryptOutbound(frame) as Frame;
  const fields = protectedFieldLocations(frame, 'from-bridge');
  expect(fields.length).toBeGreaterThan(0);
  for (const field of fields) {
    const opened = openEnvelope(get(wire, field.path) as string, keys.cekFor(sessionId), e2eAADv2(wire, field.path, sessionId));
    expect(field.encoding === 'json' ? JSON.parse(opened) : opened).toEqual(get(frame, field.path));
  }
});

test('JSON encoding cannot change bound sibling metadata after the per-frame manifest is captured', () => {
  const { codec } = fixture(1);
  const payload: Record<string, unknown> = { tool_use_id: 'original-tool', content: {} };
  Object.defineProperty(payload.content, 'toJSON', { value() {
    payload.tool_use_id = 'changed-tool'; return { text: 'Synthetic result' };
  } });
  expect(() => codec.encryptOutbound({ type: 'cc_event', sessionId: 'manifest-session-0', e2ePeerRevision: 1,
    kind: 'tool_result', payload })).toThrow('E2E frame changed during encryption');
});

test('a reused mutable input gets a fresh manifest and cannot reuse an earlier proof', async () => {
  const { keys, codec, frame } = fixture(1);
  const first = codec.encryptOutbound(frame) as Frame;
  frame.sessions[0].status = 'running'; frame.sessions[0].title = 'Changed synthetic title';
  const second = codec.encryptOutbound(frame) as Frame;
  expect(e2eFrameManifestV2(first)).not.toBe(e2eFrameManifestV2(second));
  const open = (value: Frame) => new BrowserCodec(async id => keys.cekFor(id), 'fixture-browser', async () => 1)
    .decrypt(value, 'fixture-bridge', 'fixture-epoch');
  expect((await open(second)).sessions).toMatchObject(frame.sessions);
  await expect(open({ ...second, e2eFrameProof: first.e2eFrameProof })).rejects.toThrow();
});

test('AAD bytes stay canonical JSON when the escaped manifest is reused or replaced', () => {
  const { codec } = fixture(2);
  // Unprotected metadata is bound verbatim in the manifest, so its escaping
  // reaches the AAD bytes.
  const status = 'Quote " slash \\ line\n tab\t   中文 🧭';
  const quoted = codec.encryptOutbound({ type: 'cc_snapshot', e2ePeerRevision: 1, sessions: [
    { sessionId: 'manifest-session-0', status, title: 'Synthetic', projectPath: '/synthetic', recentMessages: [] },
  ] }) as Frame;
  const plain = codec.encryptOutbound(fixture(2).frame) as Frame;
  // Alternate frames so the one-entry escaped-manifest cache is replaced.
  for (const wire of [quoted, plain, quoted]) {
    const sessionId = (wire.sessions as Frame[])[0]!.sessionId as string, manifest = e2eFrameManifestV2(wire);
    if (wire === quoted) expect(manifest).toContain(JSON.stringify(status));
    for (const aad of [e2eAADv2(wire, ['sessions', 0, 'title'], sessionId), e2eFrameProofAADv2(wire, sessionId)]) {
      expect(JSON.stringify(JSON.parse(aad))).toBe(aad);
      expect(JSON.parse(aad).at(-1)).toBe(manifest);
    }
    expect(e2eAADv2(wire, ['sessions', 0, 'title'], sessionId, manifest)).toBe(e2eAADv2(wire, ['sessions', 0, 'title'], sessionId));
    expect(e2eFrameProofAADv2(wire, sessionId, manifest)).toBe(e2eFrameProofAADv2(wire, sessionId));
  }
});
