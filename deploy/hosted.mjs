// The computer side of the hosted relay: a long-lived identity key in this
// computer's home, the proof that registers or resumes it, and the pairing
// code that pins the bridge keys this computer actually holds.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** No hosted relay name is chosen yet. `.invalid` never resolves (RFC 6761). */
export const HOSTED_ORIGIN_PLACEHOLDER = 'https://hosted-relay.agent-control.invalid';
export const HOSTED_ORIGIN_ENV = 'NEXTING_AGENT_CONTROL_HOSTED_ORIGIN';
export const COMPUTER_HEADER = 'x-nexting-computer-id';

/** The configured hosted origin, or null when this build has none. */
export function hostedOrigin({ flag, env = process.env } = {}) {
  const raw = flag ?? env[HOSTED_ORIGIN_ENV] ?? HOSTED_ORIGIN_PLACEHOLDER;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('The hosted relay address must be an https:// origin.');
  return url.origin === HOSTED_ORIGIN_PLACEHOLDER ? null : url.origin;
}
export function hostedPaths(home) {
  const dir = path.join(home, 'hosted');
  return { dir, identity: path.join(dir, 'identity.json'), owner: path.join(dir, 'owner.json'), bridgeConfig: path.join(dir, 'bridge.json'),
    pairings: path.join(dir, 'pairings'), approved: path.join(dir, 'approved-phones.json') };
}
export async function identityModule(root) {
  return import(pathToFileURL(path.join(root, 'packages/relay/dist/identity.js')).href);
}
async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function writePrivate(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); } finally { await handle.close(); }
  try { await rename(temporary, file); } catch (error) { await rm(temporary, { force: true }); throw error; }
}
/** The identity key stays in this home (0600). Losing it means a new computer
 * for the relay and a new pairing for every phone. */
export async function loadOrCreateIdentity(file, identity) {
  const existing = await readJson(file);
  if (existing) return identity.loadComputerIdentity(existing);
  const created = identity.generateComputerIdentity();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(created, null, 2) + '\n'); await handle.sync(); } finally { await handle.close(); }
  return identity.loadComputerIdentity(created);
}
async function post(origin, route, body, fetchImpl) {
  const result = await fetchImpl(origin + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let json = null;
  try { json = await result.json(); } catch { /* empty */ }
  return { status: result.status, body: json };
}
/** Challenge, then prove possession of the identity key for `purpose`. */
export async function prove(origin, key, purpose, identity, fetchImpl = fetch) {
  const challenge = await post(origin, '/hosted/v1/challenge', { v: 1, identityPublicKey: key.publicKey }, fetchImpl);
  if (challenge.status !== 201) return challenge;
  const c = challenge.body;
  if (!c || c.computerId !== key.computerId || typeof c.challengeId !== 'string' || typeof c.serverPublicKey !== 'string' || typeof c.nonce !== 'string') throw new Error('hosted_challenge_invalid');
  const raw = identity.rawPublicKey(c.serverPublicKey);
  if (!raw) throw new Error('hosted_challenge_invalid');
  const proofKey = identity.proofKey(key.privateKey, raw, Buffer.from(c.nonce, 'base64'));
  const proof = identity.computeProof(proofKey, { origin, challengeId: c.challengeId, computerId: key.computerId, identityPublicKey: key.publicKey,
    serverPublicKey: c.serverPublicKey, nonce: c.nonce, purpose });
  return post(origin, '/hosted/v1/computers', { v: 1, challengeId: c.challengeId, purpose, proof }, fetchImpl);
}
function validBundle(bundle, origin, computerId) {
  return bundle && bundle.version === 1 && bundle.serverUrl === origin && bundle.computerId === computerId &&
    typeof bundle.adminToken === 'string' && typeof bundle.accountScope === 'string' && bundle.bridges && typeof bundle.bridges === 'object';
}
/** Registers this computer once, or resumes it. Returns its owner bundle.
 * `fresh` says phones paired before (if any) must scan again. */
export async function connectHosted({ origin, home, identity, fetchImpl = fetch, log = () => {} }) {
  const files = hostedPaths(home);
  const key = await loadOrCreateIdentity(files.identity, identity);
  let owner = await readJson(files.owner);
  if (owner && owner.serverUrl !== origin) {
    throw new Error(`This computer is registered with ${owner.serverUrl}. Use that relay (--hosted-origin), or move ${files.dir} away to register with ${origin}.`);
  }
  if (owner && owner.computerId !== key.computerId) throw new Error(`${files.owner} does not belong to ${files.identity}.`);
  if (owner) {
    const resumed = await prove(origin, key, 'resume', identity, fetchImpl);
    if (resumed.status === 200) return { owner, computerId: key.computerId, fresh: false };
    if (resumed.status !== 404) throw new Error(`hosted_resume_failed_${resumed.status}`);
    // The relay no longer knows this computer: register again. Phones paired
    // with the old registration have to scan a new code.
    log('The hosted relay no longer knows this computer. Registering it again; phones need a new pairing code.');
    await rm(files.owner, { force: true });
    owner = null;
  }
  let result = await prove(origin, key, 'register', identity, fetchImpl);
  let fresh = true;
  // Registered earlier but the credentials never reached this disk (crash,
  // deleted file): prove the identity again for new secrets. Same bridge
  // identities, so phones keep working.
  if (result.status === 409) { result = await prove(origin, key, 'recover', identity, fetchImpl); fresh = false; }
  if (result.status !== 201 && result.status !== 200) throw new Error(`hosted_registration_failed_${result.status}`);
  if (!validBundle(result.body, origin, key.computerId)) throw new Error('hosted_registration_invalid');
  await writePrivate(files.owner, result.body);
  return { owner: result.body, computerId: key.computerId, fresh };
}

/** App-only link: only the Nexting open-source app handles this scheme.
 * The payload carries the pairing secret, so it is never an https address:
 * a browser would open it on the relay's own page, whose script the relay
 * operator controls. */
export const PAIRING_SCHEME = 'nexting-agent-control-oss';
/** `nexting-agent-control-oss://pair?v2=<base64url JSON>`: everything the phone pins before it redeems. */
export function pairingUrl({ origin, computerId, identityPublicKey, bridgeKeys, invite, secret }) {
  const payload = { v: 2, origin, computerId, identityPublicKey, bridgeKeys, invite, secret };
  return `${PAIRING_SCHEME}://pair?v2=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}
export function parsePairingUrl(text) {
  const url = new URL(text);
  if (url.protocol !== `${PAIRING_SCHEME}:` || url.host !== 'pair' || url.hash || [...url.searchParams.keys()].join() !== 'v2') return null;
  const encoded = url.searchParams.get('v2');
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  return payload?.v === 2 ? payload : null;
}

/** The key each bridge holds locally, as it announced in its state folder. */
export async function localBridgeKey(stateDirectory, bridgeId) {
  const value = await readJson(path.join(stateDirectory, 'bridge-public-key.json'));
  return value && value.version === 1 && value.bridgeId === bridgeId && typeof value.publicKey === 'string' ? value.publicKey : null;
}
/** Waits until the relay lists, for each engine, exactly the key this
 * computer's bridge holds. A different key at the relay is never put in a
 * pairing code. */
export async function confirmBridgeKeys({ origin, owner, engines, localKey, fetchImpl = fetch, timeoutMs = 60_000, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const confirmed = {}, mismatched = [], waiting = [];
    let relay = {};
    try {
      const result = await fetchImpl(origin + '/selfhost/bridge-keys', { redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${owner.adminToken}`, [COMPUTER_HEADER]: owner.computerId } });
      if (result.ok) relay = (await result.json()).keys ?? {};
    } catch { /* relay unreachable: keep waiting */ }
    for (const engine of engines) {
      const local = await localKey(engine);
      const published = relay[engine];
      if (local && published && published.bridgeId === owner.bridges[engine]?.bridgeId && published.publicKey === local) confirmed[engine] = local;
      else if (local && published && published.publicKey !== local) mismatched.push(engine);
      else waiting.push(engine);
    }
    if (mismatched.length || !waiting.length || Date.now() >= deadline) return { confirmed, mismatched, waiting };
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// Phone approval. Each pairing code carries a fresh secret that only this
// computer and the scanning phone know (the relay sees the code's invite, not
// this secret). The phone proves with it that a device key is its own; this
// computer keeps the approved keys locally and its bridges wrap session keys
// only for them. Same derivation as packages/bridge/cc-bridge/src/selfhost/phone-approvals.ts.
export const PHONE_APPROVAL_INFO = 'nexting-agent-control phone approval v1';
export const PHONE_BOOTSTRAP_INFO = 'nexting-agent-control phone bootstrap v1';
const UNBOUND_PAIRING_MS = 15 * 60_000;
export const pairingKey = (secret, info) => Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), Buffer.alloc(0), info, 32));
export const pairingMac = (key, message) => createHmac('sha256', key).update(message).digest('base64url');
export const PAIRING_ID_INFO = 'nexting-agent-control pairing id v1';
/** Names the secret without revealing it (the relay sees this id). */
export const pairingIdFor = secret => pairingMac(pairingKey(secret, PAIRING_ID_INFO), '').slice(0, 22);
export const approvalMessage = (computerId, deviceId, engine, publicKey) => JSON.stringify(['nac-phone-approval-v1', computerId, deviceId, engine, publicKey]);

/** Any malformed input is a rejection, never an exception that stalls a pass. */
function proofValid(secret, proof, message) {
  try {
    if (typeof proof !== 'string') return false;
    const expected = Buffer.from(pairingMac(pairingKey(secret, PHONE_APPROVAL_INFO), message));
    const actual = Buffer.from(proof);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}
/** A new secret for one pairing code, kept until a phone binds it (or it expires). */
export async function newPairingSecret(home) {
  const secret = randomBytes(32).toString('base64url');
  const id = pairingIdFor(secret);
  await writePrivate(path.join(hostedPaths(home).pairings, `${id}.json`), { version: 1, secret, createdAt: Date.now() });
  return secret;
}
export async function readApprovedPhones(home, computerId) {
  const value = await readJson(hostedPaths(home).approved);
  return value?.version === 1 && value.computerId === computerId && value.devices ? value : { version: 1, computerId, devices: {} };
}
async function writeApprovedPhones(home, value) { await writePrivate(hostedPaths(home).approved, value); }

/** Reads the phones' approval requests from the relay, verifies each with the
 * pairing secret, records approved keys locally and tells the relay which
 * requests were handled. Returns counts. The relay cannot forge a proof; it
 * can only withhold requests. */
export async function processApprovals({ origin, owner, home, fetchImpl = fetch, now = Date.now() }) {
  const headers = { authorization: `Bearer ${owner.adminToken}`, [COMPUTER_HEADER]: owner.computerId };
  const listed = await fetchImpl(origin + '/selfhost/device-approvals', { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!listed.ok) throw new Error(`device_approvals_failed_${listed.status}`);
  const requests = (await listed.json()).requests ?? [];
  if (!requests.length) return { approved: 0, rejected: 0 };
  const files = hostedPaths(home);
  const approvedList = await readApprovedPhones(home, owner.computerId);
  const handled = [], refresh = new Set();
  let approved = 0, rejected = 0;
  for (const request of requests) {
    const { deviceId, engine, publicKey, pairingId, proof } = request ?? {};
    if (typeof deviceId !== 'string' || typeof engine !== 'string' || typeof publicKey !== 'string' || typeof pairingId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(pairingId)) continue;
    handled.push({ deviceId, engine });
    const pairing = await readJson(path.join(files.pairings, `${pairingId}.json`));
    const existing = approvedList.devices[deviceId];
    const valid = pairing?.version === 1 && typeof pairing.secret === 'string' && owner.bridges?.[engine]
      // One code, one phone; an unscanned code expires.
      && (pairing.deviceId === undefined ? now - pairing.createdAt < UNBOUND_PAIRING_MS : pairing.deviceId === deviceId)
      && (!existing || existing.pairingId === pairingId)
      && (!existing?.engines[engine] || existing.engines[engine] === publicKey)
      && proofValid(pairing.secret, proof, approvalMessage(owner.computerId, deviceId, engine, publicKey));
    if (!valid) { rejected++; continue; }
    if (pairing.deviceId === undefined) await writePrivate(path.join(files.pairings, `${pairingId}.json`), { ...pairing, deviceId });
    if (existing?.engines[engine] === publicKey) continue;
    approvedList.devices[deviceId] = { pairingId, bootstrapKey: pairingKey(pairing.secret, PHONE_BOOTSTRAP_INFO).toString('base64url'),
      engines: { ...(existing?.engines ?? {}), [engine]: publicKey }, approvedAt: existing?.approvedAt ?? now };
    refresh.add(engine); approved++;
  }
  if (refresh.size) await writeApprovedPhones(home, approvedList);
  const ack = await fetchImpl(origin + '/selfhost/device-approvals/ack', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ handled, refresh: [...refresh] }) });
  if (!ack.ok) throw new Error(`device_approvals_ack_failed_${ack.status}`);
  return { approved, rejected };
}
/** Unbound secrets of codes nobody scanned are removed after they expire. */
export async function pruneUnboundPairings(home, now = Date.now()) {
  const dir = hostedPaths(home).pairings;
  let names = [];
  try { names = await readdir(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    const value = await readJson(path.join(dir, name)).catch(() => null);
    if (!value || (value.deviceId === undefined && now - value.createdAt >= UNBOUND_PAIRING_MS)) await rm(path.join(dir, name), { force: true });
  }
}
/** Revoke on the computer: the local approval goes first (bridges stop
 * wrapping for it at their next directory read), then the relay is told. */
export async function revokePhone({ origin, owner, home, deviceId, fetchImpl = fetch }) {
  const list = await readApprovedPhones(home, owner.computerId);
  const known = list.devices[deviceId];
  if (known) {
    delete list.devices[deviceId];
    await writeApprovedPhones(home, list);
    await rm(path.join(hostedPaths(home).pairings, `${known.pairingId}.json`), { force: true });
  }
  const result = await fetchImpl(`${origin}/selfhost/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${owner.adminToken}`, [COMPUTER_HEADER]: owner.computerId } });
  return { local: !!known, relay: result.status };
}
