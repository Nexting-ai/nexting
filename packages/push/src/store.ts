import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { digestsEqual } from "./challenge.js";
import type { ApnsEnvironment, DeviceRegistrationInput, NotificationKind } from "./contract.js";

export type DeviceRecord = {
  registrationId: string; computerId: string; deviceId: string; platform: "ios";
  token: string; apnsEnvironment: ApnsEnvironment; createdAt: number; updatedAt: number; deadAt: number | null;
};
/** What GET /v1/devices returns: never the token. */
export type PublicDevice = Omit<DeviceRecord, "token" | "computerId"> & { dead: boolean };
export type ChallengeConsumption = { ok: true; computerId: string } | { ok: false; reason: "unknown" | "expired" | "mismatch" };
export type UpsertResult = { ok: true; registrationId: string; created: boolean } | { ok: false; reason: "capacity" };

/** Storage for the gateway. MemoryStore/FileStore serve tests and small
 * self-deployments; PostgresStore serves a hosted, multi-instance deployment.
 * Every operation is scoped by computerId: a session only ever reaches rows
 * of the computer that proved its key. */
export interface PushStore {
  putChallenge(row: { challengeId: string; computerId: string; proofHash: string; expiresAt: number }): Promise<void>;
  /** Atomically consumes the challenge whether or not the proof matches. */
  consumeChallenge(challengeId: string, proofHash: string, now: number): Promise<ChallengeConsumption>;
  /** One live session per computer: a new one replaces the old. */
  putSession(row: { tokenHash: string; computerId: string; expiresAt: number }): Promise<void>;
  findSession(tokenHash: string, now: number): Promise<string | null>;
  upsertDevice(computerId: string, input: DeviceRegistrationInput, maxDevices: number, now: number): Promise<UpsertResult>;
  listDevices(computerId: string): Promise<DeviceRecord[]>;
  deleteDevice(computerId: string, registrationId: string): Promise<boolean>;
  /** Live devices of this computer among the ids, with tokens, for sending. */
  devicesForSend(computerId: string, registrationIds: string[]): Promise<DeviceRecord[]>;
  /** Marks dead only if the token is still the one Apple rejected; a phone
   * that re-registered a new token in between keeps working. */
  markDead(computerId: string, registrationId: string, token: string, now: number): Promise<void>;
  chargeEvent(computerId: string, kind: NotificationKind, windowStart: number, limit: number): Promise<boolean>;
  refundEvent(computerId: string, kind: NotificationKind, windowStart: number): Promise<void>;
  prune(now: number): Promise<void>;
  close(): Promise<void>;
}

export function publicDevice(row: DeviceRecord): PublicDevice {
  return { registrationId: row.registrationId, deviceId: row.deviceId, platform: row.platform, apnsEnvironment: row.apnsEnvironment,
    createdAt: row.createdAt, updatedAt: row.updatedAt, deadAt: row.deadAt, dead: row.deadAt !== null };
}

type State = {
  version: 1;
  challenges: Record<string, { computerId: string; proofHash: string; expiresAt: number }>;
  sessions: Record<string, { computerId: string; expiresAt: number }>;
  devices: DeviceRecord[];
  quota: Record<string, number>;
};
const emptyState = (): State => ({ version: 1, challenges: {}, sessions: {}, devices: [], quota: {} });
const quotaKey = (computerId: string, kind: string, windowStart: number) => `${computerId}|${kind}|${windowStart}`;

/** In-memory store. Operations run to completion between awaits, which makes
 * each one atomic within the single process that owns it. */
export class MemoryStore implements PushStore {
  protected state: State = emptyState();
  protected async persist(): Promise<void> { /* memory only */ }

  async putChallenge(row: { challengeId: string; computerId: string; proofHash: string; expiresAt: number }) {
    this.state.challenges[row.challengeId] = { computerId: row.computerId, proofHash: row.proofHash, expiresAt: row.expiresAt };
  }
  async consumeChallenge(challengeId: string, proofHash: string, now: number): Promise<ChallengeConsumption> {
    const row = this.state.challenges[challengeId];
    if (!row) return { ok: false, reason: "unknown" };
    delete this.state.challenges[challengeId];
    if (now > row.expiresAt) return { ok: false, reason: "expired" };
    if (!digestsEqual(row.proofHash, proofHash)) return { ok: false, reason: "mismatch" };
    return { ok: true, computerId: row.computerId };
  }
  async putSession(row: { tokenHash: string; computerId: string; expiresAt: number }) {
    for (const [hash, session] of Object.entries(this.state.sessions)) if (session.computerId === row.computerId) delete this.state.sessions[hash];
    this.state.sessions[row.tokenHash] = { computerId: row.computerId, expiresAt: row.expiresAt };
    await this.persist();
  }
  async findSession(tokenHash: string, now: number) {
    const session = this.state.sessions[tokenHash];
    return session && session.expiresAt > now ? session.computerId : null;
  }
  async upsertDevice(computerId: string, input: DeviceRegistrationInput, maxDevices: number, now: number): Promise<UpsertResult> {
    const existing = this.state.devices.find(row => row.computerId === computerId && row.deviceId === input.deviceId);
    if (existing) {
      Object.assign(existing, { token: input.token, apnsEnvironment: input.apnsEnvironment, updatedAt: now, deadAt: null });
      await this.persist();
      return { ok: true, registrationId: existing.registrationId, created: false };
    }
    if (this.state.devices.filter(row => row.computerId === computerId).length >= maxDevices) return { ok: false, reason: "capacity" };
    const row: DeviceRecord = { registrationId: randomUUID(), computerId, deviceId: input.deviceId, platform: "ios", token: input.token,
      apnsEnvironment: input.apnsEnvironment, createdAt: now, updatedAt: now, deadAt: null };
    this.state.devices.push(row);
    await this.persist();
    return { ok: true, registrationId: row.registrationId, created: true };
  }
  async listDevices(computerId: string) { return this.state.devices.filter(row => row.computerId === computerId).map(row => ({ ...row })); }
  async deleteDevice(computerId: string, registrationId: string) {
    const before = this.state.devices.length;
    this.state.devices = this.state.devices.filter(row => !(row.computerId === computerId && row.registrationId === registrationId));
    if (this.state.devices.length === before) return false;
    await this.persist();
    return true;
  }
  async devicesForSend(computerId: string, registrationIds: string[]) {
    const wanted = new Set(registrationIds);
    return this.state.devices.filter(row => row.computerId === computerId && wanted.has(row.registrationId) && row.deadAt === null).map(row => ({ ...row }));
  }
  async markDead(computerId: string, registrationId: string, token: string, now: number) {
    const row = this.state.devices.find(item => item.computerId === computerId && item.registrationId === registrationId && item.token === token);
    if (!row || row.deadAt !== null) return;
    row.deadAt = now;
    await this.persist();
  }
  async chargeEvent(computerId: string, kind: NotificationKind, windowStart: number, limit: number) {
    const key = quotaKey(computerId, kind, windowStart);
    const used = this.state.quota[key] ?? 0;
    if (used >= limit) return false;
    this.state.quota[key] = used + 1;
    return true;
  }
  async refundEvent(computerId: string, kind: NotificationKind, windowStart: number) {
    const key = quotaKey(computerId, kind, windowStart);
    const used = this.state.quota[key] ?? 0;
    if (used <= 1) delete this.state.quota[key]; else this.state.quota[key] = used - 1;
  }
  async prune(now: number) {
    for (const [id, row] of Object.entries(this.state.challenges)) if (row.expiresAt < now - 60_000) delete this.state.challenges[id];
    for (const [hash, row] of Object.entries(this.state.sessions)) if (row.expiresAt <= now) delete this.state.sessions[hash];
    for (const key of Object.keys(this.state.quota)) if (Number(key.split("|")[2]) < now - 24 * 60 * 60 * 1000) delete this.state.quota[key];
    await this.persist();
  }
  async close() { /* nothing to release */ }
  /** Test seam: the stored rows, to assert what is and is not kept. */
  snapshot(): State { return structuredClone(this.state); }
}

/** A single JSON file (mode 0600) for a small self-deployment with one
 * gateway process. Sessions and registrations survive a restart; challenges
 * and event counters are deliberately memory-only. */
export class FileStore extends MemoryStore {
  private writing: Promise<void> = Promise.resolve();
  private constructor(private readonly file: string) { super(); }
  static async open(file: string): Promise<FileStore> {
    const store = new FileStore(path.resolve(file));
    await mkdir(path.dirname(store.file), { recursive: true, mode: 0o700 });
    try {
      const saved = JSON.parse(await readFile(store.file, "utf8")) as Partial<State>;
      if (saved.version !== 1 || !Array.isArray(saved.devices) || typeof saved.sessions !== "object") throw new Error("push_store_corrupt");
      store.state = { ...emptyState(), sessions: saved.sessions ?? {}, devices: saved.devices };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return store;
  }
  protected override persist(): Promise<void> {
    const data = JSON.stringify({ version: 1, sessions: this.state.sessions, devices: this.state.devices });
    this.writing = this.writing.catch(() => {}).then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`;
      const handle = await open(temporary, "w", 0o600);
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, this.file);
    });
    return this.writing;
  }
}
