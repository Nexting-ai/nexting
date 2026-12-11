import { loadIdentity, newStoredIdentity, type StoredIdentity, type Identity } from './crypto.js';
import { validSequenceFloor } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

let database: Promise<IDBDatabase> | undefined;
function db(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('nexting-selfhost-client-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('private');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Browser private storage is unavailable'));
    request.onblocked = () => reject(new Error('Close older client tabs to open storage'));
  });
}
export async function read<T>(key: string): Promise<T | undefined> {
  const store = (await db()).transaction('private', 'readonly').objectStore('private');
  return new Promise((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error);
  });
}
export async function write(key: string, value: unknown): Promise<void> {
  const transaction = (await db()).transaction('private', 'readwrite');
  transaction.objectStore('private').put(value, key);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Could not save private state'));
  });
}
export async function remove(key: string): Promise<void> {
  const transaction = (await db()).transaction('private', 'readwrite');
  transaction.objectStore('private').delete(key);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}
// An IndexedDB read/write transaction allocates a sequence atomically across
// tabs. Reserving before encryption means a failed send consumes a number.
export async function nextSequence(scope: string): Promise<number> {
  const transaction = (await db()).transaction('private', 'readwrite');
  const store = transaction.objectStore('private');
  let next = 0;
  return new Promise((resolve, reject) => {
    const request = store.get(`sequence:${scope}`);
    request.onsuccess = () => {
      const previous = request.result ?? 0;
      if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
        transaction.abort(); return;
      }
      next = previous + 1;
      store.put(next, `sequence:${scope}`);
    };
    transaction.oncomplete = () => resolve(next);
    transaction.onerror = transaction.onabort = () => reject(new Error('Cannot allocate a safe message sequence'));
  });
}
/** Same store/transaction namespace as allocation: concurrent tabs cannot
 * overwrite a larger counter with an old floor. The connection guard runs
 * inside the readwrite transaction immediately before its only mutation. */
export async function advanceSequenceFloor(scope: string, minimum: number, current: () => boolean): Promise<void> {
  if (!validSequenceFloor(minimum) || !current()) throw new Error('Invalid or stale sequence floor');
  const transaction = (await db()).transaction('private', 'readwrite');
  const store = transaction.objectStore('private');
  await new Promise<void>((resolve, reject) => {
    const request = store.get(`sequence:${scope}`);
    request.onsuccess = () => {
      const previous = request.result ?? 0;
      if (!current() || !Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) { transaction.abort(); return; }
      store.put(Math.max(previous, minimum - 1), `sequence:${scope}`);
    };
    transaction.oncomplete = () => current() ? resolve() : reject(new Error('Connection changed after sequence synchronization'));
    transaction.onerror = transaction.onabort = () => reject(new Error('Could not synchronize the message sequence'));
  });
}
export async function identity(scope: string): Promise<Identity> {
  const key = `identity:${scope}`;
  type Record = StoredIdentity | Identity | null;
  const existing = await read<Record>(key);
  if (existing !== undefined) return loadIdentity(existing, scope);
  const candidate = await newStoredIdentity(scope);
  const transaction = (await db()).transaction('private', 'readwrite');
  const store = transaction.objectStore('private');
  let selected: Record = candidate;
  await new Promise<void>((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => {
      if (request.result !== undefined) selected = request.result as Record;
      else store.add(candidate, key);
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(new Error('Could not save device encryption identity'));
  });
  return loadIdentity(selected, scope);
}
