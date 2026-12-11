// Hosted storage: one relay process, many computers. Each computer's state is
// the same `ServiceState` the self-hosted service keeps in `state.json`, and
// every change runs the same mutation closures (see server.ts). Only the
// persistence differs: rows keyed by `computer_id`, written as a diff inside
// one transaction fenced by a per-computer version.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ENGINES, type Credential, type DeviceKey, type Engine, type ServiceState, type SessionKeys, isEngine } from "../types.js";
import { emptyServiceState } from "../state.js";
import type { MediaHandle, MediaHit, StateHandle, TenantContext, TenantDirectory } from "../server.js";

export type MediaRow = { id: string; computerId: string; engine: Engine; bridgeId: string; ownerId: string; capabilityHash: string; createdAt: number; expiresAt: number; size: number };
export type StoredComputer = { computerId: string; identityPublicKey: string; accountScope: string };

/** Rows that changed between two states of one computer. */
export type StateDiff = {
  computer?: { accountScope: string; peerRevisions: ServiceState["peerRevisions"]; mediaRevokedAt: ServiceState["mediaRevokedAt"] };
  credentials: { upsert: Array<Credential & { ordinal: number }>; remove: string[] };
  deviceKeys: { upsert: Array<DeviceKey & { engine: Engine }>; remove: Array<{ engine: Engine; deviceId: string }> };
  sessionKeys: { upsert: Array<SessionKeys & { engine: Engine }>; remove: Array<{ engine: Engine; sessionId: string }> };
  operations: { upsert: Array<{ namespace: string; operationId: string; admittedAt: number }>; remove: Array<{ namespace: string; operationId: string }> };
};

export class StoreConflictError extends Error { constructor() { super("hosted_state_conflict"); } }
/** The write did not happen: memory and database still agree. */
export class StoreRejectedError extends Error { constructor(readonly cause: unknown) { super("hosted_state_rejected"); } }

/** What a hosted deployment must provide. `PostgresBackend` is the real one;
 * `MemoryBackend` implements the same row semantics for tests. */
export interface HostedBackend {
  readonly healthy: boolean;
  init(): Promise<void>;
  computer(computerId: string): Promise<StoredComputer | undefined>;
  /** false when this computer id already exists. */
  createComputer(computerId: string, identityPublicKey: string, state: ServiceState): Promise<boolean>;
  load(computerId: string): Promise<{ state: ServiceState; version: number } | undefined>;
  /** Applies `diff` iff the stored version is still `version`; returns the new
   * version. Throws StoreConflictError (someone else wrote), StoreRejectedError
   * (nothing written) or anything else (outcome unknown). */
  commit(computerId: string, version: number, diff: StateDiff): Promise<number>;
  touch(computerId: string): Promise<void>;
  tenantForToken(hash: string): Promise<string | undefined>;
  /** Stores media after deleting this computer's expired items; throws
   * `media_capacity` when either total would be exceeded. */
  putMedia(row: MediaRow, bytes: Buffer, tenantLimit: number, totalLimit: number): Promise<void>;
  media(id: string): Promise<{ row: MediaRow; bytes: Buffer } | undefined>;
  purgeExpiredMedia(now: number): Promise<number>;
  close(): Promise<void>;
}

function entries<T>(record: Record<string, T>): Array<[string, T]> { return Object.entries(record); }
export function diffState(before: Readonly<ServiceState>, after: Readonly<ServiceState>): StateDiff {
  const diff: StateDiff = { credentials: { upsert: [], remove: [] }, deviceKeys: { upsert: [], remove: [] }, sessionKeys: { upsert: [], remove: [] }, operations: { upsert: [], remove: [] } };
  if (before.accountScope !== after.accountScope || JSON.stringify(before.peerRevisions) !== JSON.stringify(after.peerRevisions) || JSON.stringify(before.mediaRevokedAt) !== JSON.stringify(after.mediaRevokedAt)) {
    diff.computer = { accountScope: after.accountScope, peerRevisions: after.peerRevisions, mediaRevokedAt: after.mediaRevokedAt };
  }
  const old = new Map(before.credentials.map((credential, ordinal) => [credential.id, JSON.stringify({ ...credential, ordinal })]));
  after.credentials.forEach((credential, ordinal) => {
    if (old.get(credential.id) !== JSON.stringify({ ...credential, ordinal })) diff.credentials.upsert.push({ ...credential, ordinal });
    old.delete(credential.id);
  });
  diff.credentials.remove.push(...old.keys());
  for (const engine of ENGINES) {
    const keysBefore = before.deviceKeys[engine] ?? {}, keysAfter = after.deviceKeys[engine] ?? {};
    for (const [deviceId, key] of entries(keysAfter)) if (JSON.stringify(keysBefore[deviceId]) !== JSON.stringify(key)) diff.deviceKeys.upsert.push({ ...key, engine });
    for (const deviceId of Object.keys(keysBefore)) if (!Object.hasOwn(keysAfter, deviceId)) diff.deviceKeys.remove.push({ engine, deviceId });
    const sessionsBefore = before.sessionKeys[engine] ?? {}, sessionsAfter = after.sessionKeys[engine] ?? {};
    for (const [sessionId, session] of entries(sessionsAfter)) if (JSON.stringify(sessionsBefore[sessionId]) !== JSON.stringify(session)) diff.sessionKeys.upsert.push({ ...session, engine });
    for (const sessionId of Object.keys(sessionsBefore)) if (!Object.hasOwn(sessionsAfter, sessionId)) diff.sessionKeys.remove.push({ engine, sessionId });
  }
  for (const [namespace, ids] of entries(after.operations)) {
    const previous = before.operations[namespace] ?? {};
    for (const [operationId, admittedAt] of entries(ids)) if (previous[operationId] !== admittedAt) diff.operations.upsert.push({ namespace, operationId, admittedAt });
    for (const operationId of Object.keys(previous)) if (!Object.hasOwn(ids, operationId)) diff.operations.remove.push({ namespace, operationId });
  }
  for (const [namespace, ids] of entries(before.operations)) {
    if (Object.hasOwn(after.operations, namespace)) continue;
    for (const operationId of Object.keys(ids)) diff.operations.remove.push({ namespace, operationId });
  }
  return diff;
}
export function diffIsEmpty(diff: StateDiff): boolean {
  return !diff.computer && !diff.credentials.upsert.length && !diff.credentials.remove.length && !diff.deviceKeys.upsert.length && !diff.deviceKeys.remove.length
    && !diff.sessionKeys.upsert.length && !diff.sessionKeys.remove.length && !diff.operations.upsert.length && !diff.operations.remove.length;
}
/** Rebuilds a state from its rows; unknown engines are ignored. */
export function stateFromRows(computer: { accountScope: string; peerRevisions: unknown; mediaRevokedAt: unknown },
  credentials: Array<Credential & { ordinal: number }>, deviceKeys: Array<DeviceKey & { engine: string }>,
  sessionKeys: Array<SessionKeys & { engine: string }>, operations: Array<{ namespace: string; operationId: string; admittedAt: number }>): ServiceState {
  const state = emptyServiceState(computer.accountScope);
  const revisions = (computer.peerRevisions ?? {}) as Record<string, unknown>;
  const revoked = (computer.mediaRevokedAt ?? {}) as Record<string, unknown>;
  for (const engine of ENGINES) {
    if (Number.isSafeInteger(revisions[engine])) state.peerRevisions[engine] = Number(revisions[engine]);
    if (Number.isSafeInteger(revoked[engine])) state.mediaRevokedAt[engine] = Number(revoked[engine]);
  }
  state.credentials = [...credentials].sort((a, b) => a.ordinal - b.ordinal).map(({ ordinal: _ordinal, ...credential }) => {
    const clean: Credential = { id: credential.id, deviceId: credential.deviceId, role: credential.role, tokenHash: credential.tokenHash, label: credential.label, bridges: credential.bridges };
    if (credential.revokedAt !== undefined && credential.revokedAt !== null) clean.revokedAt = Number(credential.revokedAt);
    return clean;
  });
  for (const { engine, ...key } of deviceKeys) if (isEngine(engine)) state.deviceKeys[engine][key.deviceId] = { deviceId: key.deviceId, publicKey: key.publicKey, label: key.label };
  for (const { engine, ...session } of sessionKeys) if (isEngine(engine)) state.sessionKeys[engine][session.sessionId] = { sessionId: session.sessionId, bridgeId: session.bridgeId, revisions: session.revisions };
  for (const operation of operations) (state.operations[operation.namespace] ??= {})[operation.operationId] = Number(operation.admittedAt);
  return state;
}

/** One computer's state, held in memory by the process serving it. */
export class HostedStateStore implements StateHandle {
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private failed = false;
  constructor(private readonly backend: HostedBackend, readonly computerId: string, private current: ServiceState, private version: number) {}
  get value(): Readonly<ServiceState> { return this.current; }
  get healthy(): boolean { return !this.failed && this.backend.healthy; }
  get idle(): boolean { return this.pending === 0; }
  mutate<T>(action: (draft: ServiceState) => T): Promise<T> {
    if (this.failed) return Promise.reject(new Error("service_storage_unavailable"));
    this.pending++;
    const operation = this.chain.catch(() => undefined).then(async () => {
      if (this.failed) throw new Error("service_storage_unavailable");
      const draft = structuredClone(this.current);
      const result = action(draft);
      if (Buffer.byteLength(JSON.stringify(draft)) > 64 * 1024 * 1024) throw new Error("service_state_capacity");
      const diff = diffState(this.current, draft);
      if (diffIsEmpty(diff)) { this.current = draft; return result; }
      try { this.version = await this.backend.commit(this.computerId, this.version, diff); }
      catch (error) {
        // A rejected write leaves memory and database equal. A conflict or an
        // unknown outcome does not: stop serving this copy until reloaded.
        if (!(error instanceof StoreRejectedError)) this.failed = true;
        console.error(`hosted_state_write_failed computer=${this.computerId.slice(0, 4)} reason=${error instanceof StoreConflictError ? "conflict" : error instanceof StoreRejectedError ? "rejected" : "unknown"}`);
        throw new Error("service_storage_unavailable");
      }
      this.current = draft;
      return result;
    }).finally(() => { this.pending--; });
    this.chain = operation;
    return operation;
  }
}

export type HostedMediaLimits = { maxBytes: number; tenantBytes: number; totalBytes: number; ttlMs: number };
export const DEFAULT_MEDIA_LIMITS: HostedMediaLimits = { maxBytes: 20 * 1024 * 1024, tenantBytes: 256 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 * 1024, ttlMs: 24 * 60 * 60 * 1000 };
const capabilityHash = (capability: string) => createHash("sha256").update(capability).digest("hex");
export class HostedMedia implements MediaHandle {
  constructor(private readonly backend: HostedBackend, private readonly computerId: string, private readonly limits: HostedMediaLimits) {}
  get maxBytes(): number { return this.limits.maxBytes; }
  async put(engine: Engine, credential: Credential, bytes: Buffer, baseUrl: string) {
    if (bytes.length < 28 || bytes.length > this.limits.maxBytes) throw new Error("media_size_limit");
    const id = randomUUID();
    const capability = randomBytes(32).toString("base64url");
    const now = Date.now();
    const row: MediaRow = { id, computerId: this.computerId, engine, bridgeId: credential.bridges[engine]!, ownerId: credential.id, capabilityHash: capabilityHash(capability), createdAt: now, expiresAt: now + this.limits.ttlMs, size: bytes.length };
    await this.backend.putMedia(row, bytes, this.limits.tenantBytes, this.limits.totalBytes);
    return { id, url: `${baseUrl}/selfhost/media/${id}/${capability}`, expiresAt: new Date(row.expiresAt).toISOString(), size: bytes.length };
  }
  async authorizeUrl(value: string, engine: Engine, credential: Credential, baseUrl: string, revokedAt = 0, origins: ReadonlySet<string> = new Set([baseUrl])): Promise<string | null> {
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    if (!origins.has(url.origin) || url.username || url.password || url.search || url.hash) return null;
    const match = /^\/selfhost\/media\/([a-f0-9-]{36})\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (!match) return null;
    const media = await mediaByCapability(this.backend, match[1]!, match[2]!);
    // Another computer's capability is simply unknown here.
    if (!media || media.row.computerId !== this.computerId || media.row.createdAt <= revokedAt || media.row.engine !== engine || media.row.bridgeId !== credential.bridges[engine]) return null;
    return baseUrl + url.pathname;
  }
}
async function mediaByCapability(backend: HostedBackend, id: string, capability: string): Promise<{ row: MediaRow; bytes: Buffer } | null> {
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(capability)) return null;
  const item = await backend.media(id);
  if (!item || item.row.expiresAt <= Date.now()) return null;
  if (!timingSafeEqual(Buffer.from(capabilityHash(capability), "hex"), Buffer.from(item.row.capabilityHash, "hex"))) return null;
  if (item.bytes.length !== item.row.size) return null;
  return item;
}

/** Computers of a hosted relay, loaded on demand. */
export class HostedDirectory implements TenantDirectory {
  private readonly tokens = new Map<string, string>();
  private readonly purge: NodeJS.Timeout;
  constructor(readonly backend: HostedBackend, private readonly mediaLimits: HostedMediaLimits = DEFAULT_MEDIA_LIMITS) {
    this.purge = setInterval(() => { void backend.purgeExpiredMedia(Date.now()).catch(() => undefined); }, 10 * 60_000);
    this.purge.unref();
  }
  get healthy(): boolean { return this.backend.healthy; }
  async tenantForToken(hash: string): Promise<string | undefined> {
    // A credential never moves between computers, so a positive answer can
    // be cached; revocation is decided by that computer's own state.
    const cached = this.tokens.get(hash);
    if (cached) return cached;
    const id = await this.backend.tenantForToken(hash);
    if (id) {
      if (this.tokens.size >= 16_384) this.tokens.delete(this.tokens.keys().next().value!);
      this.tokens.set(hash, id);
    }
    return id;
  }
  knownToken(hash: string): boolean { return this.tokens.has(hash); }
  forgetToken(hash: string): void { this.tokens.delete(hash); }
  async load(id: string): Promise<TenantContext | undefined> {
    const loaded = await this.backend.load(id);
    if (!loaded) return undefined;
    const store = new HostedStateStore(this.backend, id, loaded.state, loaded.version);
    return { id, computerId: id, store, media: new HostedMedia(this.backend, id, this.mediaLimits), idle: () => store.idle, release: async () => undefined };
  }
  async media(id: string, capability: string): Promise<MediaHit | null> {
    const item = await mediaByCapability(this.backend, id, capability);
    return item && { tenantId: item.row.computerId, bytes: item.bytes, record: { engine: item.row.engine, ownerId: item.row.ownerId, createdAt: item.row.createdAt } };
  }
  async close(): Promise<void> { clearInterval(this.purge); await this.backend.close(); }
}

type MemoryComputer = StoredComputer & {
  version: number; peerRevisions: ServiceState["peerRevisions"]; mediaRevokedAt: ServiceState["mediaRevokedAt"];
  credentials: Map<string, Credential & { ordinal: number }>; deviceKeys: Map<string, DeviceKey & { engine: Engine }>;
  sessionKeys: Map<string, SessionKeys & { engine: Engine }>; operations: Map<string, { namespace: string; operationId: string; admittedAt: number }>;
};
/** Same row semantics as Postgres (unique token hashes across computers,
 * version fence, all-or-nothing commits), kept in memory. For tests and for
 * trying the hosted mode without a database; nothing survives a restart. */
export class MemoryBackend implements HostedBackend {
  private readonly computers = new Map<string, MemoryComputer>();
  private readonly tokenOwners = new Map<string, string>();
  private readonly mediaRows = new Map<string, { row: MediaRow; bytes: Buffer }>();
  healthy = true;
  /** Test seam: fail the next commit before anything is written. */
  failNextCommit?: "rejected" | "unknown";
  async init(): Promise<void> {}
  async computer(computerId: string): Promise<StoredComputer | undefined> {
    const row = this.computers.get(computerId);
    return row && { computerId: row.computerId, identityPublicKey: row.identityPublicKey, accountScope: row.accountScope };
  }
  async createComputer(computerId: string, identityPublicKey: string, state: ServiceState): Promise<boolean> {
    if (this.computers.has(computerId) || [...this.computers.values()].some(row => row.identityPublicKey === identityPublicKey)) return false;
    for (const credential of state.credentials) if (this.tokenOwners.has(credential.tokenHash)) throw new StoreRejectedError(new Error("token_hash_unique"));
    const row: MemoryComputer = { computerId, identityPublicKey, accountScope: state.accountScope, version: 0, peerRevisions: structuredClone(state.peerRevisions), mediaRevokedAt: structuredClone(state.mediaRevokedAt),
      credentials: new Map(), deviceKeys: new Map(), sessionKeys: new Map(), operations: new Map() };
    this.computers.set(computerId, row);
    this.apply(row, diffState(emptyServiceState(state.accountScope), state));
    return true;
  }
  async load(computerId: string): Promise<{ state: ServiceState; version: number } | undefined> {
    const row = this.computers.get(computerId);
    if (!row) return undefined;
    const state = stateFromRows(row, structuredClone([...row.credentials.values()]), structuredClone([...row.deviceKeys.values()]), structuredClone([...row.sessionKeys.values()]), [...row.operations.values()]);
    return { state, version: row.version };
  }
  private apply(row: MemoryComputer, diff: StateDiff): void {
    if (diff.computer) { row.accountScope = diff.computer.accountScope; row.peerRevisions = structuredClone(diff.computer.peerRevisions); row.mediaRevokedAt = structuredClone(diff.computer.mediaRevokedAt); }
    for (const id of diff.credentials.remove) { const old = row.credentials.get(id); if (old) this.tokenOwners.delete(old.tokenHash); row.credentials.delete(id); }
    for (const credential of diff.credentials.upsert) {
      const old = row.credentials.get(credential.id);
      if (old) this.tokenOwners.delete(old.tokenHash);
      row.credentials.set(credential.id, structuredClone(credential));
      this.tokenOwners.set(credential.tokenHash, row.computerId);
    }
    for (const key of diff.deviceKeys.remove) row.deviceKeys.delete(`${key.engine}\0${key.deviceId}`);
    for (const key of diff.deviceKeys.upsert) row.deviceKeys.set(`${key.engine}\0${key.deviceId}`, structuredClone(key));
    for (const session of diff.sessionKeys.remove) row.sessionKeys.delete(`${session.engine}\0${session.sessionId}`);
    for (const session of diff.sessionKeys.upsert) row.sessionKeys.set(`${session.engine}\0${session.sessionId}`, structuredClone(session));
    for (const operation of diff.operations.remove) row.operations.delete(`${operation.namespace}\0${operation.operationId}`);
    for (const operation of diff.operations.upsert) row.operations.set(`${operation.namespace}\0${operation.operationId}`, { ...operation });
  }
  async commit(computerId: string, version: number, diff: StateDiff): Promise<number> {
    const failure = this.failNextCommit; this.failNextCommit = undefined;
    if (failure === "rejected") throw new StoreRejectedError(new Error("injected"));
    const row = this.computers.get(computerId);
    if (!row || row.version !== version) throw new StoreConflictError();
    for (const credential of diff.credentials.upsert) {
      const owner = this.tokenOwners.get(credential.tokenHash);
      const same = row.credentials.get(credential.id)?.tokenHash === credential.tokenHash;
      if (owner !== undefined && !same) throw new StoreRejectedError(new Error("token_hash_unique"));
    }
    this.apply(row, diff);
    row.version++;
    if (failure === "unknown") throw new Error("injected_unknown_outcome");
    return row.version;
  }
  async touch(): Promise<void> {}
  async tenantForToken(hash: string): Promise<string | undefined> { return this.tokenOwners.get(hash); }
  async putMedia(row: MediaRow, bytes: Buffer, tenantLimit: number, totalLimit: number): Promise<void> {
    if (!this.computers.has(row.computerId)) throw new Error("media_owner_unknown");
    const now = Date.now();
    let tenant = 0, total = 0;
    for (const [id, item] of this.mediaRows) {
      if (item.row.expiresAt <= now) { if (item.row.computerId === row.computerId) this.mediaRows.delete(id); else total += item.row.size; continue; }
      total += item.row.size;
      if (item.row.computerId === row.computerId) tenant += item.row.size;
    }
    if (tenant + bytes.length > tenantLimit || total + bytes.length > totalLimit) throw new Error("media_capacity");
    this.mediaRows.set(row.id, { row: { ...row }, bytes: Buffer.from(bytes) });
  }
  async media(id: string) { const item = this.mediaRows.get(id); return item && { row: { ...item.row }, bytes: item.bytes }; }
  async purgeExpiredMedia(now: number): Promise<number> {
    let removed = 0;
    for (const [id, item] of this.mediaRows) if (item.row.expiresAt <= now) { this.mediaRows.delete(id); removed++; }
    return removed;
  }
  async close(): Promise<void> {}
  /** Test inspection: row counts of one computer. */
  counts(computerId: string) {
    const row = this.computers.get(computerId);
    return row && { credentials: row.credentials.size, deviceKeys: row.deviceKeys.size, sessionKeys: row.sessionKeys.size, operations: row.operations.size, media: [...this.mediaRows.values()].filter(item => item.row.computerId === computerId).length };
  }
}
