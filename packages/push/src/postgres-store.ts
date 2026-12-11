import { randomUUID } from "node:crypto";
import { digestsEqual } from "./challenge.js";
import type { DeviceRegistrationInput, NotificationKind } from "./contract.js";
import type { ChallengeConsumption, DeviceRecord, PushStore, UpsertResult } from "./store.js";

/** Minimal surface of a node-postgres Pool, so tests and other drivers fit. */
export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};
export type PoolLike = Queryable & {
  connect(): Promise<Queryable & { release(): void }>;
  end(): Promise<void>;
};

/** Tables are created on start. Every row is keyed by computer_id. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS push_challenges (
  challenge_id uuid PRIMARY KEY,
  computer_id text NOT NULL,
  proof_hash text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS push_sessions (
  token_hash text PRIMARY KEY,
  computer_id text NOT NULL UNIQUE,
  expires_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS push_devices (
  registration_id uuid PRIMARY KEY,
  computer_id text NOT NULL,
  device_id text NOT NULL,
  platform text NOT NULL,
  token text NOT NULL,
  apns_environment text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  dead_at bigint,
  UNIQUE (computer_id, device_id)
);
CREATE INDEX IF NOT EXISTS push_devices_computer ON push_devices (computer_id);
CREATE TABLE IF NOT EXISTS push_event_quota (
  computer_id text NOT NULL,
  kind text NOT NULL,
  window_start bigint NOT NULL,
  used integer NOT NULL,
  PRIMARY KEY (computer_id, kind, window_start)
);
`;

const device = (row: Record<string, unknown>): DeviceRecord => ({
  registrationId: String(row.registration_id), computerId: String(row.computer_id), deviceId: String(row.device_id), platform: "ios",
  token: String(row.token), apnsEnvironment: row.apns_environment === "production" ? "production" : "sandbox",
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), deadAt: row.dead_at === null ? null : Number(row.dead_at),
});

export class PostgresStore implements PushStore {
  private constructor(private readonly pool: PoolLike) {}

  static async open(pool: PoolLike): Promise<PostgresStore> {
    await pool.query(SCHEMA);
    return new PostgresStore(pool);
  }
  /** Production entry: node-postgres is loaded only when a database is used. */
  static async connect(databaseUrl: string): Promise<PostgresStore> {
    const pg = await import("pg");
    const Pool = (pg as unknown as { default?: { Pool: new (options: object) => PoolLike }; Pool?: new (options: object) => PoolLike }).default?.Pool
      ?? (pg as unknown as { Pool: new (options: object) => PoolLike }).Pool;
    return PostgresStore.open(new Pool({ connectionString: databaseUrl, max: 10 }));
  }

  private async transaction<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async putChallenge(row: { challengeId: string; computerId: string; proofHash: string; expiresAt: number }) {
    await this.pool.query("INSERT INTO push_challenges (challenge_id, computer_id, proof_hash, expires_at) VALUES ($1, $2, $3, $4)",
      [row.challengeId, row.computerId, row.proofHash, row.expiresAt]);
  }
  async consumeChallenge(challengeId: string, proofHash: string, now: number): Promise<ChallengeConsumption> {
    // DELETE ... RETURNING: of two concurrent proofs only one gets the row.
    const result = await this.pool.query("DELETE FROM push_challenges WHERE challenge_id = $1 RETURNING computer_id, proof_hash, expires_at", [challengeId]);
    const row = result.rows[0];
    if (!row) return { ok: false, reason: "unknown" };
    if (now > Number(row.expires_at)) return { ok: false, reason: "expired" };
    if (!digestsEqual(String(row.proof_hash), proofHash)) return { ok: false, reason: "mismatch" };
    return { ok: true, computerId: String(row.computer_id) };
  }
  async putSession(row: { tokenHash: string; computerId: string; expiresAt: number }) {
    await this.transaction(async client => {
      await client.query("DELETE FROM push_sessions WHERE computer_id = $1", [row.computerId]);
      await client.query("INSERT INTO push_sessions (token_hash, computer_id, expires_at) VALUES ($1, $2, $3)", [row.tokenHash, row.computerId, row.expiresAt]);
    });
  }
  async findSession(tokenHash: string, now: number) {
    const result = await this.pool.query("SELECT computer_id FROM push_sessions WHERE token_hash = $1 AND expires_at > $2", [tokenHash, now]);
    return result.rows[0] ? String(result.rows[0].computer_id) : null;
  }
  async upsertDevice(computerId: string, input: DeviceRegistrationInput, maxDevices: number, now: number): Promise<UpsertResult> {
    return this.transaction(async client => {
      // Serialize registrations of one computer so the capacity check holds.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [computerId]);
      const updated = await client.query(
        "UPDATE push_devices SET token = $3, apns_environment = $4, updated_at = $5, dead_at = NULL WHERE computer_id = $1 AND device_id = $2 RETURNING registration_id",
        [computerId, input.deviceId, input.token, input.apnsEnvironment, now]);
      if (updated.rows[0]) return { ok: true as const, registrationId: String(updated.rows[0].registration_id), created: false };
      const count = await client.query("SELECT count(*)::int AS n FROM push_devices WHERE computer_id = $1", [computerId]);
      if (Number(count.rows[0]?.n ?? 0) >= maxDevices) return { ok: false as const, reason: "capacity" as const };
      const registrationId = randomUUID();
      await client.query(
        "INSERT INTO push_devices (registration_id, computer_id, device_id, platform, token, apns_environment, created_at, updated_at, dead_at) VALUES ($1, $2, $3, 'ios', $4, $5, $6, $6, NULL)",
        [registrationId, computerId, input.deviceId, input.token, input.apnsEnvironment, now]);
      return { ok: true as const, registrationId, created: true };
    });
  }
  async listDevices(computerId: string) {
    const result = await this.pool.query("SELECT * FROM push_devices WHERE computer_id = $1 ORDER BY created_at", [computerId]);
    return result.rows.map(device);
  }
  async deleteDevice(computerId: string, registrationId: string) {
    const result = await this.pool.query("DELETE FROM push_devices WHERE computer_id = $1 AND registration_id = $2", [computerId, registrationId]);
    return (result.rowCount ?? 0) > 0;
  }
  async devicesForSend(computerId: string, registrationIds: string[]) {
    const result = await this.pool.query("SELECT * FROM push_devices WHERE computer_id = $1 AND registration_id = ANY($2::uuid[]) AND dead_at IS NULL",
      [computerId, registrationIds]);
    return result.rows.map(device);
  }
  async markDead(computerId: string, registrationId: string, token: string, now: number) {
    await this.pool.query("UPDATE push_devices SET dead_at = $4 WHERE computer_id = $1 AND registration_id = $2 AND token = $3 AND dead_at IS NULL",
      [computerId, registrationId, token, now]);
  }
  async chargeEvent(computerId: string, kind: NotificationKind, windowStart: number, limit: number) {
    // One statement: insert or increment only while under the limit.
    const result = await this.pool.query(
      `INSERT INTO push_event_quota (computer_id, kind, window_start, used) VALUES ($1, $2, $3, 1)
       ON CONFLICT (computer_id, kind, window_start) DO UPDATE SET used = push_event_quota.used + 1 WHERE push_event_quota.used < $4
       RETURNING used`, [computerId, kind, windowStart, limit]);
    return (result.rowCount ?? 0) > 0;
  }
  async refundEvent(computerId: string, kind: NotificationKind, windowStart: number) {
    await this.pool.query("UPDATE push_event_quota SET used = used - 1 WHERE computer_id = $1 AND kind = $2 AND window_start = $3 AND used > 0",
      [computerId, kind, windowStart]);
  }
  async prune(now: number) {
    await this.pool.query("DELETE FROM push_challenges WHERE expires_at < $1", [now - 60_000]);
    await this.pool.query("DELETE FROM push_sessions WHERE expires_at <= $1", [now]);
    await this.pool.query("DELETE FROM push_event_quota WHERE window_start < $1", [now - 24 * 60 * 60 * 1000]);
  }
  async close() { await this.pool.end(); }
}
