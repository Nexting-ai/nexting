import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { PAIRING_ID_INFO, PHONE_APPROVAL_INFO, refusedHost, validatePairing } from '../src/client.js';
import { pairingMac } from '../src/crypto.js';
import { generateComputerIdentity } from '../../../packages/relay/src/identity.js';
// @ts-expect-error plain ESM launcher module without type declarations
import { PAIRING_SCHEME, pairingIdFor, pairingKey, pairingMac as computerMac, pairingUrl, parsePairingUrl } from '../../../deploy/hosted.mjs';

const spki = () => generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

test('the hosted pairing code is an app-only link: its secret never appears in an https URL', () => {
  const id = generateComputerIdentity();
  const secret = 's'.repeat(43);
  const url: string = pairingUrl({ origin: 'https://relay.example.com', computerId: id.computerId, identityPublicKey: id.publicKey, bridgeKeys: { cc: spki() }, invite: 'a'.repeat(43), secret });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, `${PAIRING_SCHEME}:`);
  assert.notEqual(parsed.protocol, 'https:');
  assert.equal(parsed.hash, '', 'nothing in a fragment');
  assert.equal(url.includes('https%3A') || /https?:\/\/[^?]*#/.test(url), false);
  assert.equal(parsePairingUrl(url).secret, secret);
  assert.equal(parsePairingUrl('https://relay.example.com/#pair=v2.' + url.split('v2=')[1]), null, 'the old https form is not accepted');
});

test('the Web client served by the relay contains no hosted pairing-code parser', async () => {
  const result = await build({ entryPoints: [fileURLToPath(new URL('../src/app.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'browser', write: false,
    plugins: [{ name: 'node', setup(b) { b.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false })); } }] });
  const script = result.outputFiles[0]!.text;
  for (const marker of ["'v2.'", '"v2."', 'pair=v2', PAIRING_SCHEME, 'parseHostedPairingCode', 'pinnedGrant']) {
    assert.equal(script.includes(marker), false, `bundle contains ${marker}`);
  }
});

test('only the configured hosted host is exempt from the production-name refusal', () => {
  assert.equal(refusedHost('test-hosted-relay.nexting.ai', ''), true);
  assert.equal(refusedHost('test-hosted-relay.nexting.ai', 'test-hosted-relay.nexting.ai'), false);
  assert.equal(refusedHost('nexting.ai', 'test-hosted-relay.nexting.ai'), true);
  assert.equal(refusedHost('x.pinclaw.ai.', 'test-hosted-relay.nexting.ai'), true);
  assert.equal(refusedHost('relay.example.com', ''), false);
});

test('Nexting product hosts are refused even when configured as the hosted host', () => {
  for (const host of ['nexting.ai', 'api.nexting.ai', 'bridge.nexting.ai', 'media.nexting.ai', 'pinclaw.ai', 'api.pinclaw.ai', 'bridge.pinclaw.ai', 'media.pinclaw.ai']) {
    assert.equal(refusedHost(host, host), true, host);
    assert.equal(refusedHost(`${host}.`, host), true, host);
  }
});

test('a hosted pairing keeps its pins and secret; without the secret it is refused clearly', () => {
  const cc = spki(), codex = spki();
  const grant = { version: 1, serverUrl: 'https://relay.example.com', accountScope: 'scope', computerId: 'AAAAAAAAAAAAAAAA',
    token: 't'.repeat(43), deviceId: 'phone', bridges: { cc: 'bridge-cc' } };
  const pairing = validatePairing({ ...grant, bridgeKeys: { cc, codex }, pairingSecret: 's'.repeat(43) });
  assert.deepEqual(pairing.bridgeKeys, { cc });
  assert.equal(pairing.pairingSecret, 's'.repeat(43));
  assert.throws(() => validatePairing({ ...grant, pairingSecret: 's'.repeat(43), bridgeKeys: { codex } }), /does not include the computer key/);
  assert.throws(() => validatePairing({ ...grant, bridgeKeys: { cc } }), /older app version/);
  assert.equal(validatePairing({ ...grant, computerId: undefined }).bridgeKeys, undefined, 'self-hosted pairings carry no pins');
  const olderGrant = validatePairing({ ...grant, bridges: { cc: 'bridge-cc', scheduler: 'bridge-scheduler' },
    bridgeKeys: { cc }, pairingSecret: 's'.repeat(43) });
  assert.deepEqual(olderGrant.web.bridges, { cc: 'bridge-cc' });
  assert.throws(() => validatePairing({ ...grant, bridges: { scheduler: 'bridge-scheduler' },
    bridgeKeys: { cc }, pairingSecret: 's'.repeat(43) }), /does not include the computer key for Scheduler/);
});

test('the phone and the computer derive the same approval proof and pairing id', async () => {
  const secret = Buffer.alloc(32, 7).toString('base64url');
  assert.equal(await pairingMac(secret, PHONE_APPROVAL_INFO, 'hello'), computerMac(pairingKey(secret, PHONE_APPROVAL_INFO), 'hello'));
  assert.equal(await pairingMac(secret, PHONE_APPROVAL_INFO, 'hello'), 'xfo7A6Mub6J6kAE_1zn6MpwpudHGyXIAaG_DO6lnnCk', 'same vector as the iOS test');
  assert.equal((await pairingMac(secret, PAIRING_ID_INFO, '')).slice(0, 22), pairingIdFor(secret));
});
