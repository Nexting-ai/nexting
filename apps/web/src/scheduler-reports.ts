import type { OriginTransferFrame, WorkView } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import type { AgentClient } from './client.js';
import type { Frame } from './crypto.js';

type OriginMessage = NonNullable<WorkView['report']>;
export const ownedKey = (account: string, origin: string) => JSON.stringify(['scheduler-origin', account, origin]);
async function digestOf(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function conversationMessages(address: string[], message?: OriginMessage, signal?: AbortSignal) {
  return new Promise<OriginMessage[]>((resolve, reject) => {
    const open = indexedDB.open('scheduler-conversations', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('messages');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (signal?.aborted) { db.close(); reject(signal.reason); return; }
      const tx = db.transaction('messages', message ? 'readwrite' : 'readonly');
      const store = tx.objectStore('messages');
      const read = store.getAll(address);
      const abort = () => {
        try { tx.abort(); } catch { /* A transaction already committed must report completion. */ }
      };
      signal?.addEventListener('abort', abort, { once: true });
      const close = () => { signal?.removeEventListener('abort', abort); db.close(); };
      read.onsuccess = () => {
        if (signal?.aborted) abort();
        else if (message && !read.result.length) store.add(message, address);
      };
      tx.onabort = () => { close(); reject(tx.error ?? signal?.reason); };
      tx.oncomplete = () => { close(); resolve(read.result); };
    };
  });
}

export function reportReceiver(account: string, key: string, save = conversationMessages, now = Date.now,
  host?: { digest(text: string): Promise<string> }) {
  const hashText = host?.digest ?? digestOf;
  type Commit = { status: 'committing'; controller: AbortController; commitPromise: Promise<boolean>; cancelled: boolean };
  const transfers = new Map<string, { commit?: Commit; signature: string; chunks: string[]; at: number; started: number; text?: string; timer?: ReturnType<typeof setTimeout> }>();
  function discard(id: string) {
    clearTimeout(transfers.get(id)?.timer);
    transfers.delete(id);
  }
  return async (frame: Frame, client: Pick<AgentClient, "send">) => {
    const origin = frame.origin as OriginTransferFrame;
    if (!origin || !origin.reportId) return;
    const { transferId, originSessionKey, reportId, matterId, matterRevision, chunkIndex, chunkCount, totalLength, digest, chunk } = origin;
    // A native installation has a single durable origin per grant. Only browser
    // tabs may additionally claim their own previously stored origins.
    if (originSessionKey !== key && (host || localStorage.getItem(ownedKey(account, originSessionKey)) !== 'owned')) return;
    const address = [account, originSessionKey, reportId];
    const reply = { type: 'scheduler_origin_result', requestId: frame.requestId, transferId, chunkIndex, originSessionKey, reportId };
    if (chunkCount) {
      const signature = JSON.stringify([address, matterId, matterRevision, chunkCount, totalLength, digest]);
      const at = now();
      for (const [id, buffer] of transfers)
        if (!buffer.commit && (at - buffer.at > 30000 || at - buffer.started > 600000)) discard(id);
      if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > 512 ||
          !Number.isSafeInteger(totalLength) || totalLength < 0 || chunkCount !== Math.max(1, Math.ceil(totalLength / 65536))) return;
      if (!origin.control && typeof chunk === 'string' && chunk.length === Math.min(65536, totalLength) && chunkIndex === 0 && !transfers.has(transferId) && transfers.size < 32)
        transfers.set(transferId, { signature, chunks: [], at, started: at });
      const buffer = transfers.get(transferId);
      if (!buffer || buffer.signature !== signature) return;
      if (origin.control === 'cancel') {
        const commit = buffer.commit;
        if (commit) {
          if (commit.cancelled) return;
          commit.cancelled = true;
          commit.controller.abort();
          if (await commit.commitPromise) return;
        }
        if (transfers.get(transferId) === buffer) discard(transferId);
        await client.send(reply);
        return;
      }
      if (buffer.commit || chunkIndex !== buffer.chunks.length) return;
      if (origin.control === 'commit') {
        if (chunkIndex !== chunkCount || buffer.text === undefined) return;
        clearTimeout(buffer.timer);
        const controller = new AbortController();
        const message = { originSessionKey, reportId, matterId, matterRevision, text: buffer.text };
        const commitPromise = Promise.resolve().then(() => save(address, message, controller.signal))
          .then(() => true, error => { if (controller.signal.aborted) return false; throw error; });
        buffer.commit = { status: 'committing', controller, commitPromise, cancelled: false };
        try {
          if (!await commitPromise) return;
        } finally { discard(transferId); }
      } else {
        if (chunkIndex >= chunkCount || typeof chunk !== 'string' ||
            chunk.length !== Math.min(65536, totalLength - chunkIndex * 65536)) return;
        buffer.at = at;
        clearTimeout(buffer.timer);
        buffer.timer = setTimeout(() => discard(transferId), Math.min(30000, buffer.started + 600000 - at));
        if (typeof buffer.timer === 'object') buffer.timer.unref();
        buffer.chunks.push(chunk);
        if (buffer.chunks.length === chunkCount) {
          const text = buffer.chunks.join('');
          if (text.length !== totalLength || await hashText(text) !== digest) {
            discard(transferId);
            throw Error('Report digest mismatch');
          }
          if (transfers.get(transferId) !== buffer) return;
          buffer.text = text;
        }
      }
      await client.send(reply);
      return;
    }
    const messages = await save(address);
    const stored = messages[0];
    if (stored && (stored.originSessionKey !== originSessionKey || stored.reportId !== reportId || stored.matterId !== matterId ||
        stored.matterRevision !== matterRevision || stored.text.length !== totalLength)) throw Error('Wrong conversation message');
    await client.send({ ...reply, actualMessageCountForReportId: messages.length,
      ...(stored && { storedDigest: await hashText(stored.text) }) });
  };
}

type CardCommand = NonNullable<NonNullable<WorkView['card']>['cancel']>;

/** The frame a card's command becomes on the scheduler channel. A follow-up carries the words the user typed. */
export function commandFrame(command: CardCommand, text?: string): Frame {
  switch (command.type) {
    case 'go': return { type: 'scheduler_work_go', workId: command.workId };
    case 'cancel': return { type: 'scheduler_work_cancel', workId: command.workId };
    case 'follow_up': return { type: 'scheduler_work_followup', workId: command.workId, ...(command.matterId && { matterId: command.matterId, matterRevision: command.matterRevision }), text: text ?? '' };
    case 'give': return { type: 'scheduler_work_give', workId: command.workId, to: command.to };
    case 'rate': return { type: 'scheduler_work_rate', workId: command.workId, rating: command.rating, ...(command.want ? { want: command.want } : {}) };
  }
}
