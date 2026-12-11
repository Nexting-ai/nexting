import { createHash } from "node:crypto";
import {
  generateCEK,
  generateDeviceKeyPair,
  wrapCEK,
  unwrapCEK,
  type DeviceKeyPair,
} from "./crypto.js";
import { logStorageEventOnce } from "./storage-event-log.js";
import { E2EStorageError } from "./storage-seal.js";

// Injected persistence for the long-term device identity and session CEKs.
export type IdentityStore = {
  load(): DeviceKeyPair | null;
  save(kp: DeviceKeyPair): void;
  loadCek?(sessionId: string): string | null;
  saveCek?(sessionId: string, encodedCek: string): void;
  deleteCek?(sessionId: string): void;
  /** Trusted identity marker used to fail closed if sequence state disappears. */
  sequenceStateEstablished?(): boolean;
  markSequenceStateEstablished?(): void;
};

export type SessionKeyEngine = "cc" | "codex" | "cursor" | "grok" | "kimi" | "dsh" | "opencode" | "pi" | "hermes" | "openclaw" | "antigravity" | "scheduler";

export function isSessionKeyEngine(value: unknown): value is SessionKeyEngine {
  return (
    value === "cc" || value === "codex" || value === "cursor" || value === "grok" || value === "kimi" || value === "dsh" || value === "opencode" || value === "pi" || value === "hermes" || value === "openclaw" || value === "antigravity" || value === "scheduler"
  );
}

export type InboundSequenceClaim = {
  accepted: boolean;
  /** Lowest sender sequence that this receiver instance can still accept. */
  minimumNextSequence: number;
};

export type SequencePersistenceCapability = {
  restoreProtection: "trusted_anchor" | "crash_safe_local_only";
  requiresExplicitRekeyAfterRestore: boolean;
};
export type PersistedSessionKey = {
  engine: SessionKeyEngine;
  sessionId: string;
  cekB64: string;
};
export type PeerSyncPeer = { deviceId: string; publicKey: string };
export type PeerSyncWrapReceipt = {
  sessionId: string;
  keyRevision: number;
  deviceId: string;
  publicKeyFingerprint: string;
};
export type PeerSyncWrapEntry = {
  sessionId: string;
  keyRevision: number;
  recipients: PeerSyncPeer[];
};
export type PeerSyncSessionRequirement = {
  sessionId: string;
  keyRevisions: number[];
};
export type PeerSyncSessionProgress = {
  assignedKeyRevision: number | null;
  complete: boolean;
};
export type PeerSyncPendingGeneration = {
  targetRevision: number;
  fingerprint: string;
  peers: PeerSyncPeer[];
  removedDeviceIds: string[];
  requiresRotation: boolean;
  requiredSessionIds: string[];
  sessions: Record<string, PeerSyncSessionProgress>;
  wrapReceipts: PeerSyncWrapReceipt[];
};
export type PeerSyncMetadata = {
  highWaterRevision: number;
  fingerprint: string;
  peers: PeerSyncPeer[];
  wrapReceipts: PeerSyncWrapReceipt[];
  pending: PeerSyncPendingGeneration | null;
};
export type PeerSyncBeginResult =
  | {
      disposition: "pending";
      state: PeerSyncMetadata & { pending: PeerSyncPendingGeneration };
    }
  | {
      disposition: "alreadyCommitted";
      committed: {
        revision: number;
        fingerprint: string;
        peers: PeerSyncPeer[];
        wrapReceipts: PeerSyncWrapReceipt[];
      };
    };

export function canonicalPeerSyncPeers(
  peers: readonly PeerSyncPeer[],
): PeerSyncPeer[] {
  const canonical = peers.map((peer) => {
    if (
      typeof peer?.deviceId !== "string" ||
      peer.deviceId.length === 0 ||
      typeof peer.publicKey !== "string" ||
      peer.publicKey.length === 0
    ) {
      throw new Error("E2E peer-sync directory is malformed");
    }
    return { deviceId: peer.deviceId, publicKey: peer.publicKey };
  });
  canonical.sort(
    (left, right) =>
      left.deviceId.localeCompare(right.deviceId) ||
      left.publicKey.localeCompare(right.publicKey),
  );
  if (
    canonical.some(
      (peer, index) =>
        index > 0 && peer.deviceId === canonical[index - 1]!.deviceId,
    )
  ) {
    throw new Error("E2E peer-sync directory contains duplicate devices");
  }
  return canonical;
}

export function peerSyncFingerprint(peers: readonly PeerSyncPeer[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalPeerSyncPeers(peers)), "utf8")
    .digest("base64url");
}

export function peerSyncPublicKeyFingerprint(publicKey: string): string {
  if (typeof publicKey !== "string" || publicKey.length === 0) {
    throw new Error("E2E peer-sync public key is malformed");
  }
  return createHash("sha256").update(publicKey, "utf8").digest("base64url");
}

function peerSyncReceiptKey(receipt: PeerSyncWrapReceipt): string {
  return JSON.stringify([
    receipt.sessionId,
    receipt.keyRevision,
    receipt.deviceId,
    receipt.publicKeyFingerprint,
  ]);
}

export function canonicalPeerSyncWrapReceipts(
  receipts: readonly PeerSyncWrapReceipt[],
): PeerSyncWrapReceipt[] {
  const canonical = receipts.map((receipt) => {
    if (
      typeof receipt?.sessionId !== "string" ||
      receipt.sessionId.length === 0 ||
      !Number.isSafeInteger(receipt.keyRevision) ||
      receipt.keyRevision <= 0 ||
      typeof receipt.deviceId !== "string" ||
      receipt.deviceId.length === 0 ||
      typeof receipt.publicKeyFingerprint !== "string" ||
      receipt.publicKeyFingerprint.length === 0
    ) {
      throw new Error("E2E peer-sync wrap receipt is malformed");
    }
    return { ...receipt };
  });
  canonical.sort(
    (left, right) =>
      left.sessionId.localeCompare(right.sessionId) ||
      left.keyRevision - right.keyRevision ||
      left.deviceId.localeCompare(right.deviceId) ||
      left.publicKeyFingerprint.localeCompare(right.publicKeyFingerprint),
  );
  if (
    canonical.some(
      (receipt, index) =>
        index > 0 &&
        peerSyncReceiptKey(receipt) ===
          peerSyncReceiptKey(canonical[index - 1]!),
    )
  ) {
    throw new Error("E2E peer-sync wrap receipt is duplicated");
  }
  return canonical;
}

export function mergePeerSyncWrapReceipts(
  current: readonly PeerSyncWrapReceipt[],
  additions: readonly PeerSyncWrapReceipt[],
): PeerSyncWrapReceipt[] {
  const merged = new Map(
    canonicalPeerSyncWrapReceipts(current).map((receipt) => [
      peerSyncReceiptKey(receipt),
      receipt,
    ]),
  );
  for (const receipt of canonicalPeerSyncWrapReceipts(additions)) {
    merged.set(peerSyncReceiptKey(receipt), receipt);
  }
  return canonicalPeerSyncWrapReceipts(Array.from(merged.values()));
}

function canonicalSessionRequirements(
  requirements: readonly PeerSyncSessionRequirement[],
): PeerSyncSessionRequirement[] {
  const revisionsBySession = new Map<string, Set<number>>();
  for (const requirement of requirements) {
    if (
      typeof requirement?.sessionId !== "string" ||
      requirement.sessionId.length === 0 ||
      !Array.isArray(requirement.keyRevisions) ||
      requirement.keyRevisions.some(
        (revision) => !Number.isSafeInteger(revision) || revision <= 0,
      )
    ) {
      throw new Error("E2E peer-sync session requirements are malformed");
    }
    const revisions =
      revisionsBySession.get(requirement.sessionId) ?? new Set();
    for (const revision of requirement.keyRevisions) revisions.add(revision);
    revisionsBySession.set(requirement.sessionId, revisions);
  }
  return Array.from(revisionsBySession.entries())
    .map(([sessionId, revisions]) => ({
      sessionId,
      keyRevisions: Array.from(revisions).sort((left, right) => left - right),
    }))
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
}

function expectedPeerSyncReceiptKeys(
  requirements: readonly PeerSyncSessionRequirement[],
  peers: readonly PeerSyncPeer[],
): Set<string> {
  const expected = new Set<string>();
  for (const requirement of canonicalSessionRequirements(requirements)) {
    for (const keyRevision of requirement.keyRevisions) {
      for (const peer of peers) {
        expected.add(
          peerSyncReceiptKey({
            sessionId: requirement.sessionId,
            keyRevision,
            deviceId: peer.deviceId,
            publicKeyFingerprint: peerSyncPublicKeyFingerprint(peer.publicKey),
          }),
        );
      }
    }
  }
  return expected;
}

export function validPeerSyncWrapReceipts(
  requirements: readonly PeerSyncSessionRequirement[],
  peers: readonly PeerSyncPeer[],
  receipts: readonly PeerSyncWrapReceipt[],
): PeerSyncWrapReceipt[] {
  const expected = expectedPeerSyncReceiptKeys(requirements, peers);
  return canonicalPeerSyncWrapReceipts(receipts).filter((receipt) =>
    expected.has(peerSyncReceiptKey(receipt)),
  );
}

export function peerSyncWrapReceiptsComplete(
  requirements: readonly PeerSyncSessionRequirement[],
  peers: readonly PeerSyncPeer[],
  receipts: readonly PeerSyncWrapReceipt[],
): boolean {
  const canonicalRequirements = canonicalSessionRequirements(requirements);
  if (canonicalRequirements.some((item) => item.keyRevisions.length === 0)) {
    return false;
  }
  return (
    validPeerSyncWrapReceipts(canonicalRequirements, peers, receipts).length ===
    expectedPeerSyncReceiptKeys(canonicalRequirements, peers).size
  );
}

function canonicalSessionIds(sessionIds: readonly string[]): string[] {
  if (
    sessionIds.some(
      (sessionId) => typeof sessionId !== "string" || sessionId.length === 0,
    )
  ) {
    throw new Error("E2E peer-sync session list is malformed");
  }
  return Array.from(new Set(sessionIds)).sort();
}

export function clonePeerSyncMetadata(
  metadata: PeerSyncMetadata,
): PeerSyncMetadata {
  return {
    highWaterRevision: metadata.highWaterRevision,
    fingerprint: metadata.fingerprint,
    peers: metadata.peers.map((peer) => ({ ...peer })),
    wrapReceipts: metadata.wrapReceipts.map((receipt) => ({ ...receipt })),
    pending: metadata.pending
      ? {
          targetRevision: metadata.pending.targetRevision,
          fingerprint: metadata.pending.fingerprint,
          peers: metadata.pending.peers.map((peer) => ({ ...peer })),
          removedDeviceIds: [...metadata.pending.removedDeviceIds],
          requiresRotation: metadata.pending.requiresRotation,
          requiredSessionIds: [...metadata.pending.requiredSessionIds],
          wrapReceipts: metadata.pending.wrapReceipts.map((receipt) => ({
            ...receipt,
          })),
          sessions: Object.fromEntries(
            Object.entries(metadata.pending.sessions).map(
              ([sessionId, progress]) => [
                sessionId,
                {
                  assignedKeyRevision: progress.assignedKeyRevision,
                  complete: progress.complete,
                },
              ],
            ),
          ),
        }
      : null,
  };
}

export function beginPeerSyncGenerationState(
  current: PeerSyncMetadata | null,
  directory: { revision: number; peers: readonly PeerSyncPeer[] },
  requiredSessions: readonly PeerSyncSessionRequirement[],
): PeerSyncBeginResult {
  if (!Number.isSafeInteger(directory.revision) || directory.revision < 0) {
    throw new Error("E2E peer-sync directory revision is malformed");
  }
  const peers = canonicalPeerSyncPeers(directory.peers);
  const fingerprint = peerSyncFingerprint(peers);
  const requirements = canonicalSessionRequirements(requiredSessions);
  const required = canonicalSessionIds(
    requirements.map((requirement) => requirement.sessionId),
  );
  const metadata = current
    ? clonePeerSyncMetadata(current)
    : {
        highWaterRevision: -1,
        fingerprint: "",
        peers: [],
        wrapReceipts: [],
        pending: null,
      };
  if (metadata.pending) {
    const previousPending = metadata.pending;
    if (directory.revision < previousPending.targetRevision) {
      throw new Error("E2E peer-sync directory revision rolled back");
    }
    if (
      directory.revision === previousPending.targetRevision &&
      fingerprint !== previousPending.fingerprint
    ) {
      throw new Error("E2E peer-sync directory revision equivocated");
    }
    const rebasedRequired = canonicalSessionIds([
      ...previousPending.requiredSessionIds,
      ...required,
    ]);
    const requirementsBySession = new Map(
      requirements.map((requirement) => [requirement.sessionId, requirement]),
    );
    const rebasedRequirements = rebasedRequired.map(
      (sessionId) =>
        requirementsBySession.get(sessionId) ?? {
          sessionId,
          keyRevisions: [],
        },
    );
    if (directory.revision > previousPending.targetRevision) {
      const nextDeviceIds = new Set(peers.map((peer) => peer.deviceId));
      const nextPeerFingerprints = new Map(
        peers.map((peer) => [
          peer.deviceId,
          peerSyncPublicKeyFingerprint(peer.publicKey),
        ]),
      );
      const removedDeviceIds = metadata.peers
        .filter((peer) => !nextDeviceIds.has(peer.deviceId))
        .map((peer) => peer.deviceId)
        .sort();
      const losesPendingRecipient = previousPending.peers.some(
        (peer) =>
          nextPeerFingerprints.get(peer.deviceId) !==
          peerSyncPublicKeyFingerprint(peer.publicKey),
      );
      const requiresRotation =
        previousPending.requiresRotation || losesPendingRecipient;
      const assignedRevisions = new Map(
        Object.entries(previousPending.sessions).map(
          ([sessionId, progress]) => [sessionId, progress.assignedKeyRevision],
        ),
      );
      const currentRevisions = new Map(
        rebasedRequirements.map((requirement) => [
          requirement.sessionId,
          requirement.keyRevisions.at(-1) ??
            assignedRevisions.get(requirement.sessionId) ??
            null,
        ]),
      );
      const inheritedWrapReceipts = validPeerSyncWrapReceipts(
        rebasedRequirements,
        peers,
        previousPending.wrapReceipts,
      );
      metadata.pending = {
        targetRevision: directory.revision,
        fingerprint,
        peers,
        removedDeviceIds,
        requiresRotation,
        requiredSessionIds: rebasedRequired,
        sessions: Object.fromEntries(
          rebasedRequired.map((sessionId) => [
            sessionId,
            {
              assignedKeyRevision: losesPendingRecipient
                ? null
                : (previousPending.sessions[sessionId]?.assignedKeyRevision ??
                  null),
              complete: false,
            },
          ]),
        ),
        wrapReceipts: losesPendingRecipient
          ? inheritedWrapReceipts.filter(
              (receipt) =>
                currentRevisions.get(receipt.sessionId) !== receipt.keyRevision,
            )
          : inheritedWrapReceipts,
      };
    } else {
      metadata.pending.requiredSessionIds = rebasedRequired;
      for (const sessionId of rebasedRequired) {
        metadata.pending.sessions[sessionId] ??= {
          assignedKeyRevision: null,
          complete: false,
        };
      }
      metadata.pending.wrapReceipts = validPeerSyncWrapReceipts(
        rebasedRequirements,
        peers,
        metadata.pending.wrapReceipts,
      );
    }
    for (const sessionId of rebasedRequired) {
      metadata.pending.sessions[sessionId] ??= {
        assignedKeyRevision: null,
        complete: false,
      };
    }
    return {
      disposition: "pending",
      state: metadata as PeerSyncMetadata & {
        pending: PeerSyncPendingGeneration;
      },
    };
  }
  if (directory.revision < metadata.highWaterRevision) {
    throw new Error("E2E peer-sync directory revision rolled back");
  }
  if (directory.revision === metadata.highWaterRevision) {
    if (fingerprint !== metadata.fingerprint) {
      throw new Error("E2E peer-sync directory revision equivocated");
    }
    const wrapReceipts = validPeerSyncWrapReceipts(
      requirements,
      peers,
      metadata.wrapReceipts,
    );
    if (peerSyncWrapReceiptsComplete(requirements, peers, wrapReceipts)) {
      return {
        disposition: "alreadyCommitted",
        committed: {
          revision: metadata.highWaterRevision,
          fingerprint: metadata.fingerprint,
          peers: metadata.peers.map((peer) => ({ ...peer })),
          wrapReceipts,
        },
      };
    }
    metadata.pending = {
      targetRevision: directory.revision,
      fingerprint,
      peers,
      removedDeviceIds: [],
      requiresRotation: false,
      requiredSessionIds: required,
      sessions: Object.fromEntries(
        required.map((sessionId) => [
          sessionId,
          { assignedKeyRevision: null, complete: false },
        ]),
      ),
      wrapReceipts,
    };
    return {
      disposition: "pending",
      state: metadata as PeerSyncMetadata & {
        pending: PeerSyncPendingGeneration;
      },
    };
  }
  const nextDeviceIds = new Set(peers.map((peer) => peer.deviceId));
  const removedDeviceIds =
    metadata.highWaterRevision < 0
      ? []
      : metadata.peers
          .filter((peer) => !nextDeviceIds.has(peer.deviceId))
          .map((peer) => peer.deviceId)
          .sort();
  metadata.pending = {
    targetRevision: directory.revision,
    fingerprint,
    peers,
    removedDeviceIds,
    requiresRotation: removedDeviceIds.length > 0,
    requiredSessionIds: required,
    sessions: Object.fromEntries(
      required.map((sessionId) => [
        sessionId,
        {
          assignedKeyRevision: null,
          complete: false,
        },
      ]),
    ),
    wrapReceipts: validPeerSyncWrapReceipts(
      requirements,
      peers,
      metadata.wrapReceipts,
    ),
  };
  return {
    disposition: "pending",
    state: metadata as PeerSyncMetadata & {
      pending: PeerSyncPendingGeneration;
    },
  };
}

export function canonicalPeerSyncWrapEntries(entries: readonly PeerSyncWrapEntry[]): PeerSyncWrapEntry[] {
  if (!Array.isArray(entries)) throw new Error("E2E peer-sync wrap batch is malformed");
  return entries.map(entry => {
    if (typeof entry?.sessionId !== "string" || !entry.sessionId.trim() || !Number.isSafeInteger(entry.keyRevision)
      || entry.keyRevision <= 0 || !Array.isArray(entry.recipients) || entry.recipients.length === 0)
      throw new Error("E2E peer-sync wrap batch is malformed");
    return { sessionId: entry.sessionId, keyRevision: entry.keyRevision, recipients: canonicalPeerSyncPeers(entry.recipients) };
  });
}

/** Validate the entire upload receipt batch against freshly loaded durable
 * keys and the generation observed by this store before mutating anything.
 * The caller owns the catalog lock and trusted atomic commit. */
export function recordPeerSyncWrapsState(
  metadata: PeerSyncMetadata | null | undefined,
  targetRevision: number,
  entries: readonly PeerSyncWrapEntry[],
  requirements: readonly PeerSyncSessionRequirement[],
  observed?: { fingerprint: string; requiredSessionIds: string[] },
): void {
  const batch = canonicalPeerSyncWrapEntries(entries);
  const pending = metadata?.pending;
  const generation = pending ?? metadata;
  if (!metadata || !observed || (pending ? pending.targetRevision !== targetRevision : metadata.highWaterRevision !== targetRevision)
    || generation?.fingerprint !== observed.fingerprint)
    throw new Error("E2E peer-sync generation is unavailable");
  const observedIds = new Set(observed.requiredSessionIds);
  const requiredIds = new Set(pending?.requiredSessionIds ?? observed.requiredSessionIds);
  const revisions = new Map(canonicalSessionRequirements(requirements).map(row => [row.sessionId, new Set(row.keyRevisions)]));
  const peers = new Map(generation.peers.map(peer => [peer.deviceId, peer.publicKey]));
  const additions: PeerSyncWrapReceipt[] = [];
  for (const entry of batch) {
    if (!observedIds.has(entry.sessionId) || !requiredIds.has(entry.sessionId) || (pending && !Object.hasOwn(pending.sessions, entry.sessionId)))
      throw new Error("E2E peer-sync session is not required");
    if (!revisions.get(entry.sessionId)?.has(entry.keyRevision)) throw new Error("E2E peer-sync wrapped CEK is missing");
    for (const peer of entry.recipients) {
      if (peers.get(peer.deviceId) !== peer.publicKey) throw new Error("E2E peer-sync wrap recipients are unavailable");
      additions.push({ sessionId: entry.sessionId, keyRevision: entry.keyRevision, deviceId: peer.deviceId,
        publicKeyFingerprint: peerSyncPublicKeyFingerprint(peer.publicKey) });
    }
  }
  // A concurrent commit permits only an already-durable idempotent receipt;
  // it cannot turn a formerly observed generation into a new upload grant.
  if (!pending) {
    const recorded = new Set(metadata.wrapReceipts.map(peerSyncReceiptKey));
    if (additions.some(receipt => !recorded.has(peerSyncReceiptKey(receipt)))) throw new Error("E2E peer-sync generation is unavailable");
    return;
  }
  const merged = mergePeerSyncWrapReceipts(pending.wrapReceipts, additions);
  pending.wrapReceipts = merged;
}

/** Validate the complete durable key/wrap set before marking any member of a
 * batch complete. Persistence owns the lock and atomic catalog commit. */
export function completePeerSyncSessionsState(
  metadata: PeerSyncMetadata | null | undefined,
  targetRevision: number,
  requirements: readonly PeerSyncSessionRequirement[],
  observed?: { fingerprint: string; requiredSessionIds: string[] },
): void {
  const required = canonicalSessionRequirements(requirements);
  const pending = metadata?.pending;
  if (pending?.targetRevision === targetRevision) {
    for (const { sessionId, keyRevisions } of required) {
      const progress = pending.sessions[sessionId];
      if (!progress) throw new Error("E2E peer-sync session is not required");
      if (pending.requiresRotation && (progress.assignedKeyRevision === null || !keyRevisions.includes(progress.assignedKeyRevision)))
        throw new Error("E2E peer-sync generation is incomplete");
    }
    if (!peerSyncWrapReceiptsComplete(required, pending.peers, pending.wrapReceipts))
      throw new Error("E2E peer-sync generation is incomplete");
    for (const { sessionId } of required) pending.sessions[sessionId]!.complete = true;
    return;
  }
  if (!metadata || metadata.highWaterRevision !== targetRevision || metadata.fingerprint !== observed?.fingerprint)
    throw new Error("E2E peer-sync generation is unavailable");
  const observedIds = new Set(observed.requiredSessionIds);
  if (required.some(({ sessionId }) => !observedIds.has(sessionId)))
    throw new Error("E2E peer-sync session is not required");
  if (!peerSyncWrapReceiptsComplete(required, metadata.peers, metadata.wrapReceipts))
    throw new Error("E2E peer-sync generation is incomplete");
}

export type SessionKeyPersistence = {
  /** Atomically retain trusted revision floors while removing dormant CEKs. */
  pruneSessions?(accountScope: string, engine: SessionKeyEngine, sessionIds: readonly string[]): void;
  /** Atomically prepare missing keys at or above their trusted revision floor.
   * Return only after durable commit; an existing lower revision is an error. */
  prepareSessions?(
    accountScope: string,
    engine: SessionKeyEngine,
    requests: readonly { sessionId: string; minRevision: number }[],
  ): Array<{ sessionId: string; keyRevision: number; cek: Buffer }>;
  /** Fresh, account/engine-scoped snapshot; no durable mutation or shared cache. */
  loadSessions?(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionIds: readonly string[],
  ): Array<{
    sessionId: string;
    currentRevision: number;
    revisions: Array<{ keyRevision: number; cek: Buffer }>;
  }>;
  load(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
  ): Buffer | null;
  save(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
    cek: Buffer,
  ): void;
  currentRevision(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ): number;
  rotate(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ): { keyRevision: number; cek: Buffer };
  removeSession?(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ): void;
  /** Batch removal (one durable write) for bounded key retention. */
  removeSessions?(
    accountScope: string,
    engine: SessionKeyEngine,
    sessionIds: readonly string[],
  ): void;
  /** Atomically reserves a crash-safe sender-sequence range. */
  reserveOutboundSequenceRange(
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
    count: number,
  ): { start: number; end: number };
  /** Atomically advances the authenticated sender high-water mark. */
  claimInboundSequence(
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
    sequence: number,
  ): boolean;
  /**
   * Window-aware claim used by persistent stores. Implementations may reserve
   * a crash-safe block and return a higher minimum after restart.
   */
  claimInboundSequenceWithMinimum?(
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
    sequence: number,
  ): InboundSequenceClaim;
  /** Loads the trusted high-water so a restarted process can reject replay in memory. */
  loadInboundSequenceHighWater?(
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
  ): number;
  sequencePersistenceCapability?(): SequencePersistenceCapability;
  removeAccount(accountScope: string): void;
  listSessionIds?(accountScope: string, engine: SessionKeyEngine): string[];
  loadPeerSyncMetadata?(
    accountScope: string,
    engine: SessionKeyEngine,
  ): PeerSyncMetadata | null;
  beginPeerSyncGeneration?(
    accountScope: string,
    engine: SessionKeyEngine,
    directory: { revision: number; peers: PeerSyncPeer[] },
    requiredSessionIds: string[],
  ): PeerSyncBeginResult;
  ensurePeerSyncRotations?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionIds: readonly string[],
  ): { sessionId: string; keyRevision: number; cek: Buffer }[];
  ensurePeerSyncRotation?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionId: string,
  ): { keyRevision: number; cek: Buffer };
  recordPeerSyncWrap?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionId: string,
    keyRevision: number,
    recipients: PeerSyncPeer[],
  ): void;
  /** Optional atomic receipt batch after all uploads succeed; used by selfhost.
   * Return only after a fresh, observed-generation-bound durable commit. */
  recordPeerSyncWraps?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    entries: readonly PeerSyncWrapEntry[],
  ): void;
  completePeerSyncSession?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionId: string,
  ): void;
  /** Optional atomic completion of a fully wrapped batch; used by selfhost. */
  completePeerSyncSessions?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionIds: readonly string[],
  ): void;
  commitPeerSyncGeneration?(
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
  ): void;
};

export type SessionKeyStoreOptions = {
  accountScope?: string | null;
  engine?: SessionKeyEngine;
  persistence?: SessionKeyPersistence;
};

export function memorySessionKeyPersistence(): SessionKeyPersistence {
  const values = new Map<string, Buffer>();
  const revisions = new Map<string, number>();
  // In-memory fixtures follow the same floor semantics, without claiming
  // restart durability or a trusted storage anchor.
  const revisionFloors = new Map<string, number>();
  const peerSync = new Map<string, PeerSyncMetadata>();
  const observedGenerations = new Map<
    string,
    { fingerprint: string; requiredSessionIds: string[] }
  >();
  const outboundSequences = new Map<string, number>();
  const inboundHighWater = new Map<string, number>();
  const sequenceKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
  ) => JSON.stringify([accountScope, engine, senderDeviceId]);
  const peerSyncKey = (accountScope: string, engine: SessionKeyEngine) =>
    JSON.stringify([accountScope, engine]);
  const sessionKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ) => JSON.stringify([accountScope, engine, sessionId]);
  const revisionKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
  ) => JSON.stringify([accountScope, engine, sessionId, keyRevision]);
  const observedGenerationKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
  ) => JSON.stringify([accountScope, engine, targetRevision]);
  const save = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
    cek: Buffer,
  ) => {
    const key = sessionKey(accountScope, engine, sessionId);
    if (!Number.isSafeInteger(keyRevision) || keyRevision <= (revisionFloors.get(key) ?? 0))
      throw new Error("E2E session key revision conflicts with floor");
    values.set(
      revisionKey(accountScope, engine, sessionId, keyRevision),
      Buffer.from(cek),
    );
    revisions.set(key, Math.max(revisions.get(key) ?? 0, keyRevision));
  };
  const storedRevisions = (accountScope: string, engine: SessionKeyEngine, sessionId: string) =>
    Array.from(values.entries()).flatMap(([key, cek]) => {
      const [scope, storedEngine, id, keyRevision] = JSON.parse(key) as [string, SessionKeyEngine, string, number];
      return scope === accountScope && storedEngine === engine && id === sessionId
        ? [{ keyRevision, cek: Buffer.from(cek) }] : [];
    }).sort((left, right) => left.keyRevision - right.keyRevision);
  const pendingProgress = (
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionId: string,
  ) => {
    const metadata = peerSync.get(peerSyncKey(accountScope, engine));
    const pending = metadata?.pending;
    if (!metadata || !pending || pending.targetRevision !== targetRevision) {
      throw new Error("E2E peer-sync generation is unavailable");
    }
    const progress = pending.sessions[sessionId];
    if (!progress) throw new Error("E2E peer-sync session is not required");
    return { metadata, pending, progress };
  };
  const sessionRequirements = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionIds: readonly string[],
  ): PeerSyncSessionRequirement[] =>
    canonicalSessionIds(sessionIds).map(sessionId => ({
      sessionId, keyRevisions: storedRevisions(accountScope, engine, sessionId).map(row => row.keyRevision),
    }));
  return {
    prepareSessions: (accountScope, engine, requests) => {
      const minimums = new Map<string, number>();
      for (const request of requests) {
        if (!request || typeof request.sessionId !== "string" || !request.sessionId.trim() || !Number.isSafeInteger(request.minRevision) || request.minRevision <= 0)
          throw new Error("E2E session key batch is malformed");
        const minimum = Math.max(request.minRevision, (revisionFloors.get(sessionKey(accountScope, engine, request.sessionId)) ?? 0) + 1);
        if (!Number.isSafeInteger(minimum)) throw new Error("E2E session key revision exhausted");
        minimums.set(request.sessionId, Math.max(minimums.get(request.sessionId) ?? 0, minimum));
      }
      const prepared = Array.from(minimums, ([sessionId, minimum]) => {
        const current = revisions.get(sessionKey(accountScope, engine, sessionId)) ?? 0;
        const cek = current ? values.get(revisionKey(accountScope, engine, sessionId, current)) : undefined;
        if (current && (current < minimum || !cek)) throw new Error("E2E session key batch conflicts with existing key");
        return { sessionId, keyRevision: current || minimum, cek: cek ? Buffer.from(cek) : generateCEK() };
      });
      for (const row of prepared) save(accountScope, engine, row.sessionId, row.keyRevision, row.cek);
      return prepared;
    },
    pruneSessions: (accountScope, engine, sessionIds) => {
      for (const sessionId of new Set(sessionIds)) {
        const key = sessionKey(accountScope, engine, sessionId);
        const floor = Math.max(revisionFloors.get(key) ?? 0, revisions.get(key) ?? 0);
        if (floor > 0) revisionFloors.set(key, floor);
        for (const row of storedRevisions(accountScope, engine, sessionId)) values.delete(revisionKey(accountScope, engine, sessionId, row.keyRevision));
        revisions.delete(key);
      }
    },
    loadSessions: (accountScope, engine, sessionIds) => Array.from(new Set(sessionIds), sessionId => ({
      sessionId, currentRevision: revisions.get(sessionKey(accountScope, engine, sessionId)) ?? 0,
      revisions: storedRevisions(accountScope, engine, sessionId),
    })),
    load: (accountScope, engine, sessionId, keyRevision) => {
      const value = values.get(
        revisionKey(accountScope, engine, sessionId, keyRevision),
      );
      return value ? Buffer.from(value) : null;
    },
    save,
    currentRevision: (accountScope, engine, sessionId) =>
      revisions.get(sessionKey(accountScope, engine, sessionId)) ?? 0,
    rotate: (accountScope, engine, sessionId) => {
      const keyRevision =
        Math.max(revisions.get(sessionKey(accountScope, engine, sessionId)) ?? 0,
          revisionFloors.get(sessionKey(accountScope, engine, sessionId)) ?? 0) + 1;
      const cek = generateCEK();
      save(accountScope, engine, sessionId, keyRevision, cek);
      return { keyRevision, cek: Buffer.from(cek) };
    },
    removeSession: (accountScope, engine, sessionId) => {
      const prefix = JSON.stringify([accountScope, engine, sessionId]).slice(
        0,
        -1,
      );
      for (const key of values.keys()) {
        if (key.startsWith(prefix)) values.delete(key);
      }
      revisions.delete(sessionKey(accountScope, engine, sessionId));
    },
    reserveOutboundSequenceRange: (
      accountScope,
      engine,
      senderDeviceId,
      count,
    ) => {
      if (!Number.isSafeInteger(count) || count <= 0) {
        throw new Error("E2E sender sequence reservation is malformed");
      }
      const key = sequenceKey(accountScope, engine, senderDeviceId);
      const start = (outboundSequences.get(key) ?? 0) + 1;
      const end = start + count - 1;
      if (!Number.isSafeInteger(end))
        throw new Error("E2E sender sequence exhausted");
      outboundSequences.set(key, end);
      return { start, end };
    },
    claimInboundSequence: (accountScope, engine, senderDeviceId, sequence) => {
      if (!Number.isSafeInteger(sequence) || sequence <= 0) return false;
      const key = sequenceKey(accountScope, engine, senderDeviceId);
      const current = inboundHighWater.get(key) ?? 0;
      if (sequence <= current) return false;
      inboundHighWater.set(key, sequence);
      return true;
    },
    loadInboundSequenceHighWater: (accountScope, engine, senderDeviceId) =>
      inboundHighWater.get(sequenceKey(accountScope, engine, senderDeviceId)) ??
      0,
    listSessionIds: (accountScope, engine) =>
      Array.from(revisions.keys())
        .filter((key) => {
          const [storedAccount, storedEngine] = JSON.parse(key) as [
            string,
            SessionKeyEngine,
          ];
          return storedAccount === accountScope && storedEngine === engine;
        })
        .map(
          (key) => (JSON.parse(key) as [string, SessionKeyEngine, string])[2],
        )
        .sort(),
    loadPeerSyncMetadata: (accountScope, engine) => {
      const metadata = peerSync.get(peerSyncKey(accountScope, engine));
      return metadata ? clonePeerSyncMetadata(metadata) : null;
    },
    beginPeerSyncGeneration: (
      accountScope,
      engine,
      directory,
      requiredSessionIds,
    ) => {
      const key = peerSyncKey(accountScope, engine);
      const result = beginPeerSyncGenerationState(
        peerSync.get(key) ?? null,
        directory,
        sessionRequirements(accountScope, engine, requiredSessionIds),
      );
      if (result.disposition === "pending") {
        peerSync.set(key, clonePeerSyncMetadata(result.state));
      }
      observedGenerations.set(
        observedGenerationKey(accountScope, engine, directory.revision),
        {
          fingerprint:
            result.disposition === "pending"
              ? result.state.pending.fingerprint
              : result.committed.fingerprint,
          requiredSessionIds:
            result.disposition === "pending"
              ? [...result.state.pending.requiredSessionIds]
              : canonicalSessionIds(requiredSessionIds),
        },
      );
      return result;
    },
    ensurePeerSyncRotation: (
      accountScope,
      engine,
      targetRevision,
      sessionId,
    ) => {
      const { progress } = pendingProgress(
        accountScope,
        engine,
        targetRevision,
        sessionId,
      );
      if (progress.assignedKeyRevision !== null) {
        const cek = values.get(
          revisionKey(
            accountScope,
            engine,
            sessionId,
            progress.assignedKeyRevision,
          ),
        );
        if (!cek) throw new Error("E2E peer-sync assigned CEK is missing");
        return {
          keyRevision: progress.assignedKeyRevision,
          cek: Buffer.from(cek),
        };
      }
      const keyRevision =
        (revisions.get(sessionKey(accountScope, engine, sessionId)) ?? 0) + 1;
      const cek = generateCEK();
      save(accountScope, engine, sessionId, keyRevision, cek);
      progress.assignedKeyRevision = keyRevision;
      return { keyRevision, cek: Buffer.from(cek) };
    },
    recordPeerSyncWrap: (
      accountScope,
      engine,
      targetRevision,
      sessionId,
      keyRevision,
      recipients,
    ) => {
      if (
        !values.has(revisionKey(accountScope, engine, sessionId, keyRevision))
      ) {
        throw new Error("E2E peer-sync wrapped CEK is missing");
      }
      const canonicalRecipients = canonicalPeerSyncPeers(recipients);
      const metadata = peerSync.get(peerSyncKey(accountScope, engine));
      const pending = metadata?.pending;
      if (!metadata || !pending || pending.targetRevision !== targetRevision) {
        const observed = observedGenerations.get(
          observedGenerationKey(accountScope, engine, targetRevision),
        );
        if (
          !metadata ||
          metadata.highWaterRevision !== targetRevision ||
          metadata.fingerprint !== observed?.fingerprint
        ) {
          throw new Error("E2E peer-sync generation is unavailable");
        }
        const committedPeerKeys = new Map(
          metadata.peers.map((peer) => [peer.deviceId, peer.publicKey]),
        );
        if (
          canonicalRecipients.some(
            (peer) => committedPeerKeys.get(peer.deviceId) !== peer.publicKey,
          )
        ) {
          throw new Error("E2E peer-sync wrap recipients are unavailable");
        }
        const recorded = new Set(metadata.wrapReceipts.map(peerSyncReceiptKey));
        if (
          canonicalRecipients.every((peer) =>
            recorded.has(
              peerSyncReceiptKey({
                sessionId,
                keyRevision,
                deviceId: peer.deviceId,
                publicKeyFingerprint: peerSyncPublicKeyFingerprint(
                  peer.publicKey,
                ),
              }),
            ),
          )
        ) {
          return;
        }
        throw new Error("E2E peer-sync generation is unavailable");
      }
      if (!pending.sessions[sessionId]) {
        throw new Error("E2E peer-sync session is not required");
      }
      const activePeerKeys = new Map(
        pending.peers.map((peer) => [peer.deviceId, peer.publicKey]),
      );
      if (
        canonicalRecipients.some(
          (peer) => activePeerKeys.get(peer.deviceId) !== peer.publicKey,
        )
      ) {
        throw new Error("E2E peer-sync wrap recipients are unavailable");
      }
      pending.wrapReceipts = mergePeerSyncWrapReceipts(
        pending.wrapReceipts,
        canonicalRecipients.map((peer) => ({
          sessionId,
          keyRevision,
          deviceId: peer.deviceId,
          publicKeyFingerprint: peerSyncPublicKeyFingerprint(peer.publicKey),
        })),
      );
    },
    recordPeerSyncWraps: (accountScope, engine, targetRevision, entries) => {
      const batch = canonicalPeerSyncWrapEntries(entries);
      if (batch.length === 0) return;
      recordPeerSyncWrapsState(peerSync.get(peerSyncKey(accountScope, engine)), targetRevision, batch,
        sessionRequirements(accountScope, engine, batch.map(entry => entry.sessionId)),
        observedGenerations.get(observedGenerationKey(accountScope, engine, targetRevision)));
    },
    completePeerSyncSessions: (accountScope, engine, targetRevision, sessionIds) => {
      if (sessionIds.length === 0) return;
      completePeerSyncSessionsState(
        peerSync.get(peerSyncKey(accountScope, engine)), targetRevision,
        sessionRequirements(accountScope, engine, sessionIds),
        observedGenerations.get(observedGenerationKey(accountScope, engine, targetRevision)),
      );
    },
    completePeerSyncSession: (
      accountScope,
      engine,
      targetRevision,
      sessionId,
    ) => {
      const metadata = peerSync.get(peerSyncKey(accountScope, engine));
      const pending = metadata?.pending;
      if (pending?.targetRevision === targetRevision) {
        const progress = pending.sessions[sessionId];
        if (!progress) throw new Error("E2E peer-sync session is not required");
        progress.complete = true;
        return;
      }
      const observed = observedGenerations.get(
        observedGenerationKey(accountScope, engine, targetRevision),
      );
      if (
        !metadata ||
        metadata.highWaterRevision !== targetRevision ||
        metadata.fingerprint !== observed?.fingerprint
      ) {
        throw new Error("E2E peer-sync generation is unavailable");
      }
      if (!observed.requiredSessionIds.includes(sessionId)) {
        throw new Error("E2E peer-sync session is not required");
      }
      if (
        !peerSyncWrapReceiptsComplete(
          sessionRequirements(accountScope, engine, [sessionId]),
          metadata.peers,
          metadata.wrapReceipts,
        )
      ) {
        throw new Error("E2E peer-sync generation is incomplete");
      }
    },
    commitPeerSyncGeneration: (accountScope, engine, targetRevision) => {
      const key = peerSyncKey(accountScope, engine);
      const metadata = peerSync.get(key);
      const pending = metadata?.pending;
      if (!metadata || !pending || pending.targetRevision !== targetRevision) {
        const observed = observedGenerations.get(
          observedGenerationKey(accountScope, engine, targetRevision),
        );
        if (
          !metadata ||
          metadata.highWaterRevision !== targetRevision ||
          metadata.fingerprint !== observed?.fingerprint
        ) {
          throw new Error("E2E peer-sync generation is unavailable");
        }
        if (
          !peerSyncWrapReceiptsComplete(
            sessionRequirements(
              accountScope,
              engine,
              observed.requiredSessionIds,
            ),
            metadata.peers,
            metadata.wrapReceipts,
          )
        ) {
          throw new Error("E2E peer-sync generation is incomplete");
        }
        return;
      }
      if (
        pending.requiredSessionIds.some(
          (sessionId) => !pending.sessions[sessionId]?.complete,
        )
      ) {
        throw new Error("E2E peer-sync generation is incomplete");
      }
      const requirements = sessionRequirements(
        accountScope,
        engine,
        pending.requiredSessionIds,
      );
      if (
        !peerSyncWrapReceiptsComplete(
          requirements,
          pending.peers,
          pending.wrapReceipts,
        )
      ) {
        throw new Error("E2E peer-sync generation is incomplete");
      }
      metadata.highWaterRevision = pending.targetRevision;
      metadata.fingerprint = pending.fingerprint;
      metadata.peers = pending.peers.map((peer) => ({ ...peer }));
      metadata.wrapReceipts = validPeerSyncWrapReceipts(
        requirements,
        pending.peers,
        pending.wrapReceipts,
      );
      metadata.pending = null;
    },
    removeAccount: (accountScope) => {
      for (const key of values.keys()) {
        const [storedAccount] = JSON.parse(key) as [string];
        if (storedAccount === accountScope) values.delete(key);
      }
      for (const key of revisions.keys()) {
        const [storedAccount] = JSON.parse(key) as [string];
        if (storedAccount === accountScope) revisions.delete(key);
      }
      for (const key of peerSync.keys()) {
        const [storedAccount] = JSON.parse(key) as [string];
        if (storedAccount === accountScope) peerSync.delete(key);
      }
      for (const key of outboundSequences.keys()) {
        const [storedAccount] = JSON.parse(key) as [string];
        if (storedAccount === accountScope) outboundSequences.delete(key);
      }
      for (const key of inboundHighWater.keys()) {
        const [storedAccount] = JSON.parse(key) as [string];
        if (storedAccount === accountScope) inboundHighWater.delete(key);
      }
    },
  };
}

function identitySessionKeyPersistence(
  identityStore: IdentityStore,
): SessionKeyPersistence {
  const revisions = new Map<string, number>();
  const outboundSequences = new Map<string, number>();
  const inboundHighWater = new Map<string, number>();
  const sequenceKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
  ) => JSON.stringify([accountScope, engine, senderDeviceId]);
  const sessionKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ) => JSON.stringify([accountScope, engine, sessionId]);
  const decode = (
    encoded: string | null,
  ): { keyRevision: number; cek: Buffer } | null => {
    if (!encoded) return null;
    const versioned = /^e2e:v2:(\d+):(.+)$/.exec(encoded);
    const keyRevision = versioned ? Number(versioned[1]) : 1;
    const cek = Buffer.from(versioned?.[2] ?? encoded, "base64");
    return Number.isSafeInteger(keyRevision) &&
      keyRevision > 0 &&
      cek.length === 32
      ? { keyRevision, cek }
      : null;
  };
  const read = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ) => {
    const decoded = decode(identityStore.loadCek?.(sessionId) ?? null);
    if (decoded) {
      revisions.set(
        sessionKey(accountScope, engine, sessionId),
        decoded.keyRevision,
      );
    }
    return decoded;
  };
  const save = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
    cek: Buffer,
  ) => {
    const encoded = cek.toString("base64");
    identityStore.saveCek?.(
      sessionId,
      keyRevision === 1 ? encoded : `e2e:v2:${keyRevision}:${encoded}`,
    );
    revisions.set(sessionKey(accountScope, engine, sessionId), keyRevision);
  };
  return {
    load: (accountScope, engine, sessionId, keyRevision) => {
      const stored = read(accountScope, engine, sessionId);
      return stored?.keyRevision === keyRevision
        ? Buffer.from(stored.cek)
        : null;
    },
    save,
    currentRevision: (accountScope, engine, sessionId) =>
      revisions.get(sessionKey(accountScope, engine, sessionId)) ??
      read(accountScope, engine, sessionId)?.keyRevision ??
      0,
    rotate: (accountScope, engine, sessionId) => {
      const current =
        revisions.get(sessionKey(accountScope, engine, sessionId)) ??
        read(accountScope, engine, sessionId)?.keyRevision ??
        0;
      const keyRevision = current + 1;
      const cek = generateCEK();
      save(accountScope, engine, sessionId, keyRevision, cek);
      return { keyRevision, cek: Buffer.from(cek) };
    },
    removeSession: (accountScope, engine, sessionId) => {
      identityStore.deleteCek?.(sessionId);
      revisions.delete(sessionKey(accountScope, engine, sessionId));
    },
    reserveOutboundSequenceRange: (
      accountScope,
      engine,
      senderDeviceId,
      count,
    ) => {
      if (!Number.isSafeInteger(count) || count <= 0) {
        throw new Error("E2E sender sequence reservation is malformed");
      }
      const key = sequenceKey(accountScope, engine, senderDeviceId);
      const start = (outboundSequences.get(key) ?? 0) + 1;
      const end = start + count - 1;
      if (!Number.isSafeInteger(end)) {
        throw new Error("E2E sender sequence exhausted");
      }
      outboundSequences.set(key, end);
      return { start, end };
    },
    claimInboundSequence: (accountScope, engine, senderDeviceId, sequence) => {
      if (!Number.isSafeInteger(sequence) || sequence <= 0) return false;
      const key = sequenceKey(accountScope, engine, senderDeviceId);
      const current = inboundHighWater.get(key) ?? 0;
      if (sequence <= current) return false;
      inboundHighWater.set(key, sequence);
      return true;
    },
    removeAccount: () => {
      // Legacy identity storage has no account index. Production uses the
      // account-scoped Keychain persistence instead.
    },
  };
}

export class SessionKeyStore {
  // Loaded on first use, never in the constructor: a bridge with E2E off must
  // not create or read the identity item. A failed load (E2EStorageError) is
  // never cached, so a later operation retries, e.g. after Keychain unlock.
  #identity: DeviceKeyPair | null = null;
  private ceks = new Map<string, Buffer>();
  private currentRevisions = new Map<string, number>();
  private persistence: SessionKeyPersistence;
  private accountScope: string | null;
  private engine: SessionKeyEngine;
  private outboundSequenceRanges = new Map<
    string,
    { next: number; end: number }
  >();
  private inboundSequenceHighWater = new Map<string, number>();
  private inboundMinimumNext = new Map<string, number>();

  constructor(
    private idStore: IdentityStore,
    options: SessionKeyStoreOptions = {},
  ) {
    this.persistence =
      options.persistence ?? identitySessionKeyPersistence(idStore);
    this.accountScope =
      options.accountScope === undefined
        ? "legacy-local"
        : options.accountScope;
    this.engine = options.engine ?? "cc";
  }

  // Throws E2EStorageError when the stored identity is sealed but unreadable.
  get #loadedIdentity(): DeviceKeyPair {
    if (this.#identity) return this.#identity;
    let loaded: DeviceKeyPair | null;
    try {
      loaded = this.idStore.load();
    } catch (error) {
      if (error instanceof E2EStorageError) logStorageEventOnce(error.code);
      throw error;
    }
    if (loaded) {
      this.#identity = loaded;
      return loaded;
    }
    const kp = generateDeviceKeyPair();
    this.idStore.save(kp);
    this.#identity = kp;
    return kp;
  }

  // Persisted sequence state is bound to the identity (the trusted marker), so
  // the identity must exist before the first sequence write, as it did when it
  // was created eagerly.
  #ensureIdentity(): void {
    void this.#loadedIdentity;
  }

  /** The device identity, loaded or created on first use. Other durable state
   *  keyed by it (the Cursor operation journal) must read it through here so
   *  it is never created behind this store's back. May throw E2EStorageError. */
  deviceIdentity(): DeviceKeyPair {
    return this.#loadedIdentity;
  }

  /** May throw E2EStorageError (identity storage unavailable or corrupt). */
  publicKeyB64(): string {
    return this.#loadedIdentity.publicKeyB64;
  }

  sequencePersistenceCapability(): SequencePersistenceCapability | null {
    return this.persistence.sequencePersistenceCapability?.() ?? null;
  }

  /** Read the trusted reservation boundary, never a rollbackable fast-window
   * cache. Returning the whole reserved tail is conservative even while this
   * process is alive. Recovery never lowers or writes replay authority. */
  sequenceRecoveryFloor(senderDeviceId: string): number {
    if (!senderDeviceId || !this.persistence.loadInboundSequenceHighWater)
      throw new Error("E2E sequence recovery authority unavailable");
    const { accountScope, engine } = this.#context();
    this.#ensureIdentity();
    const highWater = this.persistence.loadInboundSequenceHighWater(accountScope, engine, senderDeviceId);
    if (!Number.isSafeInteger(highWater) || highWater < 0 || highWater >= Number.MAX_SAFE_INTEGER - 1_024)
      throw new Error("E2E sender sequence exhausted");
    return highWater + 1;
  }

  sequenceRecoveryDirectory(): { accountScope: string; engine: SessionKeyEngine; peerRevision: number; peers: PeerSyncPeer[] } | null {
    const { accountScope, engine } = this.#context();
    const metadata = this.persistence.loadPeerSyncMetadata?.(accountScope, engine);
    if (!metadata || metadata.pending) return null;
    return { accountScope, engine, peerRevision: metadata.highWaterRevision, peers: metadata.peers.map(peer => ({ ...peer })) };
  }

  nextOutboundSequence(senderDeviceId: string): number {
    if (!senderDeviceId) throw new Error("E2E sender device is unavailable");
    const { accountScope, engine } = this.#context();
    const key = JSON.stringify([accountScope, engine, senderDeviceId]);
    const cached = this.outboundSequenceRanges.get(key);
    if (cached && cached.next <= cached.end) {
      const sequence = cached.next;
      cached.next += 1;
      return sequence;
    }
    // Persist the range end before using its first number. A crash may leave a
    // gap, but a restarted process reserves after the persisted end and can
    // never reuse a sequence. Range allocation avoids a disk/Keychain write on
    // every streaming delta.
    this.#ensureIdentity();
    const reserved = this.persistence.reserveOutboundSequenceRange(
      accountScope,
      engine,
      senderDeviceId,
      1_024,
    );
    this.outboundSequenceRanges.set(key, {
      next: reserved.start + 1,
      end: reserved.end,
    });
    return reserved.start;
  }

  claimInboundSequenceWithMinimum(
    senderDeviceId: string,
    sequence: number,
  ): InboundSequenceClaim {
    if (!senderDeviceId) return { accepted: false, minimumNextSequence: 1 };
    const { accountScope, engine } = this.#context();
    const key = JSON.stringify([accountScope, engine, senderDeviceId]);
    const cachedMinimum = this.inboundMinimumNext.get(key) ?? 1;
    const cachedHighWater = this.inboundSequenceHighWater.get(key) ?? 0;
    if (
      !Number.isSafeInteger(sequence) ||
      sequence <= 0 ||
      sequence < cachedMinimum ||
      sequence <= cachedHighWater
    ) {
      return { accepted: false, minimumNextSequence: cachedMinimum };
    }
    this.#ensureIdentity();

    if (this.persistence.claimInboundSequenceWithMinimum) {
      const result = this.persistence.claimInboundSequenceWithMinimum(
        accountScope,
        engine,
        senderDeviceId,
        sequence,
      );
      this.inboundMinimumNext.set(key, result.minimumNextSequence);
      if (result.accepted) this.inboundSequenceHighWater.set(key, sequence);
      return result;
    }

    if (!this.inboundSequenceHighWater.has(key)) {
      const persisted =
        this.persistence.loadInboundSequenceHighWater?.(
          accountScope,
          engine,
          senderDeviceId,
        ) ?? 0;
      this.inboundSequenceHighWater.set(key, persisted);
      this.inboundMinimumNext.set(key, persisted + 1);
    }
    if (sequence <= this.inboundSequenceHighWater.get(key)!) {
      return {
        accepted: false,
        minimumNextSequence: this.inboundMinimumNext.get(key)!,
      };
    }
    const accepted = this.persistence.claimInboundSequence(
      accountScope,
      engine,
      senderDeviceId,
      sequence,
    );
    if (accepted) {
      this.inboundSequenceHighWater.set(key, sequence);
      this.inboundMinimumNext.set(key, sequence + 1);
    } else if (this.persistence.loadInboundSequenceHighWater) {
      const persisted = this.persistence.loadInboundSequenceHighWater(
        accountScope,
        engine,
        senderDeviceId,
      );
      this.inboundSequenceHighWater.set(key, persisted);
      this.inboundMinimumNext.set(key, persisted + 1);
    }
    return {
      accepted,
      minimumNextSequence: this.inboundMinimumNext.get(key)!,
    };
  }

  claimInboundSequence(senderDeviceId: string, sequence: number): boolean {
    return this.claimInboundSequenceWithMinimum(senderDeviceId, sequence)
      .accepted;
  }

  setContext(accountScope: string, engine: SessionKeyEngine): void {
    if (!accountScope) throw new Error("missing E2E account scope");
    this.accountScope = accountScope;
    this.engine = engine;
  }

  clearContext(): void {
    this.accountScope = null;
  }

  #context(): { accountScope: string; engine: SessionKeyEngine } {
    if (!this.accountScope) {
      throw new Error("E2E account scope is unavailable");
    }
    return { accountScope: this.accountScope, engine: this.engine };
  }

  #cacheKey(sessionId: string, keyRevision: number): string {
    const { accountScope, engine } = this.#context();
    return JSON.stringify([accountScope, engine, sessionId, keyRevision]);
  }

  #sessionCacheKey(sessionId: string): string {
    const { accountScope, engine } = this.#context();
    return JSON.stringify([accountScope, engine, sessionId]);
  }

  currentRevision(sessionId: string): number {
    const { accountScope, engine } = this.#context();
    const cacheKey = this.#sessionCacheKey(sessionId);
    const cached = this.currentRevisions.get(cacheKey);
    if (cached !== undefined) return cached;
    const persisted = this.persistence.currentRevision(
      accountScope,
      engine,
      sessionId,
    );
    this.currentRevisions.set(cacheKey, persisted);
    return persisted;
  }

  /** Prime one sync attempt from a single durable read when supported. Refresh
   * even warm entries: another process may have rotated or pruned the keys. */
  refreshPersistedSessions(sessionIds: readonly string[]): boolean {
    if (!this.persistence.loadSessions) return false;
    const { accountScope, engine } = this.#context();
    const records = this.persistence.loadSessions(accountScope, engine, sessionIds);
    const expected = new Set(sessionIds);
    if (!Array.isArray(records) || records.length !== expected.size)
      throw new Error("E2E persisted session key snapshot is incomplete");
    for (const record of records) {
      if (!record || !expected.delete(record.sessionId) || !Number.isSafeInteger(record.currentRevision) || record.currentRevision < 0 || !Array.isArray(record.revisions))
        throw new Error("E2E persisted session key snapshot is incomplete");
      const seen = new Set<number>();
      for (const row of record.revisions) {
        if (!row || !Number.isSafeInteger(row.keyRevision) || row.keyRevision <= 0 || row.keyRevision > record.currentRevision ||
            seen.has(row.keyRevision) || !Buffer.isBuffer(row.cek) || row.cek.length !== 32)
          throw new Error("E2E persisted session key snapshot is incomplete");
        seen.add(row.keyRevision);
      }
      if (record.currentRevision > 0 && !seen.has(record.currentRevision))
        throw new Error("E2E persisted session key snapshot is incomplete");
    }
    const refreshed = new Set(records.map(record => this.#sessionCacheKey(record.sessionId)));
    for (const key of this.ceks.keys()) {
      const [scope, keyEngine, sessionId] = JSON.parse(key) as [string, SessionKeyEngine, string, number];
      if (refreshed.has(JSON.stringify([scope, keyEngine, sessionId]))) this.ceks.delete(key);
    }
    for (const record of records) {
      const cacheKey = this.#sessionCacheKey(record.sessionId);
      this.currentRevisions.set(cacheKey, record.currentRevision);
      for (const { keyRevision, cek } of record.revisions) {
        this.ceks.set(this.#cacheKey(record.sessionId, keyRevision), Buffer.from(cek));
      }
    }
    return true;
  }

  /** Read only the actual revisions loaded in this sync attempt (plus keys
   * durably adopted afterward). Callers must first complete a full reload. */
  cachedSessionRevisions(sessionId: string): number[] {
    const { accountScope, engine } = this.#context();
    return Array.from(this.ceks.keys()).flatMap(key => {
      const [scope, storedEngine, id, revision] = JSON.parse(key) as [string, SessionKeyEngine, string, number];
      return scope === accountScope && storedEngine === engine && id === sessionId ? [revision] : [];
    }).sort((left, right) => left - right);
  }

  /** Optional cold-start transaction. No in-memory key becomes usable until
   * the complete durable result has been returned and validated. */
  prepareSessions(requests: readonly { sessionId: string; minRevision: number }[]): boolean {
    if (!this.persistence.prepareSessions) return false;
    const { accountScope, engine } = this.#context();
    const minimums = new Map<string, number>();
    for (const request of requests) {
      if (!request || typeof request.sessionId !== "string" || !request.sessionId.trim() ||
          !Number.isSafeInteger(request.minRevision) || request.minRevision <= 0) {
        throw new Error("E2E session key batch is malformed");
      }
      minimums.set(request.sessionId, Math.max(minimums.get(request.sessionId) ?? 0, request.minRevision));
    }
    if (minimums.size === 0) return true;
    const prepared = this.persistence.prepareSessions(accountScope, engine,
      Array.from(minimums, ([sessionId, minRevision]) => ({ sessionId, minRevision })));
    if (!Array.isArray(prepared) || prepared.length !== minimums.size)
      throw new Error("E2E prepared session keys are malformed");
    const seen = new Set<string>();
    for (const row of prepared) {
      const minimum = row && minimums.get(row.sessionId);
      if (!minimum || seen.has(row.sessionId) || !Number.isSafeInteger(row.keyRevision) || row.keyRevision < minimum ||
          !Buffer.isBuffer(row.cek) || row.cek.length !== 32) {
        throw new Error("E2E prepared session keys are malformed");
      }
      seen.add(row.sessionId);
    }
    for (const row of prepared) this.adoptPersistedRevision(row.sessionId, row.keyRevision, row.cek);
    return true;
  }

  cekForRevision(sessionId: string, keyRevision: number): Buffer | null {
    if (!Number.isSafeInteger(keyRevision) || keyRevision <= 0) return null;
    const cacheKey = this.#cacheKey(sessionId, keyRevision);
    const cached = this.ceks.get(cacheKey);
    if (cached) return cached;
    const { accountScope, engine } = this.#context();
    const persisted = this.persistence.load(
      accountScope,
      engine,
      sessionId,
      keyRevision,
    );
    if (!persisted) return null;
    this.ceks.set(cacheKey, Buffer.from(persisted));
    return this.ceks.get(cacheKey)!;
  }

  // Get-or-create the CEK for a session (bridge originates sessions).
  cekFor(sessionId: string): Buffer {
    const revision = this.currentRevision(sessionId);
    if (revision > 0) {
      const persisted = this.cekForRevision(sessionId, revision);
      if (persisted) return persisted;
      throw new Error(`missing persisted CEK revision ${revision}`);
    }
    return this.rotate(sessionId).cek;
  }

  hasCek(sessionId: string): boolean {
    const revision = this.currentRevision(sessionId);
    return revision > 0 && this.cekForRevision(sessionId, revision) !== null;
  }

  rotate(sessionId: string): { keyRevision: number; cek: Buffer } {
    const { accountScope, engine } = this.#context();
    const rotated = this.persistence.rotate(accountScope, engine, sessionId);
    this.currentRevisions.set(
      this.#sessionCacheKey(sessionId),
      rotated.keyRevision,
    );
    this.ceks.set(
      this.#cacheKey(sessionId, rotated.keyRevision),
      Buffer.from(rotated.cek),
    );
    return { keyRevision: rotated.keyRevision, cek: Buffer.from(rotated.cek) };
  }

  adoptPersistedRevision(
    sessionId: string,
    keyRevision: number,
    cek: Buffer,
  ): void {
    this.currentRevisions.set(this.#sessionCacheKey(sessionId), keyRevision);
    this.ceks.set(this.#cacheKey(sessionId, keyRevision), Buffer.from(cek));
  }

  // Adopt a CEK we unwrapped (e.g. a session another device originated).
  setCek(sessionId: string, cek: Buffer, keyRevision?: number): void {
    const { accountScope, engine } = this.#context();
    const revision =
      keyRevision ?? Math.max(1, this.currentRevision(sessionId));
    this.persistence.save(accountScope, engine, sessionId, revision, cek);
    this.currentRevisions.set(
      this.#sessionCacheKey(sessionId),
      Math.max(this.currentRevision(sessionId), revision),
    );
    this.ceks.set(this.#cacheKey(sessionId, revision), Buffer.from(cek));
  }

  /** Move one stable CEK from an intent-scoped provisional id to Codex's
   * canonical thread id. A caller retaining queued bootstrap frames can keep
   * the source until its normal bounded session-key retention prunes it.
   * The cloud never sees the unwrapped key. */
  rekey(fromSessionId: string, toSessionId: string, options: { retainSource?: boolean } = {}): boolean {
    if (fromSessionId === toSessionId) return this.hasCek(fromSessionId);
    const fromRevision = this.currentRevision(fromSessionId);
    if (fromRevision <= 0 || this.currentRevision(toSessionId) > 0) {
      return false;
    }
    const cek = this.cekForRevision(fromSessionId, fromRevision);
    if (!cek) return false;
    this.setCek(toSessionId, cek, fromRevision);
    if (options.retainSource) return true;
    const { accountScope, engine } = this.#context();
    this.persistence.removeSession?.(accountScope, engine, fromSessionId);
    this.currentRevisions.delete(this.#sessionCacheKey(fromSessionId));
    for (const key of this.ceks.keys()) {
      const parsed = JSON.parse(key) as [string, SessionKeyEngine, string];
      if (
        parsed[0] === accountScope &&
        parsed[1] === engine &&
        parsed[2] === fromSessionId
      ) {
        this.ceks.delete(key);
      }
    }
    return true;
  }

  /** Drop dormant sessions' keys in one durable write (bounded retention). */
  discardSessions(sessionIds: readonly string[], options: { preserveRevisionFloors?: boolean } = {}): void {
    if (sessionIds.length === 0) return;
    const { accountScope, engine } = this.#context();
    if (options.preserveRevisionFloors) {
      if (!this.persistence.pruneSessions) throw new Error("E2E trusted session key pruning is unavailable");
      this.persistence.pruneSessions(accountScope, engine, sessionIds);
    } else if (this.persistence.removeSessions) {
      this.persistence.removeSessions(accountScope, engine, sessionIds);
    } else {
      for (const id of sessionIds) this.persistence.removeSession?.(accountScope, engine, id);
    }
    const dropped = new Set(sessionIds);
    for (const id of sessionIds) this.currentRevisions.delete(this.#sessionCacheKey(id));
    for (const key of this.ceks.keys()) {
      const parsed = JSON.parse(key) as [string, SessionKeyEngine, string];
      if (parsed[0] === accountScope && parsed[1] === engine && dropped.has(parsed[2])) {
        this.ceks.delete(key);
      }
    }
  }

  /** Forget a failed or revoked session key from both durable storage and the
   * live cache. Callers that still need to emit an encrypted terminal receipt
   * must do so before discarding the key. */
  discardSession(sessionId: string): void {
    const { accountScope, engine } = this.#context();
    this.persistence.removeSession?.(accountScope, engine, sessionId);
    this.currentRevisions.delete(this.#sessionCacheKey(sessionId));
    for (const key of this.ceks.keys()) {
      const parsed = JSON.parse(key) as [string, SessionKeyEngine, string];
      if (
        parsed[0] === accountScope &&
        parsed[1] === engine &&
        parsed[2] === sessionId
      ) {
        this.ceks.delete(key);
      }
    }
  }

  // Wrap this session's CEK for each recipient device pubkey (for upload to cloud session_keys).
  wrapForDevices(
    sessionId: string,
    recipientPubsB64: string[],
    keyRevision = this.currentRevision(sessionId),
  ): { deviceKey: string; wrappedCek: string }[] {
    const cek =
      keyRevision > 0
        ? this.cekForRevision(sessionId, keyRevision)
        : this.cekFor(sessionId);
    if (!cek) throw new Error(`missing CEK revision ${keyRevision}`);
    return recipientPubsB64.map((pub) => ({
      deviceKey: pub,
      wrappedCek: wrapCEK(cek, pub, sessionId),
    }));
  }

  // Unwrap a CEK addressed to THIS device and cache it.
  acceptWrapped(
    sessionId: string,
    wrapped: string,
    keyRevision?: number,
  ): Buffer {
    const cek = unwrapCEK(
      wrapped,
      this.#loadedIdentity.privateKeyB64,
      sessionId,
    );
    this.setCek(sessionId, cek, keyRevision);
    return cek;
  }
}
