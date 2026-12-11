import assert from 'node:assert/strict';
import test from 'node:test';
import { bindSessionRowIdentity, sessionRowIdentity } from '../src/session-identity.js';

test('session row identity distinguishes conversations sharing one project', () => {
  const first = sessionRowIdentity('cc', { sessionId: 'first' }, 'computer');
  const second = sessionRowIdentity('cc', { sessionId: 'second' }, 'computer');
  assert.notDeepEqual(first, second);
  assert.deepEqual(first, { engine: 'cc', sourceDeviceId: 'computer', sessionId: 'first' });
});
test('session IDs stay scoped to their source computer and engine', () => {
  const identities = (['cc', 'codex', 'cursor', 'grok'] as const).flatMap(engine => ['computer-a', 'computer-b'].map(sourceDeviceId =>
    sessionRowIdentity(engine, { sessionId: 'same', sourceDeviceId }, 'connection-computer')));
  assert.equal(new Set(identities.map(value => JSON.stringify(value))).size, 8);
  assert.equal(identities[0]?.sourceDeviceId, 'computer-a');
});
test('missing or malformed identity is withheld rather than guessed or rewritten', () => {
  for (const value of [undefined, null, '', 1, '\n', '\u0000', 'x'.repeat(513)]) {
    assert.equal(sessionRowIdentity('cc', { sessionId: value }, 'computer'), undefined);
    assert.equal(sessionRowIdentity('cc', { sessionId: 'session', sourceDeviceId: value }), undefined);
    if (value !== undefined) assert.equal(sessionRowIdentity('cc', { sessionId: 'session', sourceDeviceId: value }, 'computer'), undefined);
  }
  assert.equal(sessionRowIdentity('cc', { sessionId: 'session' }), undefined);
});
test('identity attributes use literal DOM values and clear any stale identity', () => {
  const attributes = new Map<string, string>();
  const element = { setAttribute: (key: string, value: string) => { attributes.set(key, value); }, removeAttribute: (key: string) => { attributes.delete(key); } };
  const sessionId = 'native"\'][data-session-id="other"]<&';
  const sourceDeviceId = 'computer" data-other="injected';
  bindSessionRowIdentity(element, sessionRowIdentity('cc', { sessionId, sourceDeviceId }));
  assert.equal(attributes.get('data-session-id'), sessionId); assert.equal(attributes.get('data-source-device-id'), sourceDeviceId);
  assert.deepEqual([...attributes.keys()], ['data-engine', 'data-source-device-id', 'data-session-id']);
  bindSessionRowIdentity(element, undefined); assert.equal(attributes.size, 0);
});
