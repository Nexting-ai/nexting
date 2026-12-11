export type Frame = Record<string, unknown>;
export type KeyResolver = (sessionId: string, revision: number) => Promise<Uint8Array>;
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });
const MAX_BYTES = 8 * 1024 * 1024;

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}
export function unbase64(value: string): Uint8Array {
  if (value.length > MAX_BYTES * 2 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('Invalid base64');
  const result = Uint8Array.from(atob(value), char => char.charCodeAt(0));
  if (base64(result) !== value) throw new Error('Noncanonical base64');
  return result;
}
function bytes(value: Uint8Array): ArrayBuffer { return Uint8Array.from(value).buffer; }
function concat(...values: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0));
  let offset = 0;
  for (const value of values) { output.set(value, offset); offset += value.length; }
  return output;
}
async function aes(key: Uint8Array): Promise<CryptoKey> {
  if (key.length !== 32) throw new Error('Invalid session key');
  return crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function sealBytes(value: Uint8Array, key: Uint8Array, aad: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, await aes(key), bytes(value));
  return concat(iv, new Uint8Array(ciphertext));
}
export async function openBytes(value: Uint8Array, key: Uint8Array, aad: string): Promise<Uint8Array> {
  if (value.length < 28 || value.length > MAX_BYTES) throw new Error('Invalid ciphertext size');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(value.subarray(0, 12)), additionalData: utf8.encode(aad) }, await aes(key), bytes(value.subarray(12))));
}
export async function seal(value: string, key: Uint8Array, aad: string): Promise<string> {
  return 'e2e:v1:' + base64(await sealBytes(utf8.encode(value), key, aad));
}
export async function open(value: unknown, key: Uint8Array, aad: string): Promise<string> {
  if (typeof value !== 'string' || !value.startsWith('e2e:v1:')) throw new Error('Unencrypted content rejected');
  return text.decode(await openBytes(unbase64(value.slice(7)), key, aad));
}
export type Identity = { publicKey: string; privateKey: CryptoKey };
export async function createIdentity(): Promise<Identity> {
  const keys = await crypto.subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
  const publicKey = base64(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)));
  return { publicKey, privateKey: keys.privateKey };
}

// WebKit can write an X25519 CryptoKey to IndexedDB but deserialize it as
// null on the next launch. AES CryptoKeys survive that structured clone.
export type StoredIdentity = {
  version: 2; publicKey: string; wrappingKey: CryptoKey; iv: Uint8Array<ArrayBuffer>; wrapped: ArrayBuffer;
};
function identityAAD(scope: string, publicKey: string) {
  return utf8.encode(JSON.stringify(['nexting-selfhost-device-key-v2', scope, publicKey]));
}
export async function newStoredIdentity(scope: string): Promise<StoredIdentity> {
  const keys = await crypto.subtle.generateKey('X25519', true, ['deriveBits']) as CryptoKeyPair;
  const publicKey = base64(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)));
  const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.wrapKey('pkcs8', keys.privateKey, wrappingKey,
    { name: 'AES-GCM', iv, additionalData: identityAAD(scope, publicKey) });
  return { version: 2, publicKey, wrappingKey, iv, wrapped };
}
export async function loadIdentity(record: StoredIdentity | Identity | null, scope: string): Promise<Identity> {
  const recovery = 'This browser could not restore its device key. Ask for a fresh phone invitation.';
  if (!record || !record.publicKey) throw new Error(recovery);
  if ('privateKey' in record) {
    if (!record.privateKey || record.privateKey.type !== 'private') throw new Error(recovery);
    return record;
  }
  try {
    if (record.version !== 2) throw new Error(recovery);
    const privateKey = await crypto.subtle.unwrapKey('pkcs8', record.wrapped, record.wrappingKey,
      { name: 'AES-GCM', iv: record.iv, additionalData: identityAAD(scope, record.publicKey) },
      'X25519', false, ['deriveBits']);
    return { publicKey: record.publicKey, privateKey };
  } catch { throw new Error(recovery); }
}
async function wrapKey(privateKey: CryptoKey, peer: Uint8Array, sessionId: string): Promise<Uint8Array> {
  if (peer.length !== 44) throw new Error('Invalid X25519 public key');
  const publicKey = await crypto.subtle.importKey('spki', bytes(peer), 'X25519', false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256);
  const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(sessionId), info: utf8.encode('pinclaw-e2e-cek-wrap') }, base, 256));
}
export async function unwrap(wrapped: string, identity: Identity, sessionId: string): Promise<Uint8Array> {
  if (!wrapped.startsWith('wrap:v1:')) throw new Error('Invalid wrapped key');
  const wire = unbase64(wrapped.slice(8));
  if (wire.length !== 104) throw new Error('Invalid wrapped key length');
  return openBytes(wire.subarray(44), await wrapKey(identity.privateKey, wire.subarray(0, 44), sessionId), '');
}
export async function wrap(key: Uint8Array, publicKey: string, sessionId: string): Promise<string> {
  const ephemeral = await createIdentity();
  const encrypted = await sealBytes(key, await wrapKey(ephemeral.privateKey, unbase64(publicKey), sessionId), '');
  return 'wrap:v1:' + base64(concat(unbase64(ephemeral.publicKey), encrypted));
}

/** Hosted pairing: HMAC-SHA-256 keyed by HKDF-SHA-256(pairing secret, info),
 * base64url. The secret comes only from the computer's pairing code. */
export async function pairingMac(secret: string, info: string, message: string): Promise<string> {
  const raw = Uint8Array.from(atob(secret.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - secret.length % 4) % 4)), c => c.charCodeAt(0));
  const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(info) }, base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  return base64(mac).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
