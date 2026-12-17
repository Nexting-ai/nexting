import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { SCHEDULER_ENGINES, tracksSessionUsage } from "./types.js";

export type { LedgerEvent } from "../portable/events.js";
import type { LedgerEvent } from "../portable/events.js";
type LedgerSubscriber = (event: LedgerEvent) => void;

const VALID_ENGINES = new Set<string>(SCHEDULER_ENGINES);
const VALID_STEP_KINDS = new Set<string>(["plan", "research", "code", "write", "review", "test", "external", "gate"]);
const VALID_STEP_SIZES = new Set<string>(["S", "M", "L"]);
const VALID_STEP_STATUSES = new Set<string>(["wait", "queued", "run", "done", "failed", "you"]);
const VALID_STEP_ORIGINS = new Set<string>(["plan", "gate", "redo", "replan", "next"]);
const VALID_ASK_REASONS = new Set<string>(["accept", "redo_limit", "budget", "bad_check", "timeout", "scope", "dep"]);
const VALID_BREACH_KINDS = new Set<string>(["late", "scope", "check", "you"]);
const VALID_MADE_BY = new Set<string>(["owner", "next", "you"]);
const VALID_NATURES = new Set<string>(["返工", "新要求", "rework", "new_request"]);
export const MAX_LEDGER_STEPS = 4_096;

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): boolean => v === undefined || typeof v === "string";
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isEngine = (v: unknown): boolean => typeof v === "string" && VALID_ENGINES.has(v);

const validUsage = (u: unknown): boolean =>
  u === undefined || u === null || (obj(u) && fin(u.input) && fin(u.cacheRead) && fin(u.cacheWrite) && fin(u.output));

const validOrder = (o: unknown): boolean =>
  o === undefined || (
    obj(o) && isStr(o.goal) && isStr(o.deliverable) &&
    isStrArr(o.done) && isStrArr(o.scope) && isStrArr(o.askWhen)
  );

const validCheck = (c: unknown): boolean =>
  c === undefined || (obj(c) && typeof c.pass === "boolean" && isStrArr(c.problems) && (c.asks === undefined || isStrArr(c.asks)));

const validVerify = (v: unknown): boolean =>
  v === undefined || (obj(v) && (v.ok === null || typeof v.ok === "boolean") && isStrArr(v.facts));

const validWindow = (w: unknown): boolean =>
  obj(w) && str(w.id) && typeof w.label === "string" &&
  (w.usedPercent === null || fin(w.usedPercent)) &&
  (w.resetsAt === null || fin(w.resetsAt)) &&
  fin(w.lengthMinutes) && w.lengthMinutes > 0;

function hasInputCycle(steps: Record<string, unknown>[]): boolean {
  const color = new Uint8Array(steps.length);
  const dfs = (node: number): boolean => {
    color[node] = 1;
    const deps = steps[node]!.inputs as number[];
    for (const dep of deps) {
      if (color[dep] === 1) return true;
      if (color[dep] === 0 && dfs(dep)) return true;
    }
    color[node] = 2;
    return false;
  };
  for (let i = 0; i < steps.length; i++) {
    if (color[i] === 0 && dfs(i)) return true;
  }
  return false;
}

function validStepList(steps: unknown): boolean {
  if (!Array.isArray(steps) || steps.length > MAX_LEDGER_STEPS) return false;
  const ids = new Set<string>();
  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx];
    if (!obj(s) || !str(s.id) || s.id.length > 200 || ids.has(s.id)) return false;
    ids.add(s.id);
    if (typeof s.i !== "number" || !Number.isInteger(s.i) || s.i !== idx) return false;
    if (!isStr(s.act) || !isStr(s.brief) || !isStr(s.acceptance)) return false;
    if (!optStr(s.out) || !optStr(s.detail) || !optStr(s.error) || !optStr(s.live) || !optStr(s.why) || !optStr(s.proposedWhy) || !optStr(s.dep) || !optStr(s.holdId) || !optStr(s.model)) return false;
    if (!str(s.kind) || !VALID_STEP_KINDS.has(s.kind)) return false;
    if (!str(s.size) || !VALID_STEP_SIZES.has(s.size)) return false;
    if (!str(s.status) || !VALID_STEP_STATUSES.has(s.status)) return false;
    if (!Array.isArray(s.inputs)) return false;
    for (const inp of s.inputs) {
      if (typeof inp !== "number" || !Number.isInteger(inp) || inp < 0 || inp >= steps.length || inp === idx) return false;
    }
    if (s.proposed !== undefined && !isEngine(s.proposed)) return false;
    if (s.engine !== undefined && !isEngine(s.engine)) return false;
    if (s.proposedBy !== undefined && !isEngine(s.proposedBy)) return false;
    if (s.retryOn !== undefined && !isEngine(s.retryOn)) return false;
    if (s.avoid !== undefined && (!Array.isArray(s.avoid) || !s.avoid.every(isEngine))) return false;
    if (s.origin !== undefined && (typeof s.origin !== "string" || !VALID_STEP_ORIGINS.has(s.origin))) return false;
    if (s.reason !== undefined && (typeof s.reason !== "string" || !VALID_ASK_REASONS.has(s.reason))) return false;
    if (s.nature !== undefined && (typeof s.nature !== "string" || !VALID_NATURES.has(s.nature))) return false;
    if (s.changed !== undefined && !isStrArr(s.changed)) return false;
    if (s.outside !== undefined && !isStrArr(s.outside)) return false;
    if (!validUsage(s.usage) || !validCheck(s.check) || !validVerify(s.verify)) return false;
  }
  return !hasInputCycle(steps as Record<string, unknown>[]);
}

function validateAndRepairKnownShape(rec: Record<string, unknown>): { ok: boolean; repaired: boolean } {
  switch (rec.type) {
    case "budget.handoff_rejected":
    case "budget.handoff_accepted":
    case "budget.operation_cancelled":
      return { ok: str(rec.taskId) && str(rec.operationId) && str(rec.dispatchId), repaired: false };
    case "budget.released":
      return { ok: rec.reissue === undefined || (rec.reason === "refused" && str(rec.executorDigest) &&
        obj(rec.reissue) && str(rec.reissue.previousDispatchId) && str(rec.reissue.queueTicketDigest) &&
        /^[a-f0-9]{64}$/.test(rec.reissue.queueTicketDigest) && !("queueTicket" in rec.reissue)), repaired: false };
    case "budget.queue_revoked":
    case "budget.queue_enqueued":
      return { ok: (rec.reason === undefined || (rec.type === "budget.queue_revoked" &&
          (rec.reason === "stale_revision" || rec.reason === "cancelled"))) &&
        str(rec.taskId) && str(rec.operationId) && str(rec.previousDispatchId) &&
        str(rec.queueTicketDigest) && /^[a-f0-9]{64}$/.test(rec.queueTicketDigest) && !("queueTicket" in rec), repaired: false };
    case "budget.run_started":
      return {
        ok: tracksSessionUsage(rec.engine) && str(rec.receiptId) && str(rec.taskId) && str(rec.nativeSessionId) &&
          (rec.category === "execution" || rec.category === "scheduler" || rec.category === "verification") &&
          optStr(rec.stepId) && (rec.countInWork === undefined || rec.countInWork === true),
        repaired: false,
      };
    case "mode.set": return { ok: rec.mode === "dryrun" || rec.mode === "confirm" || rec.mode === "auto", repaired: false };
    case "prefs.set": return { ok: obj(rec.prefs), repaired: false };
    case "pick.set": return { ok: Array.isArray(rec.picked), repaired: false };
    case "engine.down": return { ok: isEngine(rec.engine) && fin(rec.until) && isStr(rec.why), repaired: false };
    case "work.created":
      return {
        ok: str(rec.id) && isStr(rec.text) && str(rec.workdir) &&
          optStr(rec.cwd) &&
          (rec.prefer === undefined || isEngine(rec.prefer) || (Array.isArray(rec.prefer) && rec.prefer.every(isEngine))) &&
          (rec.lockedOwner === undefined || isEngine(rec.lockedOwner)) &&
          optStr(rec.model) &&
          optStr(rec.reviewModel) &&
          (rec.budget === undefined || fin(rec.budget)) &&
          (rec.replaces === undefined || isStr(rec.replaces)) &&
          (rec.decidedBy === undefined || isStr(rec.decidedBy)),
        repaired: false,
      };
    case "work.planning": return { ok: str(rec.id) && isEngine(rec.engine) && isStr(rec.why), repaired: false };
    case "work.promising": return { ok: str(rec.id) && isEngine(rec.engine), repaired: false };
    case "work.promised":
    case "work.replan":
    case "work.go":
    case "work.done": return { ok: str(rec.id), repaired: false };
    case "work.cancelled": return { ok: str(rec.id) && (rec.holdIds === undefined || isStrArr(rec.holdIds)), repaired: false };
    case "work.planned":
      return { ok: str(rec.id) && validStepList(rec.steps) && validOrder(rec.order) && validUsage(rec.usage), repaired: false };
    case "work.plan_failed": return { ok: str(rec.id) && isStr(rec.error), repaired: false };
    case "work.change": return { ok: str(rec.workId) && isStr(rec.text), repaired: false };
    case "work.steps": return { ok: str(rec.workId) && validStepList(rec.steps), repaired: false };
    case "work.budget": return { ok: str(rec.id) && fin(rec.budget), repaired: false };
    case "work.verdict": return { ok: str(rec.id) && (rec.verdict === "good" || rec.verdict === "edit" || rec.verdict === "redo"), repaired: false };
    case "work.owner": return { ok: str(rec.id) && isEngine(rec.engine) && isStr(rec.why), repaired: false };
    // The first decision of who does a piece of work, with who made it and (when the host supplies them) the facts it was made on.
    case "work.decided": return { ok: str(rec.id) && isEngine(rec.engine) && isStr(rec.by) && isStr(rec.why) && (rec.model === undefined || isStr(rec.model)) && (rec.facts === undefined || isStr(rec.facts)) && (rec.replaces === undefined || isStr(rec.replaces)), repaired: false };
    // The user handed the work to someone else.
    case "work.override": return { ok: str(rec.id) && isEngine(rec.to) && (rec.from === null || rec.from === undefined || isEngine(rec.from)) && (rec.when === "before" || rec.when === "during" || rec.when === "after") && (rec.model === undefined || isStr(rec.model)), repaired: false };
    // The user's thumbs up / down on who it was given to; null takes it back.
    case "work.rated": return { ok: str(rec.id) && (rec.rating === "up" || rec.rating === "down" || rec.rating === null) && isEngine(rec.engine) && (rec.want === undefined || isEngine(rec.want)), repaired: false };
    case "work.reopened":
      return {
        ok: str(rec.id) && isStr(rec.text) && (rec.n === undefined || fin(rec.n)) && (rec.steps === undefined || validStepList(rec.steps)),
        repaired: false,
      };
    case "work.cant": return { ok: str(rec.id) && isEngine(rec.engine), repaired: false };
    case "work.scope": return { ok: str(rec.id) && isStrArr(rec.add), repaired: false };
    case "step.queued": return { ok: str(rec.workId) && str(rec.stepId) && isStr(rec.why) && (rec.until === undefined || rec.until === null || fin(rec.until)), repaired: false };
    case "step.started":
      return {
        ok: str(rec.workId) && str(rec.stepId) && isEngine(rec.engine) &&
          optStr(rec.model) &&
          (rec.hold === undefined || (obj(rec.hold) && str(rec.hold.id) && isEngine(rec.hold.engine) && (rec.hold.size === "S" || rec.hold.size === "M" || rec.hold.size === "L"))),
        repaired: false,
      };
    case "step.flaky":
    case "step.avoid":
    case "step.timeout": return { ok: str(rec.workId) && str(rec.stepId) && isEngine(rec.engine) && optStr(rec.holdId), repaired: false };
    case "step.done":
      return {
        ok: str(rec.workId) && str(rec.stepId) &&
          optStr(rec.out) && optStr(rec.detail) && optStr(rec.holdId) &&
          (rec.unbookedTokens === undefined || fin(rec.unbookedTokens)) &&
          (rec.costUsd === undefined || rec.costUsd === null || fin(rec.costUsd)) &&
          (rec.nature === undefined || (typeof rec.nature === "string" && VALID_NATURES.has(rec.nature))) &&
          validUsage(rec.usage) && validCheck(rec.check) && validVerify(rec.verify) &&
          (rec.changed === undefined || isStrArr(rec.changed)) &&
          (rec.outside === undefined || isStrArr(rec.outside)),
        repaired: false,
      };
    case "step.gate": return { ok: str(rec.workId) && str(rec.stepId), repaired: false };
    case "step.retry": return { ok: str(rec.workId) && str(rec.stepId) && optStr(rec.holdId), repaired: false };
    case "gate.approved":
      return {
        ok: str(rec.workId) && str(rec.stepId) &&
          (rec.budget === undefined || fin(rec.budget)) &&
          (rec.scopeAdd === undefined || isStrArr(rec.scopeAdd)),
        repaired: false,
      };
    case "step.failed": return { ok: str(rec.workId) && str(rec.stepId) && isStr(rec.error) && optStr(rec.holdId), repaired: false };
    case "promise.made":
      return {
        ok: str(rec.id) && str(rec.who) && str(rec.make) &&
          optStr(rec.cwd) &&
          (rec.madeBy === undefined || (typeof rec.madeBy === "string" && VALID_MADE_BY.has(rec.madeBy))) &&
          (rec.minutes === undefined || fin(rec.minutes)) &&
          (rec.by === undefined || fin(rec.by)) &&
          (rec.touch === undefined || isStrArr(rec.touch)) &&
          (rec.given === undefined || isStrArr(rec.given)),
        repaired: false,
      };
    case "promise.revised":
      return {
        ok: str(rec.id) && optStr(rec.who) && optStr(rec.make) && optStr(rec.why) && optStr(rec.reviser) &&
          (rec.minutes === undefined || fin(rec.minutes)) &&
          (rec.by === undefined || fin(rec.by)) &&
          (rec.touch === undefined || isStrArr(rec.touch)) &&
          (rec.given === undefined || isStrArr(rec.given)),
        repaired: false,
      };
    case "promise.kept":
      return { ok: str(rec.id) && (rec.usedMs === undefined || fin(rec.usedMs)), repaired: false };
    case "promise.dropped": return { ok: str(rec.id) && optStr(rec.why) && optStr(rec.reviser), repaired: false };
    case "promise.reopened": return { ok: str(rec.id) && (rec.minutes === undefined || fin(rec.minutes)) && optStr(rec.text), repaired: false };
    case "promise.breach":
      return { ok: str(rec.id) && typeof rec.kind === "string" && VALID_BREACH_KINDS.has(rec.kind) && isStr(rec.text), repaired: false };
    case "tide.observed": {
      if (!isEngine(rec.engine) || !obj(rec.snapshot) || !Array.isArray(rec.snapshot.windows)) {
        return { ok: false, repaired: false };
      }
      const rawWindows = rec.snapshot.windows;
      const goodWindows = rawWindows.filter(validWindow);
      if (rawWindows.length > 0 && goodWindows.length === 0) {
        return { ok: false, repaired: false };
      }
      if (goodWindows.length !== rawWindows.length) {
        rec.snapshot = { ...rec.snapshot, windows: goodWindows };
        return { ok: true, repaired: true };
      }
      return { ok: true, repaired: false };
    }
    case "tide.hold": return { ok: obj(rec.hold) && str(rec.hold.id) && isEngine(rec.hold.engine) && (rec.hold.size === "S" || rec.hold.size === "M" || rec.hold.size === "L"), repaired: false };
    case "tide.hold_end":
    case "tide.hold_settled": return { ok: str(rec.holdId), repaired: false };
    case "tide.exhausted": return { ok: isEngine(rec.engine) && fin(rec.until), repaired: false };
    case "tide.read_failed": return { ok: isEngine(rec.engine), repaired: false };
    default: return { ok: true, repaired: false };
  }
}

function parseLedgerRecord(rawLine: string): { event: LedgerEvent; repaired: boolean } | null {
  let decoded: unknown;
  try { decoded = JSON.parse(rawLine); } catch { decoded = null; }
  if (!obj(decoded)) return null;
  if (typeof decoded.seq !== "number" || !Number.isSafeInteger(decoded.seq) || decoded.seq <= 0) return null;
  if (!fin(decoded.at) || typeof decoded.type !== "string" || !decoded.type.trim()) return null;
  const check = validateAndRepairKnownShape(decoded);
  return check.ok ? { event: decoded as LedgerEvent, repaired: check.repaired } : null;
}

// Keep the bounded set of reusable lock files out of exported run directories.
// Unix workers may inherit different TMPDIR values for the same ledger.
function ledgerLockPath(file: string) {
  const uid = process.getuid?.();
  const dir = path.join(uid === undefined ? tmpdir() : "/tmp", `nexting-ledger-locks-${uid ?? "user"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)))
    throw new Error("unsafe_ledger_lock_directory");
  const canonical = existsSync(file) ? realpathSync.native(file)
    : path.join(realpathSync.native(path.dirname(file)), path.basename(file));
  const stripe = createHash("sha256").update(canonical).digest("hex").slice(0, 2);
  return path.join(dir, stripe + ".lock");
}

export class Ledger {
  private readonly records: LedgerEvent[] = [];
  private readonly subscribers = new Set<LedgerSubscriber>();
  private nextSeq = 1;
  private diskOffset = 0;
  private locked = false;

  constructor(readonly file: string | null) {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file)) this.transaction(() => {});
  }

  // SQLite holds only the OS writer lock. JSONL remains the source of truth.
  // A dead writer loses its lock automatically, without stale-file deletion.
  private transaction(commit: () => void) {
    if (!this.file || this.locked) return commit();
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const lock = new DatabaseSync(ledgerLockPath(this.file));
    try {
      lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      this.locked = true;
      this.syncFromDisk(this.file);
      commit();
    } finally {
      this.locked = false;
      lock.close();
    }
  }

  private syncFromDisk(file: string) {
    const size = existsSync(file) ? statSync(file).size : 0;
    if (size === this.diskOffset) return;
    if (size < this.diskOffset) throw new Error("ledger_truncated");
    const tail = Buffer.alloc(size - this.diskOffset);
    const fd = openSync(file, "r");
    try {
      let read = 0;
      while (read < tail.length) {
        const count = readSync(fd, tail, read, tail.length - read, this.diskOffset + read);
        if (!count) throw new Error("ledger_short_read");
        read += count;
      }
    } finally { closeSync(fd); }
    const raw = tail.toString("utf8");
    const additions: LedgerEvent[] = [];
    const lines = raw.split(/\r?\n/);
    let needsRepair = !raw.endsWith("\n");
    if (!raw.endsWith("\n") && lines.length > 0) {
      // Every committed record ends with '\n'. Drop any unterminated tail line
      // even if a partial write stopped at a closing brace before '\n' landed.
      lines.pop();
    }
    let lastSeq = this.nextSeq - 1;
    for (let idx = 0; idx < lines.length; idx++) {
      const trimmed = lines[idx]!.trim();
      if (!trimmed) {
        if (idx < lines.length - 1) needsRepair = true;
        continue;
      }
      const parsed = parseLedgerRecord(trimmed);
      if (!parsed || parsed.event.seq <= lastSeq) {
        needsRepair = true;
        continue;
      }
      if (parsed.repaired) needsRepair = true;
      lastSeq = parsed.event.seq;
      additions.push(parsed.event);
    }
    if (needsRepair) {
      const tmp = `${file}.${process.pid}.${Date.now()}.repair.tmp`;
      const valid = [...this.records, ...additions];
      const normalized = valid.length ? valid.map(r => JSON.stringify(r)).join("\n") + "\n" : "";
      try {
        writeFileSync(tmp, normalized, { mode: 0o600 });
        renameSync(tmp, file);
      } catch (error) {
        try { unlinkSync(tmp); } catch { /* no temporary file */ }
        throw error;
      }
      this.diskOffset = Buffer.byteLength(normalized);
    } else this.diskOffset = size;
    for (const record of additions) this.records.push(record);
    this.nextSeq = lastSeq + 1;
  }

  all(): readonly LedgerEvent[] {
    if (this.file && !this.locked && (existsSync(this.file) ? statSync(this.file).size : 0) !== this.diskOffset)
      this.transaction(() => {});
    return this.records;
  }

  private readonly notifications: { event: LedgerEvent; isolateErrors: boolean }[] = [];
  private isolateErrors = false;
  private deferring = false;

  get notificationsPending() { return this.deferring; }

  /** Flush in append order, including events produced by a subscriber. */
  withDeferredNotifications(commit: () => void, isolateErrors = false, deferFlush = false) {
    const outer = this.deferring;
    const previous = this.isolateErrors;
    this.deferring = true;
    this.isolateErrors = previous || isolateErrors;
    try {
      this.transaction(commit);
    } finally {
      this.deferring = outer;
      this.isolateErrors = previous;
      if (!outer) {
        if (deferFlush) queueMicrotask(() => this.flush());
        else this.flush();
      }
    }
  }

  private flush() {
    if (this.deferring || !this.notifications.length) return;
    this.deferring = true;
    try {
      for (const notification of this.notifications) {
        for (const listener of this.subscribers) {
          try { listener(notification.event); }
          catch (error) {
            if (!notification.isolateErrors) throw error;
          }
        }
      }
    } finally {
      this.notifications.length = 0;
      this.deferring = false;
    }
  }

  append(type: string, payload: Record<string, unknown> = {}, timestamp = Date.now(), onPersisted?: () => void): LedgerEvent {
    let entry!: LedgerEvent;
    this.withDeferredNotifications(() => {
      entry = { ...payload, seq: this.nextSeq, at: Number.isFinite(timestamp) ? timestamp : Date.now(), type };
      if (this.file) {
        const line = JSON.stringify(entry) + "\n";
        // Fail closed if a writer outside the lock changed the verified tail.
        if ((existsSync(this.file) ? statSync(this.file).size : 0) !== this.diskOffset)
          throw new Error("budget_revision_conflict");
        appendFileSync(this.file, line, { mode: 0o600 });
        this.diskOffset += Buffer.byteLength(line);
      }
      this.nextSeq++;
      this.records.push(entry);
      onPersisted?.();
      const notify = { event: entry, isolateErrors: this.isolateErrors };
      if (type === "operation.sending" || type === "local.budget") {
        queueMicrotask(() => { this.notifications.push(notify); this.flush(); });
      } else this.notifications.push(notify);
    });
    return entry;
  }

  subscribe(listener: LedgerSubscriber): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }
}
