// The computer side of the bootstrap service (packages/connect/): this computer runs
// its own relay, and the service gives it one stable public hostname with a
// Cloudflare Tunnel to that relay. The service never carries traffic.
// The tunnel token is kept here (0600) so the computer keeps its address
// while the service is unreachable.
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { loadOrCreateIdentity } from './hosted.mjs';

export const CONNECT_ORIGIN_ENV = 'NEXTING_AGENT_CONTROL_CONNECT_ORIGIN';
export const CHECK_IN_MS = 12 * 3_600_000;

/** The configured bootstrap service origin, or null. */
export function connectOrigin({ flag, env = process.env } = {}) {
  const raw = flag ?? env[CONNECT_ORIGIN_ENV];
  if (!raw) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('The connect service address must be an https:// origin.');
  return url.origin;
}
export function connectPaths(home) {
  const dir = path.join(home, 'connect');
  return { dir, identity: path.join(dir, 'identity.json'), tunnel: path.join(dir, 'tunnel.json') };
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
async function post(origin, route, body, fetchImpl) {
  const result = await fetchImpl(origin + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let json = null;
  try { json = await result.json(); } catch { /* empty */ }
  return { status: result.status, body: json };
}
function validTunnel(value, origin, computerId) {
  return value && value.version === 1 && value.service === origin && value.computerId === computerId &&
    typeof value.publicUrl === 'string' && /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value.publicUrl) &&
    typeof value.tunnelToken === 'string' && value.tunnelToken.length > 20 && Number.isSafeInteger(value.localPort);
}

/** Prove this computer's identity key and get (or keep) its tunnel. */
export async function requestTunnel({ origin, home, identity, fetchImpl = fetch }) {
  const files = connectPaths(home);
  const key = await loadOrCreateIdentity(files.identity, identity);
  const challenge = await post(origin, '/connect/v1/challenge', { v: 1, identityPublicKey: key.publicKey }, fetchImpl);
  if (challenge.status !== 201) throw Object.assign(new Error(`connect_challenge_failed_${challenge.status}`), { status: challenge.status });
  const c = challenge.body;
  if (!c || c.computerId !== key.computerId || typeof c.challengeId !== 'string' || typeof c.serverPublicKey !== 'string' || typeof c.nonce !== 'string') throw new Error('connect_challenge_invalid');
  const raw = identity.rawPublicKey(c.serverPublicKey);
  if (!raw) throw new Error('connect_challenge_invalid');
  const proofKey = identity.proofKey(key.privateKey, raw, Buffer.from(c.nonce, 'base64'));
  const proof = identity.computeProof(proofKey, { origin, challengeId: c.challengeId, computerId: key.computerId, identityPublicKey: key.publicKey,
    serverPublicKey: c.serverPublicKey, nonce: c.nonce, purpose: 'tunnel' });
  const reply = await post(origin, '/connect/v1/tunnel', { v: 1, challengeId: c.challengeId, proof }, fetchImpl);
  if (reply.status !== 200) throw Object.assign(new Error(`connect_tunnel_failed_${reply.status}${reply.body?.error ? `_${reply.body.error}` : ''}`), { status: reply.status });
  const b = reply.body;
  const record = { version: 1, service: origin, computerId: key.computerId, publicUrl: b?.origin, hostname: b?.hostname, tunnelId: b?.tunnelId,
    tunnelToken: b?.tunnelToken, localPort: b?.localPort, checkedInAt: new Date().toISOString() };
  if (!validTunnel(record, origin, key.computerId) || record.publicUrl !== `https://${record.hostname}`) throw new Error('connect_tunnel_invalid');
  const previous = await readJson(files.tunnel);
  await writePrivate(files.tunnel, record);
  return { ...record, changed: !!previous && previous.publicUrl !== record.publicUrl };
}

/** The saved tunnel for this service, if any (used when the service is down). */
export async function savedTunnel({ origin, home, identity }) {
  const files = connectPaths(home);
  const existing = await readJson(files.identity);
  if (!existing) return null;
  const key = identity.loadComputerIdentity(existing);
  const record = await readJson(files.tunnel);
  return validTunnel(record, origin, key.computerId) ? record : null;
}
