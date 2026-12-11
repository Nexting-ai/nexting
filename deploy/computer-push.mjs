// Lock-screen notifications from this computer, through a push gateway
// (packages/push/). Only a computer that uses a hosted relay and was given a gateway
// URL talks to one; with its own relay (self-host) every request is answered
// "self_hosted" and nothing leaves this computer.
//
// The bridges hand us (over local IPC, through the guardian):
//   register / unregister  a phone's APNs token, sealed end to end on its way here
//   signal                 a turn finished, or the Agent needs approval
//   revoked                a phone's pairing was revoked
// We keep <computer home>/push/registrations.json (0600): which phones are
// registered, and whether each wants conversation titles. Titles a phone
// turned off are dropped here and never sent.
import { createDecipheriv, createHmac, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const PUSH_IPC_CHANNEL = 'nexting-push-v1';
export const OFFICIAL_PUSH_BUNDLE_ID = 'ai.nexting.opensource.sessions';
const CHALLENGE_VERSION = 'nexting-push-challenge-v1';
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const ENGINES = new Set(['cc', 'codex', 'cursor', 'grok', 'opencode', 'kimi', 'hermes', 'openclaw', 'dsh', 'pi', 'antigravity']);
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** At most `max` Unicode scalars of single-line, printable text. */
export function clip(value, max) {
  if (typeof value !== 'string') return undefined;
  const text = [...value.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim()];
  if (!text.length) return undefined;
  return text.length <= max ? text.join('') : text.slice(0, max - 1).join('') + '…';
}

/** The name people know this computer by (System Settings › General › Sharing). */
export function computerLabel() {
  let name = '';
  if (process.platform === 'darwin') {
    try { name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { /* fall back to the host name */ }
  }
  return clip(name || os.hostname(), 40) ?? 'Computer';
}

/** The computer's half of the gateway challenge (packages/push/src/challenge.ts). */
export function answerChallenge(challenge, identity, gatewayOrigin, now = Date.now()) {
  const decode = (value, size) => {
    const bytes = typeof value === 'string' ? Buffer.from(value, 'base64') : null;
    if (!bytes || bytes.length !== size || bytes.toString('base64') !== value) throw new Error('push_challenge_invalid');
    return bytes;
  };
  const ephemeral = decode(challenge.gatewayEphemeralPublicKeyB64, 32), nonce = decode(challenge.nonceB64, 12), sealed = decode(challenge.ciphertextB64, 48);
  if (!Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= now || challenge.expiresAt - challenge.issuedAt > 60_000) throw new Error('push_challenge_expired');
  if (challenge.computerId !== identity.computerId) throw new Error('push_challenge_identity_mismatch');
  const transcript = JSON.stringify([CHALLENGE_VERSION, gatewayOrigin, challenge.challengeId, identity.computerId, identity.publicKeyB64,
    challenge.gatewayEphemeralPublicKeyB64, challenge.issuedAt, challenge.expiresAt]);
  const shared = diffieHellman({ privateKey: identity.privateKey, publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, ephemeral]), format: 'der', type: 'spki' }) });
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.from(challenge.challengeId, 'utf8'), CHALLENGE_VERSION, 32));
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(transcript, 'utf8'));
  decipher.setAuthTag(sealed.subarray(32));
  const secret = Buffer.concat([decipher.update(sealed.subarray(0, 32)), decipher.final()]);
  return createHmac('sha256', secret).update('nexting-push-proof-v1\n' + transcript).digest('base64');
}

class GatewayError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

/** Challenge, 24-hour session, devices and send. Retries once on 401. */
export class PushGatewayClient {
  #session;
  constructor({ gatewayUrl, identity, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
    const url = new URL(gatewayUrl);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) throw new Error('The push gateway must be an https:// address.');
    this.origin = url.origin; this.identity = identity; this.fetch = fetchImpl; this.now = now;
  }
  async #call(method, pathname, body, token) {
    const response = await this.fetch(this.origin + pathname, { method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let value = {};
    try { value = text ? JSON.parse(text) : {}; } catch { value = {}; }
    if (!response.ok) throw new GatewayError(response.status, typeof value.error === 'string' ? value.error : `http_${response.status}`);
    return value;
  }
  async #token() {
    if (this.#session && this.#session.expiresAt - this.now() > 5 * 60_000) return this.#session.token;
    const challenge = await this.#call('POST', '/v1/host/challenge', { v: 1, hostPublicKeyB64: this.identity.publicKeyB64 });
    const proofB64 = answerChallenge(challenge, this.identity, this.origin, this.now());
    const session = await this.#call('POST', '/v1/host/session', { v: 1, challengeId: challenge.challengeId, proofB64 });
    if (session.computerId !== this.identity.computerId) throw new GatewayError(0, 'push_session_identity_mismatch');
    this.#session = { token: session.sessionToken, expiresAt: Number(session.expiresAt) };
    return this.#session.token;
  }
  async #authorized(method, pathname, body) {
    try { return await this.#call(method, pathname, body, await this.#token()); }
    catch (error) {
      if (!(error instanceof GatewayError) || error.status !== 401) throw error;
      this.#session = undefined; // replaced or expired: prove the key again
      return this.#call(method, pathname, body, await this.#token());
    }
  }
  register(device) { return this.#authorized('POST', '/v1/devices', { v: 1, platform: 'ios', ...device }); }
  list() { return this.#authorized('GET', '/v1/devices'); }
  async remove(registrationId) {
    try { await this.#authorized('DELETE', `/v1/devices/${encodeURIComponent(registrationId)}`); }
    catch (error) { if (!(error instanceof GatewayError) || error.status !== 404) throw error; }
  }
  send(registrationIds, notification) { return this.#authorized('POST', '/v1/send', { v: 1, registrationIds, notification }); }
}

async function readRegistry(file, gatewayOrigin) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    // Registrations belong to one gateway; a different URL starts empty.
    if (value?.version === 1 && value.gateway === gatewayOrigin && value.devices && typeof value.devices === 'object') return value.devices;
  } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  return {};
}
async function writeRegistry(file, gatewayOrigin, devices) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try { await handle.writeFile(JSON.stringify({ version: 1, gateway: gatewayOrigin, devices }, null, 2)); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, file);
}

/**
 * @param options.mode 'hosted' | 'self-host'. Only 'hosted' with a gatewayUrl
 *   ever creates a gateway client.
 * @param options.listGrants async () => Set of non-revoked phone deviceIds, or
 *   null when the relay cannot be asked (nothing is deleted then).
 */
export function createComputerPush({ mode, gatewayUrl, home, identity, label = computerLabel(), listGrants = async () => null,
  fetch: fetchImpl, now = Date.now, log = () => {} }) {
  const enabled = mode === 'hosted' && !!gatewayUrl;
  const client = enabled ? new PushGatewayClient({ gatewayUrl, identity, fetch: fetchImpl, now }) : null;
  const file = path.join(home, 'push', 'registrations.json');
  let devices = null;
  let chain = Promise.resolve();
  // One operation at a time, so a revoke cannot race the registration it removes.
  const serial = work => (chain = chain.catch(() => {}).then(work));
  const load = async () => (devices ??= client ? await readRegistry(file, client.origin) : {});
  const save = () => writeRegistry(file, client.origin, devices);
  const forget = async deviceId => {
    const entry = devices[deviceId];
    if (!entry) return false;
    await client.remove(entry.registrationId);
    delete devices[deviceId];
    await save();
    return true;
  };

  async function register(registration) {
    if (!client) return 'self_hosted';
    if (registration?.bundleId !== OFFICIAL_PUSH_BUNDLE_ID) return 'unsupported_app';
    // Only a phone this computer approved (and has not revoked) is registered.
    const grants = await listGrants().catch(() => null);
    if (!grants?.has(registration.deviceId)) { log('push: refused a registration from a phone this computer has not approved'); return 'unavailable'; }
    await load();
    const { registrationId } = await client.register({ deviceId: registration.deviceId, token: registration.token, apnsEnvironment: registration.apnsEnvironment });
    devices[registration.deviceId] = { registrationId, titleEnabled: registration.titleEnabled === true, apnsEnvironment: registration.apnsEnvironment, registeredAt: now() };
    await save();
    log('push: a phone registered for notifications');
    return 'registered';
  }
  async function unregister(deviceId) {
    if (!client) return 'self_hosted';
    await load();
    await forget(deviceId);
    return 'unregistered';
  }
  async function signal(message) {
    if (!client || !['done', 'needs_approval'].includes(message.kind)) return;
    await load();
    const entries = Object.entries(devices);
    if (!entries.length) return;
    const route = ENGINES.has(message.engine) && typeof message.sessionId === 'string' && SESSION_ID.test(message.sessionId)
      ? { engine: message.engine, sessionId: message.sessionId } : {};
    const title = clip(message.sessionTitle, 80);
    // Phones that turned titles off get a notification built without one.
    for (const titled of [true, false]) {
      const group = entries.filter(([, entry]) => entry.titleEnabled === titled);
      for (let start = 0; start < group.length; start += 20) {
        const chunk = group.slice(start, start + 20);
        const notification = { kind: message.kind, computerLabel: label, ...(titled && title ? { sessionTitle: title } : {}), ...route };
        const result = await client.send(chunk.map(([, entry]) => entry.registrationId), notification);
        for (const outcome of result.results ?? []) {
          if (outcome.status !== 'dead' && outcome.status !== 'unknown') continue;
          const deviceId = chunk.find(([, entry]) => entry.registrationId === outcome.registrationId)?.[0];
          if (deviceId) await forget(deviceId);
        }
      }
    }
  }
  /** Gateway rows for revoked or unknown phones go; local rows the gateway
   * lost go; a registration we lost locally is kept without titles. */
  async function reconcile() {
    if (!client) return;
    await load();
    const grants = await listGrants().catch(() => null);
    const remote = (await client.list()).devices ?? [];
    for (const row of remote) {
      if (grants && !grants.has(row.deviceId)) {
        await client.remove(row.registrationId);
        if (devices[row.deviceId]?.registrationId === row.registrationId) delete devices[row.deviceId];
      } else if (row.dead) {
        await client.remove(row.registrationId);
        delete devices[row.deviceId];
      } else if (devices[row.deviceId]?.registrationId !== row.registrationId) {
        devices[row.deviceId] = { registrationId: row.registrationId, titleEnabled: false, apnsEnvironment: row.apnsEnvironment, registeredAt: now() };
      }
    }
    for (const [deviceId, entry] of Object.entries(devices)) if (!remote.some(row => row.registrationId === entry.registrationId)) delete devices[deviceId];
    await save();
  }

  return {
    enabled,
    reconcile: () => serial(reconcile).catch(error => log(`push: could not reconcile registrations (${error.code ?? error.name})`)),
    /** One IPC message from the guardian; `reply` answers a register/unregister. */
    handle(message, reply) {
      if (!message || message.channel !== PUSH_IPC_CHANNEL) return;
      const answer = state => reply?.({ channel: PUSH_IPC_CHANNEL, type: 'reply', requestId: message.requestId, state });
      const failed = what => error => { log(`push: ${what} failed (${error.code ?? error.name})`); return 'unavailable'; };
      if (message.type === 'register') void serial(() => register(message.registration)).catch(failed('registration')).then(answer);
      else if (message.type === 'unregister') void serial(() => unregister(message.deviceId)).catch(failed('removing a registration')).then(answer);
      else if (message.type === 'signal') void serial(() => signal(message)).catch(failed('a notification'));
      else if (message.type === 'revoked' && client) void serial(async () => { await load(); if (await forget(message.deviceId)) log('push: a revoked phone was unregistered'); }).catch(failed('unregistering a revoked phone'));
    },
    idle: () => chain.catch(() => {}),
    /** Removes one phone's registration (revocation); true when there was one. */
    forget: deviceId => serial(async () => { if (!client) return false; await load(); return forget(deviceId); }),
  };
}

/**
 * Launcher wiring. `hosted` is true only when this computer uses the hosted
 * relay; a computer that runs its own relay (`--self-host`) never loads a
 * gateway client, whatever URL it was given. The identity is the one the
 * computer already proves to the hosted relay (`identityFile`), and
 * `listGrants` names the phones it approved.
 */
export async function startComputerPush({ hosted, gatewayUrl, home, identityFile, listGrants, identity: given, log = line => console.log(line) }) {
  if (!hosted) {
    if (gatewayUrl) log('Lock-screen notifications need the hosted relay; with --self-host the push gateway is not used.');
    return createComputerPush({ mode: 'self-host', home, log });
  }
  if (!gatewayUrl) return createComputerPush({ mode: 'hosted', home, log });
  const identity = given ?? await loadIdentity(home, identityFile);
  const push = createComputerPush({ mode: 'hosted', gatewayUrl, home, identity, listGrants, log });
  void push.reconcile();
  return push;
}

async function loadIdentity(home, identityFile) {
  const { loadOrCreateComputerIdentity, parseComputerIdentity } = await import('./computer-identity.mjs');
  return identityFile ? parseComputerIdentity(await readFile(identityFile, 'utf8')) : loadOrCreateComputerIdentity(home);
}

/** `npm run computer -- revoke`: drop that phone's registration at the gateway
 * right away. A running launcher also hears the revocation from its bridges,
 * and reconciles against the approved phones at every start. */
export async function revokeComputerPush({ gatewayUrl, home, identityFile, deviceId, fetch: fetchImpl, log = () => {} }) {
  if (!gatewayUrl) return false;
  const identity = await loadIdentity(home, identityFile);
  const push = createComputerPush({ mode: 'hosted', gatewayUrl, home, identity, fetch: fetchImpl, log });
  return push.forget(deviceId);
}
