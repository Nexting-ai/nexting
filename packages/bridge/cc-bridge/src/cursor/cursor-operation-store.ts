import type { CursorContinuationSettings } from "./cursor-continuation-settings.js";
import fs from "node:fs";
import path from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { DatabaseSync as DatabaseType } from "node:sqlite";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

export type CursorOperationPhase =
  | "prepared"
  | "creating"
  | "queued"
  | "dispatching"
  | "handedOff"
  | "forwarded" // A matching native Desktop receipt. No CLI execution binding.
  | "acceptedByACP"
  | "completed"
  | "failedBeforeHandoff"
  | "unknown";
export type CursorOperation = {
  intentId: string;
  submittedSessionId: string;
  canonicalSessionId: string | null;
  phase: CursorOperationPhase;
  failureCode?: string;
  userEchoPublished?: boolean;
  payload: Record<string, unknown>;
  preparedPrompt?: {
    sourceSettings?: CursorContinuationSettings;
    text: string;
    images: Array<{ data: string; mimeType: string }>;
    context?: string;
    contextImages?: Array<{ data: string; mimeType: string }>;
    contextCheckpoint?: CursorExecution["contextCheckpoint"];
  };
};
export type CursorExecution = {
  sessionId: string;
  originSessionId: string | null;
  /** The first write's lane remains stable while provisional/origin becomes canonical. */
  writeQueueId?: string;
  cwd: string;
  capabilityRevision: string;
  /** Durable preparation before any user prompt; first prompt claims the checkpoint once. */
  continuationPreparation?: { intentId: string; settings: CursorContinuationSettings; ready: boolean; firstPromptIntent?: string };
  contextCheckpoint?: {
    inode: string;
    offset: number;
    sha256: string;
    eventCount: number;
  };
};

/** Encrypted archive of bodies the current device identity cannot open. */
export type CursorJournalQuarantine = {
  path: string;
  operationPhases: Record<string, number>;
  executions: number;
  outbox: number;
};

const JOURNAL_SCHEMA = `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS operations(intent_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, phase TEXT NOT NULL, canonical_id TEXT, body TEXT NOT NULL, user_echo INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS executions(session_id TEXT PRIMARY KEY, origin_id TEXT UNIQUE, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS streams(session_id TEXT PRIMARY KEY, epoch TEXT NOT NULL, sequence INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS quarantined_intents(intent_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS quarantined_sessions(session_id TEXT PRIMARY KEY);`;

/** Cursor's local execution journal. The device identity encrypts private bodies;
 * SQLite commits identity/dispatch boundaries before any external side effect.
 * A live process lock fences a second writer; a crashed writer never replays an
 * operation which might already have crossed the ACP boundary. */
export class CursorOperationStore {
  private readonly db: DatabaseType;
  private readonly key: Buffer;
  private readonly owner: DatabaseType;
  private closed = false;
  private historyFailed = false;
  private readonly activeHistoryCaptures = new Set<string>();
  /** Set when unreadable bodies were archived, retaining durable replay fences. */
  readonly quarantined: CursorJournalQuarantine | null;

  constructor(filename: string, identitySecret: string, private readonly retainHistory = false) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.key = createHash("sha256")
      .update("nexting-cursor-operation-store-v1\0")
      .update(identitySecret)
      .digest();
    // A separate database holds a kernel-managed exclusive lock for this
    // process lifetime. SQLite releases it on crash; no stale PID deletion or
    // lease expiry can let two writers own the same execution journal.
    this.owner = new DatabaseSync(`${filename}.owner`);
    fs.chmodSync(`${filename}.owner`, 0o600);
    try {
      this.owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    } catch {
      this.owner.close();
      throw new Error("cursor_operation_writer_active");
    }
    let db: DatabaseType | undefined;
    try {
      db = openJournal(filename);
      if (retainHistory) db.exec(`CREATE TABLE IF NOT EXISTS native_history_coverage(session_id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_history_captures(intent_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_history(seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS native_history_session ON native_history(session_id,seq);`);
      let quarantined: CursorJournalQuarantine | null = null;
      // Preserve an encrypted archive before clearing unreadable bodies. Durable
      // fences survive the reset so old requests cannot execute a second time.
      if (!this.bodiesReadable(db)) {
        if (retainHistory) throw new Error("cursor_selfhost_history_corrupt");
        quarantined = quarantineJournal(db, filename);
      }
      this.db = db;
      this.quarantined = quarantined;
      if (retainHistory) this.assertSpoolCapacity();
      // A crash after dispatch began is ambiguous even if no stdout was seen.
      this.db.exec(
        "UPDATE operations SET phase='unknown' WHERE phase IN ('creating','dispatching','handedOff','acceptedByACP')",
      );
    } catch (error) {
      db?.close();
      this.owner.close();
      throw error;
    }
  }

  /** One sample body per table opens with this identity's key. */
  private bodiesReadable(db: DatabaseType): boolean {
    for (const table of ["executions", "operations", "outbox"] as const) {
      const row = db.prepare(`SELECT body FROM ${table} LIMIT 1`).get();
      if (!row) continue;
      try {
        this.open(String(row.body));
      } catch {
        return false;
      }
    }
    return true;
  }

  private seal(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      "base64",
    );
  }
  private open<T>(body: string): T {
    const bytes = Buffer.from(body, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      bytes.subarray(0, 12),
    );
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8"),
    ) as T;
  }
  get(intentId: string): CursorOperation | null {
    const row = this.db
      .prepare(
        "SELECT phase,canonical_id,body,user_echo FROM operations WHERE intent_id=?",
      )
      .get(intentId);
    return row
      ? {
          ...this.open<CursorOperation>(String(row.body)),
          phase: row.phase as CursorOperationPhase,
          canonicalSessionId: row.canonical_id as string | null,
          userEchoPublished: row.user_echo === 1,
        }
      : null;
  }
  isQuarantinedIntent(intentId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM quarantined_intents WHERE intent_id=?").get(intentId);
  }
  prepare(
    intentId: string,
    submittedSessionId: string,
    payload: Record<string, unknown>,
  ): { operation: CursorOperation; inserted: boolean } {
    if (this.isQuarantinedIntent(intentId))
      throw new Error("cursor_previous_delivery_unknown");
    const digest = createHash("sha256")
      .update(JSON.stringify({ submittedSessionId, payload }))
      .digest("hex");
    const prior = this.db
      .prepare("SELECT payload_hash FROM operations WHERE intent_id=?")
      .get(intentId);
    if (prior) {
      if (prior.payload_hash !== digest)
        throw new Error("cursor_intent_payload_conflict");
      return { operation: this.get(intentId)!, inserted: false };
    }
    const operation: CursorOperation = {
      intentId,
      submittedSessionId,
      canonicalSessionId: null,
      phase: "prepared",
      payload,
    };
    this.db
      .prepare(
        "INSERT INTO operations(intent_id,payload_hash,phase,canonical_id,body) VALUES(?,?,?,?,?)",
      )
      .run(intentId, digest, operation.phase, null, this.seal(operation));
    return { operation, inserted: true };
  }
  setPreparedPrompt(
    intentId: string,
    prompt: NonNullable<CursorOperation["preparedPrompt"]>,
  ): void {
    const operation = this.get(intentId);
    if (
      !operation ||
      !["prepared", "failedBeforeHandoff"].includes(operation.phase)
    )
      throw new Error("cursor_operation_not_preparable");
    this.db
      .prepare("UPDATE operations SET body=? WHERE intent_id=?")
      .run(this.seal({ ...operation, preparedPrompt: prompt }), intentId);
  }
  transition(intentId: string, phase: CursorOperationPhase, failureCode?: string): void {
    const prior = this.get(intentId);
    if (!prior || prior.phase === "completed" || prior.phase === "forwarded") return;
    if (this.retainHistory && phase === "completed") {
      const capture = this.historyCapture(intentId);
      if (capture && (this.historyFailed || capture.state !== "complete")) throw new Error("cursor_selfhost_history_incomplete");
    }
    // Only authoritative engine evidence can clarify ambiguous handoff.
    if (
      prior.phase === "unknown" &&
      !["acceptedByACP", "completed"].includes(phase)
    )
      return;
    if (
      prior.phase === "acceptedByACP" &&
      ["queued", "handedOff", "failedBeforeHandoff"].includes(phase)
    )
      return;
    const failure = phase === "failedBeforeHandoff" || phase === "unknown";
    this.db
      .prepare("UPDATE operations SET phase=?, body=? WHERE intent_id=?")
      .run(phase, this.seal({ ...prior,
        failureCode: failure ? failureCode ?? prior.failureCode : undefined,
      }), intentId);
  }
  /** Must commit before the adapter calls ACP prompt. If content and even its
   * error marker cannot be written later, this existing incomplete fence still
   * prevents a restart from presenting the committed prefix as full history. */
  beginPromptDispatch(intentId: string): void {
    if (!this.retainHistory) { this.transition(intentId, "dispatching"); return; }
    const operation = this.get(intentId);
    const sessionId = operation?.canonicalSessionId;
    if (!operation || operation.phase !== "queued" || !sessionId) throw new Error("cursor_operation_not_queued");
    const coverage = this.historyCoverage(sessionId);
    this.assertSpoolCapacity(1, 8192);
    if (this.historyCapture(intentId)) throw new Error("cursor_selfhost_history_incomplete");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO native_history_captures VALUES(?,?,?)")
        .run(intentId, sessionId, this.seal({ intentId, sessionId, state: "capturing" }));
      this.db.prepare("UPDATE native_history_coverage SET body=? WHERE session_id=?")
        .run(this.seal({ ...coverage, captureCount: coverage.captureCount + 1 }), sessionId);
      this.transition(intentId, "dispatching");
      this.db.exec("COMMIT");
      this.activeHistoryCaptures.add(intentId);
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  bind(intentId: string, execution: CursorExecution): void {
    const operation = this.get(intentId);
    if (!operation) throw new Error("cursor_operation_missing");
    const bound = this.execution(
      execution.originSessionId ?? execution.sessionId,
    );
    if (
      (bound && bound.sessionId !== execution.sessionId) ||
      (operation.canonicalSessionId &&
        operation.canonicalSessionId !== execution.sessionId)
    )
      throw new Error("cursor_binding_conflict");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO executions VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET body=excluded.body",
        )
        .run(
          execution.sessionId,
          execution.originSessionId,
          this.seal(execution),
        );
      // Existing executions may predate retention. Never invent coverage for
      // them just because a later command binds the same canonical identity.
      if (this.retainHistory && !bound) this.db.prepare("INSERT INTO native_history_coverage VALUES(?,?)")
        .run(execution.sessionId, this.seal({ sessionId: execution.sessionId, count: 0, captureCount: 0 }));
      this.db
        .prepare(
          "UPDATE operations SET canonical_id=?,phase=CASE WHEN phase='creating' THEN 'prepared' ELSE phase END WHERE intent_id=?",
        )
        .run(execution.sessionId, intentId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  execution(sessionOrOriginId: string): CursorExecution | null {
    const row = this.db
      .prepare("SELECT body FROM executions WHERE session_id=? OR origin_id=?")
      .get(sessionOrOriginId, sessionOrOriginId);
    return row ? this.open<CursorExecution>(String(row.body)) : null;
  }
  /** Only an unpublished, prompt-free preparation can be replaced after the
   * official CLI explicitly reports its volatile empty session missing. */
  recoverMissingPreparation(intentId: string, sessionId: string): void {
    const execution = this.execution(sessionId);
    const preparation = execution?.continuationPreparation;
    const original = preparation ? this.get(preparation.intentId) : null;
    const current = this.get(intentId);
    const bound = this.operations().filter(operation => operation.canonicalSessionId === sessionId);
    if (!preparation || preparation.ready || preparation.firstPromptIntent ||
        !original?.preparedPrompt?.sourceSettings || !original.preparedPrompt.contextCheckpoint ||
        !current || current.canonicalSessionId !== sessionId ||
        bound.some(operation => typeof operation.payload.opened !== "object" || operation.payload.opened === null ||
          (operation.payload.opened as Record<string, unknown>).prepareOnly !== true ||
          !["prepared", "failedBeforeHandoff"].includes(operation.phase)))
      throw new Error("cursor_missing_preparation_not_recoverable");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE operations SET canonical_id=NULL WHERE canonical_id=?").run(sessionId);
      this.db.prepare("UPDATE operations SET body=? WHERE intent_id=?").run(
        this.seal({ ...current, canonicalSessionId: null, preparedPrompt: original.preparedPrompt }), intentId);
      this.db.prepare("DELETE FROM executions WHERE session_id=?").run(sessionId);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  writeQueueKey(sessionId: string): string {
    const execution = this.execution(sessionId);
    return execution?.writeQueueId ?? execution?.originSessionId ?? sessionId;
  }
  executions(): CursorExecution[] {
    return this.db
      .prepare("SELECT body FROM executions ORDER BY rowid")
      .all()
      .map((row) => this.open<CursorExecution>(String(row.body)));
  }
  operations(): CursorOperation[] {
    return this.db
      .prepare("SELECT intent_id FROM operations ORDER BY rowid")
      .all()
      .map((row) => this.get(String(row.intent_id))!);
  }
  hasUnresolved(sessionId: string, exceptIntent?: string): boolean {
    if (this.db.prepare("SELECT 1 FROM quarantined_sessions WHERE session_id=?").get(sessionId)) return true;
    return this.db
      .prepare("SELECT intent_id FROM operations WHERE phase='unknown'")
      .all()
      .some((row) => {
        const operation = this.get(String(row.intent_id))!;
        return (
          (operation.canonicalSessionId === sessionId ||
            (!operation.canonicalSessionId &&
              operation.submittedSessionId === sessionId)) &&
          operation.intentId !== exceptIntent
        );
      });
  }
  stampEvent(frame: Record<string, unknown>): Record<string, unknown> {
    try { return this.stampEventUnsafe(frame); }
    catch (error) { if (this.retainHistory) this.historyFailed = true; throw error; }
  }
  private stampEventUnsafe(frame: Record<string, unknown>): Record<string, unknown> {
    const sessionId = String(frame.sessionId);
    const row = this.db
      .prepare("SELECT epoch,sequence FROM streams WHERE session_id=?")
      .get(sessionId);
    const epoch = String(row?.epoch ?? randomUUID());
    const sequence = Number(row?.sequence ?? 0) + 1;
    this.db
      .prepare(
        "INSERT INTO streams VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET sequence=excluded.sequence",
      )
      .run(sessionId, epoch, sequence);
    const event = {
      ...frame,
      eventId: randomUUID(),
      cursorStreamEpoch: epoch,
      cursorStreamSequence: sequence,
    };
    return {
      ...event,
      eventDigest: createHmac("sha256", this.key)
        .update(JSON.stringify(event))
        .digest("hex"),
    };
  }
  enqueueEvent(
    frame: Record<string, unknown>,
    original?: Record<string, unknown>,
    delivery?: {
      intentId: string;
      phase: CursorOperationPhase;
      userEcho?: boolean;
    },
  ): Record<string, unknown> {
    const event = { ...frame, eventId: frame.eventId ?? randomUUID() };
    if (this.retainHistory && this.historyFailed && (original?.kind === "content" || delivery && delivery.phase !== "unknown")) throw new Error("cursor_selfhost_history_incomplete");
    let began = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      began = true;
      this.db
        .prepare("INSERT INTO outbox(event_id,body) VALUES(?,?)")
        .run(String(event.eventId), this.seal({ frame: event, original }));
      if (this.retainHistory) this.assertSpoolCapacity();
      if (this.retainHistory && original?.kind === "content" && typeof original.sessionId === "string" &&
          this.db.prepare("SELECT 1 FROM native_history_coverage WHERE session_id=?").get(original.sessionId)) {
        const coverage = this.historyCoverage(original.sessionId);
        const payload = original.payload as Record<string, unknown> | undefined;
        const intentId = payload?.intentId;
        const capture = typeof intentId === "string" ? this.historyCapture(intentId) : null;
        if (!capture || capture.state !== "capturing" || capture.sessionId !== original.sessionId || !this.activeHistoryCaptures.has(String(intentId))) throw new Error("cursor_selfhost_history_incomplete");
        this.db.prepare("INSERT INTO native_history(session_id,event_id,body) VALUES(?,?,?)")
          .run(original.sessionId, String(event.eventId), this.seal(original));
        this.db.prepare("UPDATE native_history_coverage SET body=? WHERE session_id=?")
          .run(this.seal({ ...coverage, count: coverage.count + 1 }), original.sessionId);
      }
      if (this.retainHistory && delivery && ["completed", "failedBeforeHandoff"].includes(delivery.phase)) {
        const capture = this.historyCapture(delivery.intentId);
        if (capture && capture.state !== "complete") {
          if (!this.activeHistoryCaptures.has(delivery.intentId)) throw new Error("cursor_selfhost_history_incomplete");
          this.db.prepare("UPDATE native_history_captures SET body=? WHERE intent_id=?")
            .run(this.seal({ ...capture, state: "complete" }), delivery.intentId);
        }
      }
      if (delivery) this.transition(delivery.intentId, delivery.phase);
      if (delivery?.userEcho)
        this.db
          .prepare("UPDATE operations SET user_echo=1 WHERE intent_id=?")
          .run(delivery.intentId);
      this.db.exec("COMMIT");
      if (delivery && ["completed", "failedBeforeHandoff"].includes(delivery.phase)) this.activeHistoryCaptures.delete(delivery.intentId);
    } catch (error) {
      if (this.retainHistory) {
        this.historyFailed = true;
      }
      if (began) this.db.exec("ROLLBACK");
      throw error;
    }
    return event;
  }
  failHistoryCapture(): void { if (this.retainHistory) this.historyFailed = true; }
  recoveryOperations(after: number, limit = 4): { cursor: number; operations: CursorOperation[] } {
    if (!this.retainHistory || !Number.isSafeInteger(after) || after < 0 || limit < 1 || limit > 16) throw new Error("cursor_selfhost_recovery_invalid");
    const rows = this.db.prepare("SELECT rowid AS cursor,intent_id FROM operations WHERE rowid>? ORDER BY rowid LIMIT ?").all(after, limit);
    return { cursor: rows.length ? Number(rows.at(-1)!.cursor) : after, operations: rows.map(row => this.get(String(row.intent_id))!).filter(Boolean) };
  }
  private assertSpoolCapacity(extraCount = 0, extraBytes = 0): void {
    const row = this.db.prepare("SELECT count(*) AS n,sum(length(body)) AS bytes FROM outbox").get()!;
    if (Number(row.n) + extraCount > 4096 || Number(row.bytes ?? 0) + extraBytes > 32 * 1024 * 1024) throw new Error("cursor_selfhost_spool_capacity");
  }
  private historyCapture(intentId: string): { intentId: string; sessionId: string; state: "capturing" | "complete" } | null {
    const row = this.db.prepare("SELECT body FROM native_history_captures WHERE intent_id=?").get(intentId);
    if (!row) return null;
    try {
      const capture = this.open<{ intentId: string; sessionId: string; state: "capturing" | "complete" }>(String(row.body));
      if (capture.intentId !== intentId || typeof capture.sessionId !== "string" || !["capturing", "complete"].includes(capture.state)) throw new Error();
      return capture;
    } catch { throw new Error("cursor_selfhost_history_corrupt"); }
  }
  private historyCoverage(sessionId: string): { sessionId: string; count: number; captureCount: number } {
    if (!this.retainHistory || this.historyFailed) throw new Error("cursor_selfhost_history_unavailable");
    const row = this.db.prepare("SELECT body FROM native_history_coverage WHERE session_id=?").get(sessionId);
    if (!row) throw new Error("cursor_selfhost_history_unavailable");
    try {
      const coverage = this.open<{ sessionId: string; count: number; captureCount: number }>(String(row.body));
      if (coverage.sessionId !== sessionId || !Number.isSafeInteger(coverage.count) || coverage.count < 0 || !Number.isSafeInteger(coverage.captureCount) || coverage.captureCount < 0) throw new Error();
      return coverage;
    } catch { throw new Error("cursor_selfhost_history_corrupt"); }
  }
  /** A computer-owned transcript of actual forwarded native content. Read-only:
   * no ACP load/prompt, no approval cards, and no frozen continuation replay.
   * One MiB leaves room for base64 E2E overhead below the service's 2 MiB cap.
   * Oversized history is explicit until a bounded paging contract exists. */
  nativeHistory(sessionId: string, maxBytes = 1024 * 1024): Record<string, unknown>[] {
    const execution = this.execution(sessionId);
    if (!execution || execution.sessionId !== sessionId) throw new Error("cursor_selfhost_history_unavailable");
    const coverage = this.historyCoverage(sessionId);
    const captures = this.db.prepare("SELECT intent_id FROM native_history_captures WHERE session_id=?").all(sessionId);
    if (captures.length !== coverage.captureCount) throw new Error("cursor_selfhost_history_corrupt");
    if (captures.some(row => { const capture = this.historyCapture(String(row.intent_id)); return !capture || capture.sessionId !== sessionId || capture.state !== "complete"; })) throw new Error("cursor_selfhost_history_incomplete");
    const actual = this.db.prepare("SELECT count(*) AS n,sum(length(body)) AS bytes FROM native_history WHERE session_id=?").get(sessionId)!;
    if (Number(actual.n) !== coverage.count) throw new Error("cursor_selfhost_history_corrupt");
    if (coverage.count > 10000 || Number(actual.bytes ?? 0) > maxBytes * 2) throw new Error("cursor_selfhost_history_too_large");
    const result: Record<string, unknown>[] = [];
    let bytes = 2;
    for (const row of this.db.prepare("SELECT event_id,body FROM native_history WHERE session_id=? ORDER BY seq").all(sessionId)) {
      let frame: Record<string, unknown>;
      try { frame = this.open<Record<string, unknown>>(String(row.body)); } catch { throw new Error("cursor_selfhost_history_corrupt"); }
      if (frame.type !== "cursor_event" || frame.kind !== "content" || frame.sessionId !== sessionId || frame.eventId !== row.event_id ||
          typeof frame.payload !== "object" || !frame.payload || Array.isArray(frame.payload)) throw new Error("cursor_selfhost_history_corrupt");
      const payload = frame.payload as Record<string, unknown>;
      if (payload.kind !== "content" || payload.sessionId !== sessionId || typeof payload.block !== "object" || !payload.block || Array.isArray(payload.block)) throw new Error("cursor_selfhost_history_corrupt");
      bytes += Buffer.byteLength(JSON.stringify(payload)) + 1;
      if (bytes > maxBytes) throw new Error("cursor_selfhost_history_too_large");
      result.push(payload);
    }
    return result;
  }
  /** Self-hosted read-only paging. The boundary is an authenticated retained
   * event, not a mutable offset. Appends cannot move it; replacement is refused. */
  nativeHistoryPage(sessionId: string, before?: { kind: "native-v1"; sequence: number; eventId: string; digest: string }, maxBytes = 1024 * 1024): {
    events: Record<string, unknown>[]; before: { kind: "native-v1"; sequence: number; eventId: string; digest: string } | null;
  } {
    const execution = this.execution(sessionId);
    if (!execution || execution.sessionId !== sessionId) throw new Error("cursor_selfhost_history_unavailable");
    const coverage = this.historyCoverage(sessionId);
    const captures = this.db.prepare("SELECT intent_id FROM native_history_captures WHERE session_id=?").all(sessionId);
    if (captures.length !== coverage.captureCount) throw new Error("cursor_selfhost_history_corrupt");
    // A turn this process is still capturing is a live prefix: its remaining
    // events reach the phone live, in journal order, after this page. Only a
    // capture no live turn owns (a failure or a restart) leaves a gap.
    const live = (capture: { intentId: string; state: string }) =>
      capture.state === "capturing" && !this.historyFailed && this.activeHistoryCaptures.has(capture.intentId);
    if (captures.some(row => { const capture = this.historyCapture(String(row.intent_id)); return !capture || capture.sessionId !== sessionId || (capture.state !== "complete" && !live(capture)); })) throw new Error("cursor_selfhost_history_incomplete");
    const actual = this.db.prepare("SELECT count(*) AS n FROM native_history WHERE session_id=?").get(sessionId)!;
    if (Number(actual.n) !== coverage.count) throw new Error("cursor_selfhost_history_corrupt");
    const digest = (body: string) => createHash("sha256").update(body).digest("hex");
    if (before) {
      if (before.kind !== "native-v1" || !Number.isSafeInteger(before.sequence) || before.sequence <= 0 || typeof before.eventId !== "string" || typeof before.digest !== "string") throw new Error("cursor_selfhost_history_cursor_stale");
      const boundary = this.db.prepare("SELECT event_id,body FROM native_history WHERE session_id=? AND seq=?").get(sessionId, before.sequence);
      if (!boundary || boundary.event_id !== before.eventId || digest(String(boundary.body)) !== before.digest) throw new Error("cursor_selfhost_history_cursor_stale");
    }
    const rows = this.db.prepare("SELECT seq,event_id,body FROM native_history WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT 201").all(sessionId, before?.sequence ?? Number.MAX_SAFE_INTEGER);
    const events: Record<string, unknown>[] = []; let bytes = 2; let oldest: typeof rows[number] | undefined;
    for (const row of rows.slice(0, 200)) {
      let frame: Record<string, unknown>;
      try { frame = this.open<Record<string, unknown>>(String(row.body)); } catch { throw new Error("cursor_selfhost_history_corrupt"); }
      if (frame.type !== "cursor_event" || frame.kind !== "content" || frame.sessionId !== sessionId || frame.eventId !== row.event_id ||
          typeof frame.payload !== "object" || !frame.payload || Array.isArray(frame.payload)) throw new Error("cursor_selfhost_history_corrupt");
      const payload = frame.payload as Record<string, unknown>;
      if (payload.kind !== "content" || payload.sessionId !== sessionId || typeof payload.block !== "object" || !payload.block || Array.isArray(payload.block)) throw new Error("cursor_selfhost_history_corrupt");
      const event = { ...payload, historyEventId: frame.eventId };
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (bytes + size > maxBytes) {
        if (!events.length) throw new Error("cursor_selfhost_history_too_large");
        break;
      }
      bytes += size; events.push(event); oldest = row;
    }
    const more = rows.length > events.length;
    return { events: events.reverse(), before: more && oldest ? { kind: "native-v1", sequence: Number(oldest.seq), eventId: String(oldest.event_id), digest: digest(String(oldest.body)) } : null };
  }
  pendingEvents(): Record<string, unknown>[] {
    return this.pendingReplayRecords().map((record) => record.frame);
  }
  /** Cheap count of events Cloud has not acknowledged yet. */
  pendingOutboxCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n);
  }
  pendingReplayRecords(): Array<{
    frame: Record<string, unknown>;
    original?: Record<string, unknown>;
  }> {
    return this.db
      .prepare("SELECT body FROM outbox ORDER BY seq")
      .all()
      .map((row) => this.open(String(row.body)));
  }
  replaceEncodedEvent(
    frame: Record<string, unknown>,
    original: Record<string, unknown>,
  ): void {
    const body = this.seal({ frame, original });
    if (this.retainHistory) {
      const prior = this.db.prepare("SELECT length(body) AS bytes FROM outbox WHERE event_id=?").get(String(frame.eventId));
      this.assertSpoolCapacity(0, Buffer.byteLength(body) - Number(prior?.bytes ?? 0));
    }
    this.db.prepare("UPDATE outbox SET body=? WHERE event_id=?").run(body, String(frame.eventId));
  }
  acknowledge(eventId: string, sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT body FROM outbox WHERE event_id=?")
      .get(eventId);
    if (
      row &&
      this.open<{ frame: Record<string, unknown> }>(String(row.body)).frame
        .sessionId === sessionId
    ) {
      this.db.prepare("DELETE FROM outbox WHERE event_id=?").run(eventId);
      return true;
    }
    return false;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    this.owner.close();
  }
}

function openJournal(filename: string): DatabaseType {
  const db = new DatabaseSync(filename);
  try {
    fs.chmodSync(filename, 0o600);
    db.exec(JOURNAL_SCHEMA);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function quarantineJournal(
  db: DatabaseType,
  filename: string,
): CursorJournalQuarantine {
  const count = (table: string) =>
    Number(
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
    );
  const operationPhases: Record<string, number> = {};
  for (const row of db
    .prepare("SELECT phase, count(*) AS n FROM operations GROUP BY phase")
    .all() as Array<{ phase: string; n: number }>) {
    operationPhases[row.phase] = Number(row.n);
  }
  const executions = count("executions");
  const outbox = count("outbox");
  const target = `${filename}.unreadable-${Date.now()}-${randomUUID()}`;
  // VACUUM INTO includes committed WAL content. Never rename a live journal
  // across multiple filesystem operations: a crash could lose the replay fence.
  db.prepare("VACUUM INTO ?").run(target);
  fs.chmodSync(target, 0o600);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`INSERT OR IGNORE INTO quarantined_intents SELECT intent_id FROM operations;
      INSERT OR IGNORE INTO quarantined_sessions SELECT session_id FROM executions;
      INSERT OR IGNORE INTO quarantined_sessions SELECT origin_id FROM executions WHERE origin_id IS NOT NULL;
      INSERT OR IGNORE INTO quarantined_sessions SELECT canonical_id FROM operations WHERE canonical_id IS NOT NULL;
      DELETE FROM operations; DELETE FROM executions; DELETE FROM streams; DELETE FROM outbox;`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { path: target, operationPhases, executions, outbox };
}
