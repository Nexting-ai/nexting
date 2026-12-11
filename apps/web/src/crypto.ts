import {
  e2eAADv2, e2eFrameManifestV2, e2eFrameProofAADv2, isProtectedOutboundFrame, protectedFieldLocations,
} from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';

import { seal, open, type Frame, type KeyResolver } from './crypto-platform.js';
export * from './crypto-platform.js';
const PROOF = 'nexting-e2e-frame-proof:v2';
function get(root: unknown, path: readonly (string | number)[]): unknown {
  let value = root;
  for (const part of path) value = (value as Record<string | number, unknown>)?.[part];
  return value;
}
function put(root: Frame, path: readonly (string | number)[], value: unknown): void {
  let parent: Record<string | number, unknown> = root;
  for (const part of path.slice(0, -1)) parent = parent[part] as Record<string | number, unknown>;
  parent[path[path.length - 1]] = value;
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error('Invalid encryption revision or sequence');
  return Number(value);
}
function revision(frame: Frame, sessionId: string): number {
  if (Array.isArray(frame.sessions)) {
    const row = frame.sessions.find(row => row && typeof row === 'object' && row.sessionId === sessionId);
    return positive(row?.e2eKeyRevision);
  }
  return positive(frame.e2eKeyRevision);
}
export class ReplayRejectedError extends Error { constructor() { super('Replay rejected'); } }
export class BrowserCodec {
  private highWater = new Map<string, number>();
  constructor(private keys: KeyResolver, private sender: string, private nextSequence: () => Promise<number>) {}
  async encrypt(frame: Frame, epoch: string, peerRevision: number, keyRevision: number): Promise<Frame> {
    const sessionId = String(frame.sessionId ?? frame.provisionalSessionId ?? '');
    if (!sessionId || !epoch || !Number.isSafeInteger(peerRevision) || peerRevision < 0) throw new Error('Encryption is not ready');
    const output = structuredClone({ ...frame, e2eAadVersion: 2, e2eFrameId: crypto.randomUUID(),
      e2eSenderDeviceId: this.sender, e2eSequence: positive(await this.nextSequence()),
      e2eBridgeEpoch: epoch, e2ePeerRevision: peerRevision, e2eKeyRevision: positive(keyRevision) }) as Frame;
    const key = await this.keys(sessionId, keyRevision);
    for (const field of protectedFieldLocations(output, 'to-bridge')) {
      const value = get(output, field.path);
      if (field.encoding === 'text' && typeof value !== 'string') throw new Error('Invalid protected text');
      put(output, field.path, await seal(field.encoding === 'json' ? JSON.stringify(value) : value as string, key, e2eAADv2(output, field.path, field.sessionId)));
    }
    output.e2eFrameProof = await seal(PROOF, key, e2eFrameProofAADv2(output, sessionId));
    return output;
  }
  async decrypt(received: Frame, expectedBridgeId: string, expectedEpoch?: string): Promise<Frame> {
    if (!isProtectedOutboundFrame(received)) return structuredClone(received);
    // Authenticate a private copy: its canonical manifest is computed once and
    // cannot change across the awaits below. Recomputing it for every session
    // proof and field made a 400-session snapshot cost O(sessions x bytes)
    // (~17 s) and starved the page's socket, including sequence recovery.
    const frame = structuredClone(received);
    if (frame.e2eAadVersion !== 2 || frame.e2eSenderDeviceId !== expectedBridgeId ||
        typeof frame.e2eBridgeEpoch !== 'string' || (expectedEpoch && frame.e2eBridgeEpoch !== expectedEpoch)) throw new Error('Bridge identity or epoch mismatch');
    const sequence = positive(frame.e2eSequence);
    const sender = JSON.stringify([expectedBridgeId, frame.e2eBridgeEpoch]);
    if (sequence <= (this.highWater.get(sender) ?? 0)) throw new ReplayRejectedError();
    const manifest = e2eFrameManifestV2(frame);
    const snapshots = Array.isArray(frame.sessions) ? frame.sessions : null;
    const sessions = snapshots ? snapshots.map(row => String(row.sessionId)) : [String(frame.sessionId ?? '')];
    for (const sessionId of new Set(sessions)) {
      if (!sessionId) throw new Error('Missing session identity');
      const key = await this.keys(sessionId, revision(frame, sessionId));
      const proof = snapshots ? (frame.e2eFrameProof as Frame)?.[sessionId] : frame.e2eFrameProof;
      if (await open(proof, key, e2eFrameProofAADv2(frame, sessionId, manifest)) !== PROOF) throw new Error('Frame authentication failed');
    }
    const output = structuredClone(frame);
    for (const field of protectedFieldLocations(frame, 'from-bridge')) {
      const key = await this.keys(field.sessionId, revision(frame, field.sessionId));
      const plaintext = await open(get(frame, field.path), key, e2eAADv2(frame, field.path, field.sessionId, manifest));
      put(output, field.path, field.encoding === 'json' ? JSON.parse(plaintext) : plaintext);
    }
    // Failed authentication/decryption never consumes replay state.
    if (sequence <= (this.highWater.get(sender) ?? 0)) throw new ReplayRejectedError();
    this.highWater.set(sender, sequence);
    if (this.highWater.size > 64) this.highWater.delete(this.highWater.keys().next().value!);
    return output;
  }
}
