// Postgres persistence for a hosted relay. Every statement names the computer;
// a commit is one transaction fenced by `state_version`.
import pg from "pg";
import type { Credential, DeviceKey, Engine, ServiceState, SessionKeys } from "../types.js";
import { HOSTED_SCHEMA } from "./schema.js";
import { StoreConflictError, StoreRejectedError, diffState, stateFromRows, type HostedBackend, type MediaRow, type StateDiff, type StoredComputer } from "./store.js";
import { emptyServiceState } from "../state.js";

type Queryable = Pick<pg.PoolClient, "query">;
const big = (value: unknown): number => Number(value);

export class PostgresBackend implements HostedBackend {
  private readonly pool: pg.Pool;
  private failures = 0;
  constructor(connectionString: string, options: { max?: number } = {}) {
    this.pool = new pg.Pool({ connectionString, max: options.max ?? 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, application_name: "nexting-agent-control-relay" });
    // An idle client error must not crash the relay; queries report their own.
    this.pool.on("error", () => { this.failures++; });
  }
  /** Healthy unless several queries in a row could not reach the database. */
  get healthy(): boolean { return this.failures < 3; }
  private async run<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
    try { const result = await work(this.pool); this.failures = 0; return result; }
    catch (error) { if (isConnectionError(error)) this.failures++; throw error; }
  }
  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      // Concurrent relay starts must not race the idempotent schema.
      await client.query("SELECT pg_advisory_lock(hashtext('nexting-agent-control-schema'))");
      try { await client.query(HOSTED_SCHEMA); }
      finally { await client.query("SELECT pg_advisory_unlock(hashtext('nexting-agent-control-schema'))"); }
    } finally { client.release(); }
  }
  async computer(computerId: string): Promise<StoredComputer | undefined> {
    return this.run(async db => {
      const { rows } = await db.query("SELECT computer_id, identity_public_key, account_scope FROM nac_computers WHERE computer_id = $1", [computerId]);
      const row = rows[0];
      return row && { computerId: row.computer_id, identityPublicKey: row.identity_public_key, accountScope: row.account_scope };
    });
  }
  async createComputer(computerId: string, identityPublicKey: string, state: ServiceState): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        "INSERT INTO nac_computers (computer_id, identity_public_key, account_scope, peer_revisions, media_revoked_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        [computerId, identityPublicKey, state.accountScope, JSON.stringify(state.peerRevisions), JSON.stringify(state.mediaRevokedAt)]);
      if (inserted.rowCount !== 1) { await client.query("ROLLBACK"); return false; }
      await applyDiff(client, computerId, diffState(emptyServiceState(state.accountScope), state));
      await client.query("COMMIT");
      this.failures = 0;
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (isConnectionError(error)) this.failures++;
      throw error;
    } finally { client.release(); }
  }
  async load(computerId: string): Promise<{ state: ServiceState; version: number } | undefined> {
    return this.run(async db => {
      // One snapshot: REPEATABLE READ keeps the five reads consistent.
      const client = db as pg.Pool;
      const connection = await client.connect();
      try {
        await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const computer = (await connection.query("SELECT account_scope, state_version, peer_revisions, media_revoked_at FROM nac_computers WHERE computer_id = $1", [computerId])).rows[0];
        if (!computer) { await connection.query("ROLLBACK"); return undefined; }
        const credentials = (await connection.query("SELECT id, token_hash, role, device_id, label, bridges, revoked_at, ordinal FROM nac_credentials WHERE computer_id = $1", [computerId])).rows
          .map(row => ({ id: row.id, tokenHash: row.token_hash, role: row.role, deviceId: row.device_id, label: row.label, bridges: row.bridges, ordinal: big(row.ordinal),
            ...(row.revoked_at === null ? {} : { revokedAt: big(row.revoked_at) }) }) as Credential & { ordinal: number });
        const deviceKeys = (await connection.query("SELECT engine, device_id, public_key, label FROM nac_device_keys WHERE computer_id = $1", [computerId])).rows
          .map(row => ({ engine: row.engine, deviceId: row.device_id, publicKey: row.public_key, label: row.label }));
        const sessionKeys = (await connection.query("SELECT engine, session_id, bridge_id, revisions FROM nac_session_keys WHERE computer_id = $1", [computerId])).rows
          .map(row => ({ engine: row.engine, sessionId: row.session_id, bridgeId: row.bridge_id, revisions: row.revisions }));
        const operations = (await connection.query("SELECT namespace, operation_id, admitted_at FROM nac_operations WHERE computer_id = $1", [computerId])).rows
          .map(row => ({ namespace: row.namespace, operationId: row.operation_id, admittedAt: big(row.admitted_at) }));
        await connection.query("COMMIT");
        const state = stateFromRows({ accountScope: computer.account_scope, peerRevisions: computer.peer_revisions, mediaRevokedAt: computer.media_revoked_at }, credentials, deviceKeys, sessionKeys, operations);
        return { state, version: big(computer.state_version) };
      } catch (error) { await connection.query("ROLLBACK").catch(() => undefined); throw error; }
      finally { connection.release(); }
    });
  }
  async commit(computerId: string, version: number, diff: StateDiff): Promise<number> {
    let client: pg.PoolClient;
    try { client = await this.pool.connect(); }
    catch (error) { this.failures++; throw new StoreRejectedError(error); }
    let committing = false;
    try {
      await client.query("BEGIN");
      const fenced = await client.query(
        "UPDATE nac_computers SET state_version = state_version + 1, account_scope = COALESCE($3, account_scope), peer_revisions = COALESCE($4::jsonb, peer_revisions), media_revoked_at = COALESCE($5::jsonb, media_revoked_at) WHERE computer_id = $1 AND state_version = $2 RETURNING state_version",
        [computerId, version, diff.computer?.accountScope ?? null, diff.computer ? JSON.stringify(diff.computer.peerRevisions) : null, diff.computer ? JSON.stringify(diff.computer.mediaRevokedAt) : null]);
      if (fenced.rowCount !== 1) { await client.query("ROLLBACK"); throw new StoreConflictError(); }
      await applyDiff(client, computerId, diff);
      committing = true;
      await client.query("COMMIT");
      this.failures = 0;
      return big(fenced.rows[0].state_version);
    } catch (error) {
      if (error instanceof StoreConflictError) throw error;
      if (committing) { if (isConnectionError(error)) this.failures++; throw error; }
      const rolledBack = await client.query("ROLLBACK").then(() => true, () => false);
      if (isConnectionError(error)) this.failures++;
      // Only a confirmed rollback means nothing was written.
      if (rolledBack) throw new StoreRejectedError(error);
      throw error;
    } finally { client.release(); }
  }
  async touch(computerId: string): Promise<void> {
    await this.run(db => db.query("UPDATE nac_computers SET last_seen_at = now() WHERE computer_id = $1", [computerId]));
  }
  async tenantForToken(hash: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(hash)) return undefined;
    return this.run(async db => (await db.query("SELECT computer_id FROM nac_credentials WHERE token_hash = $1", [hash])).rows[0]?.computer_id);
  }
  async putMedia(row: MediaRow, bytes: Buffer, tenantLimit: number, totalLimit: number): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize capacity decisions: per computer, and process-wide for the total.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('nexting-agent-control-media'))");
      await client.query("DELETE FROM nac_media WHERE computer_id = $1 AND expires_at <= $2", [row.computerId, Date.now()]);
      const used = (await client.query("SELECT COALESCE(SUM(size) FILTER (WHERE computer_id = $1), 0) AS tenant, COALESCE(SUM(size), 0) AS total FROM nac_media WHERE expires_at > $2", [row.computerId, Date.now()])).rows[0];
      if (big(used.tenant) + bytes.length > tenantLimit || big(used.total) + bytes.length > totalLimit) throw new Error("media_capacity");
      await client.query("INSERT INTO nac_media (id, computer_id, engine, bridge_id, owner_id, capability_hash, created_at, expires_at, size, bytes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [row.id, row.computerId, row.engine, row.bridgeId, row.ownerId, row.capabilityHash, row.createdAt, row.expiresAt, row.size, bytes]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  async media(id: string): Promise<{ row: MediaRow; bytes: Buffer } | undefined> {
    return this.run(async db => {
      const row = (await db.query("SELECT id, computer_id, engine, bridge_id, owner_id, capability_hash, created_at, expires_at, size, bytes FROM nac_media WHERE id = $1", [id])).rows[0];
      return row && { row: { id: row.id, computerId: row.computer_id, engine: row.engine as Engine, bridgeId: row.bridge_id, ownerId: row.owner_id, capabilityHash: row.capability_hash,
        createdAt: big(row.created_at), expiresAt: big(row.expires_at), size: big(row.size) }, bytes: row.bytes as Buffer };
    });
  }
  async purgeExpiredMedia(now: number): Promise<number> {
    return this.run(async db => (await db.query("DELETE FROM nac_media WHERE expires_at <= $1", [now])).rowCount ?? 0);
  }
  async close(): Promise<void> { await this.pool.end(); }
}

function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && (code.startsWith("08") || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "57P01", "57P03"].includes(code));
}

async function applyDiff(db: Queryable, computerId: string, diff: StateDiff): Promise<void> {
  const { credentials, deviceKeys, sessionKeys, operations } = diff;
  if (credentials.remove.length) await db.query("DELETE FROM nac_credentials WHERE computer_id = $1 AND id = ANY($2::text[])", [computerId, credentials.remove]);
  if (credentials.upsert.length) {
    const rows = credentials.upsert;
    await db.query(`INSERT INTO nac_credentials (computer_id, id, token_hash, role, device_id, label, bridges, revoked_at, ordinal)
      SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::jsonb[], $8::bigint[], $9::bigint[])
      ON CONFLICT (computer_id, id) DO UPDATE SET token_hash = EXCLUDED.token_hash, role = EXCLUDED.role, device_id = EXCLUDED.device_id,
        label = EXCLUDED.label, bridges = EXCLUDED.bridges, revoked_at = EXCLUDED.revoked_at, ordinal = EXCLUDED.ordinal`,
    [computerId, rows.map(row => row.id), rows.map(row => row.tokenHash), rows.map(row => row.role), rows.map(row => row.deviceId), rows.map(row => row.label),
      rows.map(row => JSON.stringify(row.bridges)), rows.map(row => row.revokedAt ?? null), rows.map(row => row.ordinal)]);
  }
  if (deviceKeys.remove.length) await db.query("DELETE FROM nac_device_keys k USING unnest($2::text[], $3::text[]) AS r(engine, device_id) WHERE k.computer_id = $1 AND k.engine = r.engine AND k.device_id = r.device_id",
    [computerId, deviceKeys.remove.map(row => row.engine), deviceKeys.remove.map(row => row.deviceId)]);
  if (deviceKeys.upsert.length) {
    const rows: Array<DeviceKey & { engine: Engine }> = deviceKeys.upsert;
    await db.query(`INSERT INTO nac_device_keys (computer_id, engine, device_id, public_key, label) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[])
      ON CONFLICT (computer_id, engine, device_id) DO UPDATE SET public_key = EXCLUDED.public_key, label = EXCLUDED.label`,
    [computerId, rows.map(row => row.engine), rows.map(row => row.deviceId), rows.map(row => row.publicKey), rows.map(row => row.label)]);
  }
  if (sessionKeys.remove.length) await db.query("DELETE FROM nac_session_keys s USING unnest($2::text[], $3::text[]) AS r(engine, session_id) WHERE s.computer_id = $1 AND s.engine = r.engine AND s.session_id = r.session_id",
    [computerId, sessionKeys.remove.map(row => row.engine), sessionKeys.remove.map(row => row.sessionId)]);
  if (sessionKeys.upsert.length) {
    const rows: Array<SessionKeys & { engine: Engine }> = sessionKeys.upsert;
    await db.query(`INSERT INTO nac_session_keys (computer_id, engine, session_id, bridge_id, revisions) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::jsonb[])
      ON CONFLICT (computer_id, engine, session_id) DO UPDATE SET bridge_id = EXCLUDED.bridge_id, revisions = EXCLUDED.revisions`,
    [computerId, rows.map(row => row.engine), rows.map(row => row.sessionId), rows.map(row => row.bridgeId), rows.map(row => JSON.stringify(row.revisions))]);
  }
  if (operations.remove.length) await db.query("DELETE FROM nac_operations o USING unnest($2::text[], $3::text[]) AS r(namespace, operation_id) WHERE o.computer_id = $1 AND o.namespace = r.namespace AND o.operation_id = r.operation_id",
    [computerId, operations.remove.map(row => row.namespace), operations.remove.map(row => row.operationId)]);
  if (operations.upsert.length) {
    const rows = operations.upsert;
    await db.query(`INSERT INTO nac_operations (computer_id, namespace, operation_id, admitted_at) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bigint[])
      ON CONFLICT (computer_id, namespace, operation_id) DO UPDATE SET admitted_at = EXCLUDED.admitted_at`,
    [computerId, rows.map(row => row.namespace), rows.map(row => row.operationId), rows.map(row => row.admittedAt)]);
  }
}
