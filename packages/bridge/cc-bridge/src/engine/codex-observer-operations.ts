import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseType } from "node:sqlite";
import { createRequire } from "node:module";
import {
  payloadDigest,
  scopesEqual,
  type CodexOperation,
  type CodexScope,
} from "./codex-observer-contract.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

export type OperationPhase =
  | "prepared"
  | "dispatching"
  | "accepted"
  | "completed"
  | "interrupted"
  | "rejected"
  | "superseded"
  | "conflict";

export type OperationRecord = {
  operationId: string;
  accountId: string;
  sourceBinding: string;
  payloadDigest: string;
  captured: { scope: CodexScope; turnId?: string; ownerId?: string };
  phase: OperationPhase;
  resultEvidence?: string;
  reconcileOnly: boolean;
};

type OperationRow = {
  account_id: string;
  source_binding: string;
  operation_id: string;
  action: string;
  payload_digest: string;
  identity_digest: string;
  captured_json: string;
  phase: string;
  result_evidence: string | null;
};

const OPERATION_COLUMNS =
  "account_id, source_binding, operation_id, action, payload_digest, identity_digest, captured_json, phase, result_evidence";

const IN_FLIGHT: ReadonlySet<string> = new Set(["prepared", "dispatching", "accepted"]);
const TARGET_DEAD: ReadonlySet<string> = new Set(["superseded", "rejected"]);
const RESULT_LOCKED: ReadonlySet<string> = new Set(["completed", "interrupted"]);

function capturedFrom(op: CodexOperation): OperationRecord["captured"] {
  return {
    scope: { ...op.scope },
    ...(op.capturedTurnId !== undefined ? { turnId: op.capturedTurnId } : {}),
    ...(op.capturedOwnerId !== undefined ? { ownerId: op.capturedOwnerId } : {}),
  };
}

function parseCaptured(raw: string): OperationRecord["captured"] {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("codex_operation_corrupt");
  }
  const o = value as Record<string, unknown>;
  if (!o.scope || typeof o.scope !== "object" || Array.isArray(o.scope)) {
    throw new Error("codex_operation_corrupt");
  }
  return {
    scope: o.scope as CodexScope,
    ...(typeof o.turnId === "string" ? { turnId: o.turnId } : {}),
    ...(typeof o.ownerId === "string" ? { ownerId: o.ownerId } : {}),
  };
}

function identityOf(op: CodexOperation, accountId: string, sourceBinding: string): string {
  return payloadDigest({
    accountId,
    sourceBinding,
    operationId: op.operationId,
    payloadDigest: op.payloadDigest,
    action: op.action,
    capturedTurnId: op.capturedTurnId ?? null,
    capturedOwnerId: op.capturedOwnerId ?? null,
    requestId: op.requestId ?? null,
    resourceId: op.resourceId ?? null,
    preconditionVersion: op.preconditionVersion ?? null,
    scope: op.scope,
  });
}

function sameTarget(a: OperationRecord["captured"], b: OperationRecord["captured"]): boolean {
  return scopesEqual(a.scope, b.scope) && a.turnId === b.turnId && a.ownerId === b.ownerId;
}

function isInterruptedEvidence(evidence: string): boolean {
  return evidence === "interrupted" || evidence.startsWith("interrupted:");
}

export class CodexOperationJournal {
  private readonly filename: string;
  private readonly db: DatabaseType;
  private readonly owner: DatabaseType;
  private readonly eligible = new Set<string>();
  private readonly dispatched = new Set<string>();
  private closed = false;

  constructor(filename: string) {
    this.filename = filename;
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.owner = new DatabaseSync(`${filename}.owner`);
    fs.chmodSync(`${filename}.owner`, 0o600);
    try {
      this.owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    } catch {
      this.owner.close();
      throw new Error("codex_operation_writer_active");
    }
    try {
      this.db = new DatabaseSync(filename);
      fs.chmodSync(filename, 0o600);
      // Dispatching already crossed the side-effect boundary; leave it and set reconcileOnly.
      this.db.exec(
        `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS operations(
          account_id TEXT NOT NULL,
          source_binding TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          action TEXT NOT NULL,
          payload_digest TEXT NOT NULL,
          identity_digest TEXT NOT NULL,
          captured_json TEXT NOT NULL,
          phase TEXT NOT NULL,
          result_evidence TEXT,
          PRIMARY KEY (account_id, source_binding, operation_id)
        );`,
      );
    } catch (error) {
      this.owner.close();
      throw error;
    }
  }

  prepare(op: CodexOperation, accountId: string, sourceBinding: string): OperationRecord {
    const identity = identityOf(op, accountId, sourceBinding);
    const captured = capturedFrom(op);
    return this.immediate(() => {
      const existing = this.select(accountId, sourceBinding, op.operationId);
      if (existing) {
        if (existing.identity_digest !== identity) throw new Error("operation_payload_conflict");
        return this.toRecord(existing, { claimPrepare: true });
      }
      this.supersedeInFlight(accountId, sourceBinding, captured, op.action, "owner_or_turn_changed");
      const phase: OperationPhase = this.targetIsDead(accountId, sourceBinding, captured, op.action)
        ? "rejected"
        : "prepared";
      this.db
        .prepare(
          `INSERT INTO operations(
            account_id, source_binding, operation_id, action, payload_digest, identity_digest,
            captured_json, phase, result_evidence
          ) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          accountId,
          sourceBinding,
          op.operationId,
          op.action,
          op.payloadDigest,
          identity,
          JSON.stringify(captured),
          phase,
          phase === "rejected" ? "owner_changed" : null,
        );
      const row = this.select(accountId, sourceBinding, op.operationId);
      if (!row) throw new Error("codex_operation_missing");
      return this.toRecord(row, { claimPrepare: true });
    });
  }

  markDispatching(operationId: string): OperationRecord {
    return this.immediate(() => {
      const row = this.requireRow(operationId);
      if (row.phase !== "prepared") return this.toRecord(row, { justDispatched: false });
      this.db
        .prepare(
          "UPDATE operations SET phase=? WHERE account_id=? AND source_binding=? AND operation_id=? AND phase=?",
        )
        .run("dispatching", row.account_id, row.source_binding, row.operation_id, "prepared");
      this.dispatched.add(this.rowKey(row));
      const next = this.select(row.account_id, row.source_binding, row.operation_id);
      if (!next) throw new Error("codex_operation_missing");
      return this.toRecord(next, { justDispatched: true });
    });
  }

  accept(operationId: string): OperationRecord {
    return this.setPhase(operationId, (row) =>
      row.phase === "dispatching" || row.phase === "accepted" ? "accepted" : (row.phase as OperationPhase),
    );
  }

  complete(operationId: string, evidence: string): OperationRecord {
    const phase: OperationPhase = isInterruptedEvidence(evidence) ? "interrupted" : "completed";
    return this.setPhase(operationId, () => phase, evidence);
  }

  supersede(operationId: string, reason: string): OperationRecord {
    return this.setPhase(operationId, (row) => {
      if (RESULT_LOCKED.has(row.phase)) return row.phase as OperationPhase;
      return "superseded";
    }, reason);
  }

  get(operationId: string): OperationRecord | null {
    this.assertOpen();
    const row = this.lookup(operationId);
    return row ? this.toRecord(row, { claimPrepare: false }) : null;
  }

  reopen(): CodexOperationJournal {
    const filename = this.filename;
    this.close();
    return new CodexOperationJournal(filename);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    this.owner.close();
  }

  private immediate<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* transaction already closed */
      }
      throw error;
    }
  }

  private setPhase(
    operationId: string,
    nextPhase: (row: OperationRow) => OperationPhase,
    evidence?: string,
  ): OperationRecord {
    return this.immediate(() => {
      const row = this.requireRow(operationId);
      const phase = nextPhase(row);
      this.db
        .prepare(
          "UPDATE operations SET phase=?, result_evidence=? WHERE account_id=? AND source_binding=? AND operation_id=?",
        )
        .run(
          phase,
          evidence !== undefined ? evidence : row.result_evidence,
          row.account_id,
          row.source_binding,
          row.operation_id,
        );
      const next = this.select(row.account_id, row.source_binding, row.operation_id);
      if (!next) throw new Error("codex_operation_missing");
      return this.toRecord(next, { claimPrepare: false });
    });
  }

  private supersedeInFlight(
    accountId: string,
    sourceBinding: string,
    captured: OperationRecord["captured"],
    action: string,
    reason: string,
  ): void {
    for (const row of this.list(accountId, sourceBinding)) {
      if (!IN_FLIGHT.has(row.phase) || row.action !== action) continue;
      const prior = parseCaptured(row.captured_json);
      if (!scopesEqual(prior.scope, captured.scope) || sameTarget(prior, captured)) continue;
      this.db
        .prepare(
          "UPDATE operations SET phase=?, result_evidence=? WHERE account_id=? AND source_binding=? AND operation_id=?",
        )
        .run("superseded", reason, row.account_id, row.source_binding, row.operation_id);
    }
  }

  private targetIsDead(
    accountId: string,
    sourceBinding: string,
    captured: OperationRecord["captured"],
    action: string,
  ): boolean {
    return this.list(accountId, sourceBinding).some((row) => {
      if (!TARGET_DEAD.has(row.phase) || row.action !== action) return false;
      return sameTarget(parseCaptured(row.captured_json), captured);
    });
  }

  private toRecord(
    row: OperationRow,
    opts: { claimPrepare?: boolean; justDispatched?: boolean },
  ): OperationRecord {
    const key = this.rowKey(row);
    let reconcileOnly: boolean;
    if (opts.justDispatched) {
      reconcileOnly = false;
    } else if (row.phase !== "prepared") {
      reconcileOnly = true;
    } else if (opts.claimPrepare) {
      reconcileOnly = this.eligible.has(key);
      if (!reconcileOnly) this.eligible.add(key);
    } else {
      reconcileOnly = this.dispatched.has(key);
    }
    const captured = parseCaptured(row.captured_json);
    return {
      operationId: row.operation_id,
      accountId: row.account_id,
      sourceBinding: row.source_binding,
      payloadDigest: row.payload_digest,
      captured,
      phase: row.phase as OperationPhase,
      ...(row.result_evidence != null && row.result_evidence !== ""
        ? { resultEvidence: row.result_evidence }
        : {}),
      reconcileOnly,
    };
  }

  private requireRow(operationId: string): OperationRow {
    const row = this.lookup(operationId);
    if (!row) throw new Error("codex_operation_missing");
    return row;
  }

  private lookup(operationId: string): OperationRow | undefined {
    const rows = this.db
      .prepare(`SELECT ${OPERATION_COLUMNS} FROM operations WHERE operation_id=?`)
      .all(operationId) as OperationRow[];
    if (rows.length > 1) throw new Error("codex_operation_ambiguous");
    return rows.length === 1 ? rows[0] : undefined;
  }

  private select(
    accountId: string,
    sourceBinding: string,
    operationId: string,
  ): OperationRow | undefined {
    return this.db
      .prepare(
        `SELECT ${OPERATION_COLUMNS} FROM operations WHERE account_id=? AND source_binding=? AND operation_id=?`,
      )
      .get(accountId, sourceBinding, operationId) as OperationRow | undefined;
  }

  private list(accountId: string, sourceBinding: string): OperationRow[] {
    return this.db
      .prepare(`SELECT ${OPERATION_COLUMNS} FROM operations WHERE account_id=? AND source_binding=?`)
      .all(accountId, sourceBinding) as OperationRow[];
  }

  private rowKey(row: OperationRow): string {
    return `${row.account_id}\0${row.source_binding}\0${row.operation_id}`;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("codex_operation_closed");
  }
}
