import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync as Database } from "node:sqlite";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export type ManagedSignal = { runtimeKind?: "kap" | "rpc" | "tui-extension"; kapOwner?: { serverId: string; startedAt: string }; id: string; sessionId: string; ownerEpoch: string; operationId: string; event: "started" | "completed" | "failed" | "cancelled" | "input" | "resolved"; controlId?: string; occurredAt: number };
export type ManagedOperationState = "queued" | "dispatching" | "completed" | "rejected" | "unconfirmed";
export type ManagedOperation = { operationId: string; sessionId: string; ownerEpoch: string; state: ManagedOperationState; resultSessionId?: string };

/** Durable admission fence, without prompts, paths, credentials or answer bodies.
 * The filename is account/device scoped by the caller. SQLite owns the writer
 * lock; PID reuse and a stale lock file can never authorize another writer. */
export class ManagedOperationStore<Signal extends ManagedSignal = ManagedSignal> {
  private readonly db: Database;
  private readonly owner: Database;
  private closed = false;
  constructor(filename: string, scope: string, private readonly engine: "kimi" | "pi") {
    if (!scope) throw new Error(`${this.engine}_scope_required`);
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.owner = new DatabaseSync(`${filename}.owner`);
    fs.chmodSync(`${filename}.owner`, 0o600);
    let db: Database | undefined;
    try {
      this.owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      db = new DatabaseSync(filename);
      fs.chmodSync(filename, 0o600);
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS identity(scope TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS operations(operationId TEXT PRIMARY KEY, sessionId TEXT NOT NULL,
          ownerEpoch TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, resultSessionId TEXT);`);
      if (!db.prepare("PRAGMA table_info(operations)").all().some(column => column.name === "targetScope")) db.exec("ALTER TABLE operations ADD COLUMN targetScope TEXT");
      const digest = createHash("sha256").update(scope).digest("hex");
      const prior = db.prepare("SELECT scope FROM identity").get();
      if (prior && prior.scope !== digest) throw new Error(`${this.engine}_journal_scope_mismatch`);
      if (!prior) db.prepare("INSERT INTO identity VALUES(?)").run(digest);
      // No body is retained to replay. Queued work was never dispatched;
      // dispatching work may have reached the CLI and stays explicitly unknown.
      db.exec("UPDATE operations SET state='rejected' WHERE state='queued'; UPDATE operations SET state='unconfirmed' WHERE state='dispatching'");
      this.db = db;
    } catch (error) { db?.close(); this.owner.close(); throw error; }
  }
  get(operationId: string): ManagedOperation | null {
    const row = this.db.prepare("SELECT operationId,sessionId,ownerEpoch,state,resultSessionId FROM operations WHERE operationId=?").get(operationId);
    return row ? { operationId: String(row.operationId), sessionId: String(row.sessionId), ownerEpoch: String(row.ownerEpoch), state: row.state as ManagedOperationState, ...(row.resultSessionId ? { resultSessionId: String(row.resultSessionId) } : {}) } : null;
  }
  admit(operation: Omit<ManagedOperation, "state">, body: unknown, targetScope?: string): { operation: ManagedOperation; inserted: boolean } {
    if (targetScope !== undefined && (!targetScope || targetScope.length > 512 || targetScope.includes("\0"))) throw new Error(`${this.engine}_invalid_operation_target`);
    const digest = createHash("sha256").update(JSON.stringify({ ...operation, body, ...(targetScope === undefined ? {} : { targetScope }) })).digest("hex");
    const prior = this.db.prepare("SELECT digest FROM operations WHERE operationId=?").get(operation.operationId);
    if (prior) {
      if (prior.digest !== digest) throw new Error(`${this.engine}_operation_conflict`);
      return { operation: this.get(operation.operationId)!, inserted: false };
    }
    if (Number(this.db.prepare("SELECT COUNT(*) AS n FROM operations").get()!.n) >= 100_000)
      throw new Error(`${this.engine}_journal_capacity`);
    this.db.prepare("INSERT INTO operations(operationId,sessionId,ownerEpoch,digest,state,targetScope) VALUES(?,?,?,?,?,?)").run(operation.operationId, operation.sessionId, operation.ownerEpoch, digest, "queued", targetScope ?? null);
    return { operation: { ...operation, state: "queued" }, inserted: true };
  }
  transition(operationId: string, state: ManagedOperationState): ManagedOperation {
    const prior = this.get(operationId);
    if (!prior) throw new Error(`${this.engine}_operation_missing`);
    const allowed: Record<ManagedOperationState, readonly ManagedOperationState[]> = {
      queued: ["dispatching", "rejected"], dispatching: ["completed", "rejected", "unconfirmed"],
      completed: [], rejected: [], unconfirmed: [],
    };
    if (prior.state !== state && !allowed[prior.state].includes(state)) throw new Error(`${this.engine}_operation_transition`);
    this.db.prepare("UPDATE operations SET state=? WHERE operationId=?").run(state, operationId);
    return { ...prior, state };
  }
  bindResult(operationId: string, sessionId: string) {
    this.db.prepare("UPDATE operations SET resultSessionId=? WHERE operationId=? AND state='dispatching'").run(sessionId, operationId);
  }
  hasUnconfirmed(sessionId: string, targetScope?: string): boolean {
    if (targetScope !== undefined) return Boolean(this.db.prepare("SELECT 1 FROM operations WHERE sessionId=? AND state='unconfirmed' AND (targetScope=? OR targetScope IS NULL) LIMIT 1").get(sessionId, targetScope));
    return Boolean(this.db.prepare("SELECT 1 FROM operations WHERE sessionId=? AND state='unconfirmed' LIMIT 1").get(sessionId));
  }
  addSignal(signal: Signal) {
    if (Number(this.db.prepare("SELECT COUNT(*) AS n FROM signals").get()!.n) >= 10000) throw new Error(`${this.engine}_signal_capacity`);
    this.db.prepare("INSERT OR IGNORE INTO signals VALUES(?,?)").run(signal.id, JSON.stringify(signal));
  }
  signals(): Signal[] { return this.db.prepare("SELECT metadata FROM signals ORDER BY rowid LIMIT 256").all().map(row => JSON.parse(String(row.metadata)) as Signal); }
  acknowledgeSignal(id: string) { this.db.prepare("DELETE FROM signals WHERE id=?").run(id); }
  close() { if (!this.closed) { this.closed = true; this.db.close(); this.owner.close(); } }
}
