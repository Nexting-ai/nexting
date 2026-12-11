import fs from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as Database } from "node:sqlite";
import type { SessionKeyStore } from "../e2e/key-store.js";
import { sealEnvelope, openEnvelope } from "../e2e/crypto.js";
export type ManagedHistoryEvent = { ownerEpoch: string; sessionId: string; seq: number };
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** A local encrypted projection, independent of the CLI's native persisted
 * transcript. Keys use the same account-scoped protected key persistence as
 * transport. Old owner generations are never reopened for execution. */
export class ManagedHistoryStore<Event extends ManagedHistoryEvent> {
  private readonly db: Database;
  private bytes: number;
  private closed = false;
  constructor(filename: string, private readonly keys: SessionKeyStore, private readonly scope: string, private readonly engine: "kimi" | "pi") {
    this.db = new DatabaseSync(filename); fs.chmodSync(filename, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events(owner TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL,
        revision INTEGER NOT NULL, sealed TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(owner,seq));
      CREATE INDEX IF NOT EXISTS session_events ON events(owner,session,seq);
      CREATE TABLE IF NOT EXISTS windows(owner TEXT NOT NULL,session TEXT NOT NULL,firstSeq INTEGER NOT NULL,
        PRIMARY KEY(owner,session));`);
    this.bytes = Number(this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS n FROM events").get()!.n);
  }
  private aad(owner: string, session: string, seq: number) { return JSON.stringify([`nexting-${this.engine}-history`, 1, this.scope, owner, session, seq]); }
  append(event: Event) {
    const cek = this.keys.cekFor(event.sessionId), revision = this.keys.currentRevision(event.sessionId);
    const sealed = sealEnvelope(JSON.stringify(event), cek, this.aad(event.ownerEpoch, event.sessionId, event.seq));
    const bytes = Buffer.byteLength(sealed);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR IGNORE INTO windows VALUES(?,?,?)").run(event.ownerEpoch, event.sessionId, event.seq);
      this.db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?)").run(event.ownerEpoch, event.sessionId, event.seq, revision, sealed, bytes);
      this.bytes += bytes;
      // Explicit retention boundary, never silently interpreted as full history.
      while (this.bytes > 256 * 1024 * 1024) {
        const oldest = this.db.prepare("SELECT rowid,bytes FROM events ORDER BY rowid LIMIT 1").get();
        if (!oldest) break;
        this.db.prepare("DELETE FROM events WHERE rowid=?").run(oldest.rowid); this.bytes -= Number(oldest.bytes);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  page(owner: string, session: string, options: { sinceSeq?: number; beforeSeq?: number; limit?: number } = {}) {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const before = options.beforeSeq ?? Number.MAX_SAFE_INTEGER, since = options.sinceSeq ?? 0;
    const rows = this.db.prepare("SELECT seq,revision,sealed FROM events WHERE owner=? AND session=? AND seq<? AND seq>? ORDER BY seq DESC LIMIT ?")
      .all(owner, session, before, since, limit + 1);
    const omitted = rows.length > limit; if (omitted) rows.pop();
    rows.reverse();
    const events = rows.map(row => {
      const cek = this.keys.cekForRevision(session, Number(row.revision));
      if (!cek) throw new Error(`${this.engine}_history_key_unavailable`);
      return JSON.parse(openEnvelope(String(row.sealed), cek, this.aad(owner, session, Number(row.seq)))) as Event;
    });
    const first = events[0]?.seq;
    const earliest = this.db.prepare("SELECT MIN(seq) AS n FROM events WHERE owner=? AND session=?").get(owner, session)?.n;
    const initial = this.db.prepare("SELECT firstSeq FROM windows WHERE owner=? AND session=?").get(owner, session)?.firstSeq;
    return { events, omitted, beforeSeq: first ?? before, hasMoreBefore: first !== undefined && Number(earliest) < first,
      historyComplete: initial !== undefined && earliest === initial, windowStartSeq: earliest === null ? 0 : Number(earliest) };
  }
  close() { if (!this.closed) { this.closed = true; this.db.close(); } }
}
