// The computer's long-lived X25519 identity key, kept at <computer home>/identity
// (mode 0600). It only proves "this is the same computer" — to a hosted relay
// and to the push gateway. Conversation keys stay with each engine's bridge.
//
// computerId = base64url(SHA-256(raw 32-byte public key)).slice(0, 16). The
// relay and the push gateway (packages/push/src/identity.ts) keep their own copy of
// this derivation with the same RFC 7748 test vectors.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';

const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

export function computerIdFromPublicKey(raw) {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== 32) throw new Error('computer_public_key_invalid');
  return createHash('sha256').update(raw).digest('base64url').slice(0, 16);
}
export const identityFile = home => path.join(home, 'identity');

function fromPrivateKey(privateKey) {
  if (privateKey.asymmetricKeyType !== 'x25519') throw new Error('computer_identity_invalid');
  const raw = Buffer.from(createPublicKey(privateKey).export({ format: 'der', type: 'spki' })).subarray(SPKI_X25519.length);
  return { privateKey, publicKeyB64: raw.toString('base64'), computerId: computerIdFromPublicKey(raw) };
}

/** Accepts the JSON form written here ({ version: 1, type: "x25519",
 * privateKey: base64 raw 32 bytes }), the hosted relay's { version: 1,
 * privateKey: base64 PKCS#8, publicKey, computerId }, or a PKCS#8 PEM key. */
export function parseComputerIdentity(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('-----BEGIN')) return fromPrivateKey(createPrivateKey(trimmed));
  const value = JSON.parse(trimmed);
  const raw = typeof value?.privateKey === 'string' ? Buffer.from(value.privateKey, 'base64') : null;
  if (value?.version !== 1 || !raw || raw.toString('base64') !== value.privateKey) throw new Error('computer_identity_invalid');
  // Raw 32-byte key (written here) or PKCS#8 DER (the hosted relay's identity.json).
  const der = raw.length === 32 ? Buffer.concat([PKCS8_X25519, raw]) : raw;
  const identity = fromPrivateKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
  // A file whose public half or id was edited must not become another computer.
  if ((value.publicKey !== undefined && value.publicKey !== identity.publicKeyB64) || (value.computerId !== undefined && value.computerId !== identity.computerId)) {
    throw new Error('computer_identity_invalid');
  }
  return identity;
}

/** Reads the identity, creating it on first use. Refuses a file another user
 * could read or a symlink: whoever holds it can speak for this computer. */
export async function loadOrCreateComputerIdentity(home) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = identityFile(home);
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
      throw new Error(`The computer identity at ${file} must be a private file (chmod 600).`);
    }
    return parseComputerIdentity(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { privateKey } = generateKeyPairSync('x25519');
  const raw = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(PKCS8_X25519.length);
  let handle;
  try {
    // O_EXCL: two launchers starting at once keep the first key.
    handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(JSON.stringify({ version: 1, type: 'x25519', privateKey: raw.toString('base64') }) + '\n');
    await handle.sync();
  } catch (error) {
    if (error.code === 'EEXIST') return parseComputerIdentity(await readFile(file, 'utf8'));
    throw error;
  } finally { await handle?.close(); }
  return fromPrivateKey(privateKey);
}
