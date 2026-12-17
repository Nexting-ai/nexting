import { createHash } from "node:crypto";
import { formatSessionRefKey, stripProvenanceBanners, stripSnapshotBanners, estimateHandoffTokensV2, containsNegationOrBoundary,
  type SessionRef, type SessionSnapshotPortV2, type PortableSessionEvidenceItem } from "./portable/contracts-v2.js";
import fs from "node:fs";
import path from "node:path";
import type { SchedulerEngineId } from "./scheduler/types.js";
import { parseTestRegistry } from "./test-registry.js";

export const DEFAULT_CACHE_TTL_MS = 3_600_000;
export const CLAUDE_5M_CACHE_TTL_MS = 300_000;
export const CLAUDE_1H_CACHE_TTL_MS = 3_600_000;
export const CACHE_TTL_BY_ENGINE_MS: Partial<Record<SchedulerEngineId, number>> = {
  cc: CLAUDE_5M_CACHE_TTL_MS, codex: 3_600_000,
};

export function estimateCacheRemainingMs(card: Pick<SessionCard, "engine" | "lastActivityAt"> & { cacheTtlMs?: number },
  nowMs: number, fallbackTtlMs?: number): number {
  const ttl = card.cacheTtlMs ?? CACHE_TTL_BY_ENGINE_MS[card.engine] ?? fallbackTtlMs ?? DEFAULT_CACHE_TTL_MS;
  return Math.max(0, ttl - Math.max(0, nowMs - card.lastActivityAt));
}

export function formatCacheRemaining(ms: number): string {
  return ms <= 0 ? "cold" : ms < 60_000 ? "<1m" : `${Math.ceil(ms / 60_000)}m`;
}

export type SessionLifecycle = "working" | "waiting_user" | "idle_open" | "closed_recoverable" | "archived";
export type SessionCacheState = "hot" | "cold";
export type GitContext = { repoRoot: string; branch: string; worktree?: string };
/** Why a card is archived: the user archived it, or the agent deleted the native record so it can no longer be resumed. */
export type SessionArchiveReason = "user_archived" | "native_record_removed";
/** A directory change that more than one concurrent session could have made; never guessed onto one of them. */
export type AmbiguousFile = { path: string; candidateSessionIds: string[] };

export type SessionCard = {
  retrievalCues?: string;
  accountScope?: string | null;
  sessionId: string; engine: SchedulerEngineId; computerId: string; workspaceDir: string;
  model?: string;
  gitContext?: GitContext; workItemId?: string; activeTurnId?: string; lastHumanMessage: string | null;
  touchedFiles: string[]; linkedPullRequests: string[]; turnCount: number;
  contextTokens: number; cacheState: SessionCacheState; lastActivityAt: number; lifecycle: SessionLifecycle;
  archiveReason?: SessionArchiveReason;
  ambiguousFiles?: AmbiguousFile[];
};

export type SessionSeed = {
  accountScope?: string | null;
  sessionId: string; engine: SchedulerEngineId; computerId: string; workspaceDir: string;
  model?: string;
  gitContext?: GitContext; workItemId?: string; synthetic?: boolean;
};

const refKey = (ref: Pick<SessionSeed, "accountScope" | "computerId" | "engine" | "sessionId">) =>
  JSON.stringify([ref.accountScope ?? null, ref.computerId, ref.engine, ref.sessionId]);

export type SessionLifecycleEvent = Partial<SessionRef> & { turnId?: string } & (
  | (Partial<SessionSeed> & { type: "turn_started"; sessionId: string; turnId?: string; at?: number; humanMessage?: string | null; contextTokens?: number })
  | { type: "waiting_user"; sessionId: string; turnId?: string; at?: number }
  | {
      type: "turn_completed"; sessionId: string; turnId?: string; at?: number;
      toolEditedFiles?: readonly string[]; shellTouchedFiles?: readonly string[]; touchedFiles?: readonly string[];
      linkedPullRequests?: readonly string[]; contextTokens?: number; model?: string; workItemId?: string;
      ambiguousFiles?: readonly AmbiguousFile[];
    }
  | { type: "process_exited"; sessionId: string; at?: number }
  | { type: "window_closed"; sessionId: string; at?: number }
  | { type: "archived"; sessionId: string; at?: number }
  | { type: "native_record_removed"; sessionId: string; at?: number });

export type SessionSnapshotStoreOptions = {
  provenanceLabel?: string;
  accountScope?: string | null;
  cacheTtlMs?: number; now?: () => number;
  /** Directories registered for tests; a session started at or below one of them is excluded. */
  testRoots?: readonly string[];
  /**
   * Test registry file: `{ "roots": [...], "sessionIds": [...] }`, a JSON array of ids, or one id per line (`#` comments).
   * See `defaultTestRegistryPath()` for the machine-wide default location.
   */
  testRegistryPath?: string;
  /** Append-only JSONL journal; replayed on construction so closed cards survive a restart. */
  journalPath?: string;
};

export type SessionSnapshotFilter = {
  workspaceDir?: string; engines?: readonly SchedulerEngineId[]; lifecycles?: readonly SessionLifecycle[]; includeArchived?: boolean;
};

export interface SessionSnapshotReader {
  get(sessionId: string): SessionCard | undefined;
  getByRef?(ref: SessionRef): SessionCard | undefined;
  list(filter?: SessionSnapshotFilter): SessionCard[];
  stateEpoch?(): number;
}

const snapshotEpochGetters = new WeakMap<object, () => number>();

export function readSnapshotStateEpoch(reader: SessionSnapshotReader): number | null {
  const direct = (reader as { stateEpoch?: unknown }).stateEpoch;
  if (typeof direct === "function") return (direct as () => number).call(reader);
  const fn = snapshotEpochGetters.get(reader);
  return fn ? fn() : null;
}

const NOISE_PATTERNS: readonly RegExp[] = [
  /^<(?:dispatch-meta|tool-output|skill|command-name|command-message|local-command|system_message|system-reminder|automated-notification)\b/i,
  /^\[(?:skill|mode|模式)\s*[:：]/i, /^#\s*skill\b/i, /^---\s*\r?\nname:\s*[\w-]+[\s\S]*?\r?\n---/,
  /^\[(?:image|attachment|screenshot|photo)(?:\s*#?\d+)?(?:\s*[:：][^\]]*)?\]$/i,
  /^!\[[^\]]*\]\([^)]+\)$/, /^<image\b[^>]*>[\s\S]*<\/image>$/i,
  /^\[(?:system|auto-notification|automated|cron|scheduled|hook|message)\b[^\]]*\]/i,
  /^\[(?:synthetic-test|test-harness)\b/i, /\b__synthetic_session__\b/i,
  /^<(?:task-notification|bash-input|bash-stdout|bash-stderr|environment_context|user_instructions|turn_aborted|heartbeat|codex_internal_context|in-app-browser-context|external_[\w-]+|send_user_message_question_reply)\b/i,
  /^# AGENTS\.md instructions\b/i, /^Base directory for this skill:/i, /^This session is being continued from a previous conversation\b/i,
  /^\[Request interrupted by user\b/i, /^Caveat: The messages below were generated by the user while running local commands\b/i,
];
const SYNTHETIC_ID_RE = /^(?:__synthetic__|test-harness-|synthetic-)/i;
const SYNTHETIC_DIR_RE = /(?:^|\/)(?:__synthetic__|test-harness-fixtures)(?:\/|$)/i;

function pathKey(value: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

function isUnderRoot(dir: string, root: string): boolean {
  dir = pathKey(dir);
  root = pathKey(root);
  return dir === root || dir.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Normalized spellings of each root, plus its resolved path (native records carry e.g. a symlinked temp dir resolved). */
function expandRoots(raw: readonly unknown[], parents?: Map<string, string | null>): string[] {
  const roots = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) continue;
    roots.add(normalizeWorkspacePath(value));
    try { roots.add(normalizeWorkspacePath(fs.realpathSync.native(value))); } catch {
      // A missing root may later be created under a symlinked temp directory.
      if (!parents) continue;
      const dir = path.dirname(value);
      if (!parents.has(dir)) {
        try { parents.set(dir, fs.realpathSync.native(dir)); } catch { parents.set(dir, null); }
      }
      const parent = parents.get(dir);
      if (parent) roots.add(normalizeWorkspacePath(path.join(parent, path.basename(value))));
    }
  }
  return [...roots];
}

type JournalRecord =
  | { v: 1; kind: "register"; seed: SessionSeed; at: number }
  | { v: 1; kind: "event"; event: SessionLifecycleEvent }
  | { v: 1; kind: "exclude"; sessionId: string; key?: string };

// Registry arrays are shared by a reconciliation batch. Resolve the mutable session path on every lookup.
const expandedTestRoots = new WeakMap<readonly string[], { roots: readonly string[]; expanded: ReadonlySet<string> }>();

export function matchesTestRoot(dir: string, roots: readonly string[]): boolean {
  if (!dir || !roots.length) return false;
  const candidates = expandRoots([dir]);
  let cached = expandedTestRoots.get(roots);
  if (!cached || cached.roots.length !== roots.length || cached.roots.some((root, i) => root !== roots[i])) {
    cached = { roots: [...roots], expanded: new Set(expandRoots(roots, new Map()).map(pathKey)) };
    expandedTestRoots.set(roots, cached);
  }
  const { expanded } = cached;
  for (const candidate of candidates) {
    const key = pathKey(candidate);
    if (expanded.has(key)) return true;
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
      if (expanded.has(key.slice(0, i) || "/")) return true;
    }
  }
  return false;
}

function assertNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return Math.round(val);
}

/** Detects Windows drive/UNC paths so POSIX literal backslashes and trailing spaces are preserved accurately. */
export function isWindowsWorkspacePath(dir: string): boolean {
  const s = dir.trim();
  return /^[A-Za-z]:(?:[\\/]|$)/.test(s) || s.startsWith("\\\\") || /^\/\/[^/]+\/[^/]/.test(s);
}

export function normalizeWorkspacePath(dir: string): string {
  if (!dir || !dir.trim()) return "";
  if (isWindowsWorkspacePath(dir)) {
    const winNorm = path.win32.normalize(dir.trim().replace(/\//g, "\\")).replace(/\\/g, "/");
    return /^[A-Za-z]:\/$/.test(winNorm) ? winNorm : (winNorm.replace(/\/+$/, "") || "/");
  }
  const posixNorm = path.posix.normalize(dir);
  return posixNorm.length > 1 ? posixNorm.replace(/\/+$/, "") : posixNorm;
}

export function isSyntheticSession(candidate: { sessionId: string; workspaceDir?: string; synthetic?: boolean; humanMessage?: string | null }): boolean {
  if (candidate.synthetic || SYNTHETIC_ID_RE.test(candidate.sessionId.trim())) return true;
  if (candidate.workspaceDir && SYNTHETIC_DIR_RE.test(normalizeWorkspacePath(candidate.workspaceDir))) return true;
  if (typeof candidate.humanMessage !== "string") return false;
  const stripped = stripProvenanceBanners(candidate.humanMessage.trim()).trim();
  return Boolean(stripped && (/^\[(?:synthetic-test|test-harness)\b/i.test(stripped) || /\b__synthetic_session__\b/i.test(stripped)));
}

function displayMessage(text: string): string {
  return text.replace(/\s+/g, " ").slice(0, 2_000);
}

export function filterHumanMessage(raw: string | null | undefined, provenanceLabel?: string): string | null {
  const full = fullHumanMessage(raw, provenanceLabel);
  return full === null ? null : displayMessage(full);
}

export const cleanHumanMessage = fullHumanMessage;

export function fullHumanMessage(raw: string | null | undefined, provenanceLabel?: string): string | null {
  if (typeof raw !== "string") return null;
  const approved = stripProvenanceBanners(raw, provenanceLabel ? [provenanceLabel.trim()] : []).strippedText;
  // Only the built-in legacy labels may use the abbreviated snapshot form.
  const trimmed = stripSnapshotBanners(approved);
  return !trimmed || NOISE_PATTERNS.some(p => p.test(trimmed)) ? null : trimmed;
}

function mergeUniqueStrings(existing: readonly string[], additions: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>(existing), merged = [...existing];
  for (const list of additions) {
    for (const raw of list ?? []) {
      const cleaned = raw.replace(/\\/g, "/").trim();
      if (cleaned && !seen.has(cleaned)) { seen.add(cleaned); merged.push(cleaned); }
    }
  }
  return merged;
}

function mergeAmbiguous(existing: readonly AmbiguousFile[], additions: readonly AmbiguousFile[], owned: readonly string[]): AmbiguousFile[] {
  const byPath = new Map<string, Set<string>>();
  for (const entry of [...existing, ...additions]) {
    const key = entry.path.replace(/\\/g, "/").trim();
    if (!key || owned.includes(key)) continue;
    const ids = byPath.get(key) ?? new Set<string>();
    entry.candidateSessionIds.forEach(id => ids.add(id));
    byPath.set(key, ids);
  }
  return [...byPath].map(([p, ids]) => ({ path: p, candidateSessionIds: [...ids].sort() }));
}

type StoredCard = Omit<SessionCard, "cacheState" | "activeTurnId"> & { lastEventAt: number; activeTurnId: string | null; retiredTurnIds: Set<string> };

export class SessionSnapshotStore implements SessionSnapshotReader {
  private readonly provenanceLabel?: string;
  private readonly accountScope: string | null;
  private readonly constraints = new Map<string, Set<string>>();
  private readonly keysById = new Map<string, Set<string>>();
  private key(ref: Pick<SessionRef, "computerId" | "engine" | "sessionId">) {
    return refKey({ accountScope: this.accountScope, computerId: ref.computerId, engine: ref.engine, sessionId: ref.sessionId });
  }
  private save(key: string, card: StoredCard) {
    const keys = this.keysById.get(card.sessionId) ?? new Set<string>();
    keys.add(key);
    this.keysById.set(card.sessionId, keys);
    this.cards.set(key, card);
  }
  private uniqueKey(sessionId: string) {
    const keys = this.keysById.get(sessionId);
    return keys?.size === 1 ? [...keys][0] : undefined;
  }
  private readonly cards = new Map<string, StoredCard>();
  private readonly bound: boolean;
  private readonly syntheticIds = new Set<string>();
  private readonly syntheticRefs = new Set<string>();
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly testRoots: string[];
  private readonly testRegistryPath: string | null;
  private registryIds = new Set<string>();
  private registryRoots: string[] = [];
  private registryStamp = "";
  private readonly journalPath: string | null;
  private journalNeedsNewline = false;
  private replaying = false;
  private readonly pendingExcludes = new Map<string, string>();
  private epoch = 0;
  /** Journal lines skipped during replay because they were truncated or malformed. */
  readonly replaySkippedLines: number;

  stateEpoch(): number { return this.epoch; }
  private bumpEpoch(): void { this.epoch += 1; }

  constructor(options: SessionSnapshotStoreOptions = {}) {
    this.provenanceLabel = options.provenanceLabel;
    this.bound = options.accountScope !== undefined;
    this.accountScope = options.accountScope ?? null;
    this.cacheTtlMs = options.cacheTtlMs === undefined ? DEFAULT_CACHE_TTL_MS : assertNonNegFinite(options.cacheTtlMs, "cacheTtlMs");
    this.now = options.now ?? Date.now;
    this.testRoots = expandRoots(options.testRoots ?? []);
    this.testRegistryPath = options.testRegistryPath ?? null;
    this.journalPath = options.journalPath ?? null;
    this.replaySkippedLines = this.journalPath ? this.replayJournal(this.journalPath) : 0;
  }

  /** True when the session is registered as a test session (test root, registry file, or built-in synthetic markers). */
  isTestSession(candidate: { sessionId: string; workspaceDir?: string; synthetic?: boolean; humanMessage?: string | null }): boolean {
    if (isSyntheticSession(candidate)) return true;
    this.refreshTestRegistry();
    if (candidate.workspaceDir && this.isUnderTestRoot(candidate.workspaceDir)) return true;
    return this.registryIds.has(candidate.sessionId.trim());
  }

  private isUnderTestRoot(workspaceDir: string): boolean {
    const dir = normalizeWorkspacePath(workspaceDir);
    return [...this.testRoots, ...this.registryRoots].some(root => isUnderRoot(dir, root));
  }

  /** Re-reads the registry file if it changed and drops cards whose ids or start directories are now listed. */
  refreshTestRegistry(): void {
    if (!this.testRegistryPath) return;
    let stamp = "missing", ids: string[] = [], roots: string[] = [];
    try {
      const stat = fs.statSync(this.testRegistryPath);
      stamp = `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
      if (stamp === this.registryStamp) return;
      const text = fs.readFileSync(this.testRegistryPath, "utf8");
      // A registry caught mid-write keeps the previous ids and is re-read on the next event.
      try { ({ sessionIds: ids, roots } = parseTestRegistry(text)); } catch { return; }
    } catch (err) {
      // An unreadable registry (permissions, a directory, ...) keeps the last good ids rather than failing reads.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      if (stamp === this.registryStamp) return;
    }
    this.registryStamp = stamp;
    this.registryIds = new Set(ids);
    this.registryRoots = expandRoots(roots);
    for (const card of [...this.cards.values()]) {
      if (this.registryIds.has(card.sessionId) || this.isUnderTestRoot(card.workspaceDir)) this.exclude(card);
    }
  }

  private exclude(ref: Partial<SessionRef> & { sessionId: string }, persist = true): null {
    const { sessionId } = ref;
    const exact = ref.engine && ref.computerId ? refKey({ ...ref, engine: ref.engine, computerId: ref.computerId }) : undefined;
    const excluded = exact ? this.syntheticRefs : this.syntheticIds;
    const id = exact ?? sessionId;
    if (!excluded.has(id)) {
      excluded.add(id);
      const keys = this.keysById.get(sessionId);
      for (const key of exact ? [exact] : [...keys ?? []]) {
        this.cards.delete(key);
        this.constraints.delete(key);
        keys?.delete(key);
      }
      if (!keys?.size) this.keysById.delete(sessionId);
      this.bumpEpoch();
      if (persist && this.journalPath) this.pendingExcludes.set(id, sessionId);
    }
    this.flushPendingExcludes();
    return null;
  }

  private flushPendingExcludes(): void {
    if (!this.journalPath || this.replaying || this.pendingExcludes.size === 0) return;
    for (const [key, sid] of this.pendingExcludes) {
      this.appendJournalRecord({ v: 1, kind: "exclude", sessionId: sid, ...(key !== sid && { key }) });
      this.pendingExcludes.delete(key);
    }
  }

  private appendJournalRecord(record: JournalRecord): void {
    if (!this.journalPath || this.replaying) return;
    const line = `${this.journalNeedsNewline ? "\n" : ""}${JSON.stringify(record)}\n`;
    try {
      fs.appendFileSync(this.journalPath, line, { mode: 0o600 });
      this.journalNeedsNewline = false;
    } catch (err) {
      // A failed write may have left a truncated partial record on disk; force a leading newline on retry.
      this.journalNeedsNewline = true;
      throw err;
    }
  }

  private journal(record: JournalRecord): void {
    if (!this.journalPath || this.replaying) return;
    this.flushPendingExcludes();
    this.appendJournalRecord(record);
  }

  private replayJournal(file: string): number {
    let text: string;
    try { text = fs.readFileSync(file, "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    this.journalNeedsNewline = text.length > 0 && !text.endsWith("\n");
    let skipped = 0;
    const seenJournalCards = new Set<string>();
    const persistedExcludes = new Set<string>();
    this.replaying = true;
    try {
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let record: JournalRecord;
        try { record = JSON.parse(line) as JournalRecord; } catch { skipped += 1; continue; }
        if (record?.v !== 1) { skipped += 1; continue; }
        try {
          if (record.kind === "register" && record.seed) {
            seenJournalCards.add(record.seed.sessionId);
            this.register(record.seed, record.at);
          } else if (record.kind === "event" && record.event) {
            seenJournalCards.add(record.event.sessionId);
            this.apply(record.event);
          } else if (record.kind === "exclude" && typeof record.sessionId === "string" && record.sessionId) {
            persistedExcludes.add(record.sessionId);
            if (record.key) {
              const [accountScope, computerId, engine, sessionId] = JSON.parse(record.key);
              if (sessionId === record.sessionId) this.exclude({ accountScope, computerId, engine, sessionId }, false);
            } else this.exclude({ sessionId: record.sessionId }, false);
            this.pendingExcludes.delete(record.key ?? record.sessionId);
          } else skipped += 1;
        } catch { skipped += 1; }
      }
    } finally { this.replaying = false; }
    for (const sid of this.syntheticIds) {
      if (seenJournalCards.has(sid) && !persistedExcludes.has(sid)) {
        this.pendingExcludes.set(sid, sid);
      }
    }
    this.flushPendingExcludes();
    return skipped;
  }

  register(seed: SessionSeed, at = this.now()): SessionCard | null {
    if (!Number.isFinite(at)) throw new RangeError("timestamp must be finite");
    if (this.bound && (this.replaying || seed.accountScope !== undefined) && (seed.accountScope ?? null) !== this.accountScope) return null;
    if (this.bound) seed = { ...seed, accountScope: this.accountScope };
    const key = refKey(seed);
    if (this.syntheticIds.has(seed.sessionId) || this.syntheticRefs.has(key)) { this.flushPendingExcludes(); return null; }
    if (this.isTestSession(seed)) return this.exclude(seed);
    const prev = this.cards.get(key);
    const gitContext = seed.gitContext ? { ...seed.gitContext } : prev?.gitContext;
    const workItemId = seed.workItemId !== undefined ? seed.workItemId : prev?.workItemId;
    const model = seed.model !== undefined ? seed.model : prev?.model;
    const stored: StoredCard = {
      accountScope: seed.accountScope, sessionId: seed.sessionId, engine: seed.engine, computerId: seed.computerId, workspaceDir: normalizeWorkspacePath(seed.workspaceDir),
      ...(model !== undefined ? { model } : {}),
      ...(gitContext ? { gitContext } : {}), ...(workItemId !== undefined ? { workItemId } : {}),
      lastHumanMessage: prev?.lastHumanMessage ?? null, touchedFiles: prev?.touchedFiles ?? [],
      linkedPullRequests: prev?.linkedPullRequests ?? [], turnCount: prev?.turnCount ?? 0,
      contextTokens: prev?.contextTokens ?? 0, lastActivityAt: prev?.lastActivityAt ?? at,
      lastEventAt: prev ? Math.max(prev.lastEventAt, at) : at, activeTurnId: prev?.activeTurnId ?? null,
      retiredTurnIds: prev?.retiredTurnIds ?? new Set(), lifecycle: prev?.lifecycle ?? "idle_open",
      ...(prev?.archiveReason ? { archiveReason: prev.archiveReason } : {}),
      ...(prev?.ambiguousFiles ? { ambiguousFiles: prev.ambiguousFiles } : {}),
    };
    this.save(key, stored);
    this.bumpEpoch();
    this.journal({ v: 1, kind: "register", seed, at });
    return this.project(stored);
  }

  apply(event: SessionLifecycleEvent): SessionCard | null {
    if (this.bound && (this.replaying || event.accountScope !== undefined) && (event.accountScope ?? null) !== this.accountScope) return null;
    if (this.bound) event = { ...event, accountScope: this.accountScope };
    if (this.syntheticIds.has(event.sessionId) || (event.engine && event.computerId &&
        this.syntheticRefs.has(refKey({ ...event, engine: event.engine, computerId: event.computerId })))) {
      this.flushPendingExcludes();
      return null;
    }
    if (event.type === "turn_started" ? this.isTestSession(event) : this.isTestSession({ sessionId: event.sessionId })) return this.exclude(event);
    const stamp = event.at ?? this.now();
    if (!Number.isFinite(stamp)) throw new RangeError("event timestamp must be finite");
    const result = this.applyAt(event, stamp);
    if (result) this.journal({ v: 1, kind: "event", event: { ...event, accountScope: result.accountScope ?? null, computerId: result.computerId, engine: result.engine, at: stamp } });
    return result;
  }

  private applyAt(event: SessionLifecycleEvent, stamp: number): SessionCard | null {
    if ((event.type === "turn_started" || event.type === "turn_completed") && event.contextTokens !== undefined) {
      assertNonNegFinite(event.contextTokens, "contextTokens");
    }
    const full = event.engine && event.computerId;
    const key = event.engine && event.computerId
      ? refKey({ ...event, engine: event.engine, computerId: event.computerId })
      : this.uniqueKey(event.sessionId);
    if (!key) return null;
    let card = this.cards.get(key);
    if (card && ((event.accountScope ?? null) !== (card.accountScope ?? null) ||
        (event.engine !== undefined && event.engine !== card.engine) ||
        (event.computerId !== undefined && event.computerId !== card.computerId) ||
        (card.accountScope != null && !this.bound && !full))) return null;
    if (!card) {
      if (event.type !== "turn_started" || !event.engine || !event.computerId || !event.workspaceDir) return null;
      card = {
        accountScope: event.accountScope, sessionId: event.sessionId, engine: event.engine, computerId: event.computerId, workspaceDir: normalizeWorkspacePath(event.workspaceDir),
        lastHumanMessage: null, touchedFiles: [], linkedPullRequests: [], turnCount: 0, contextTokens: 0,
        lastActivityAt: stamp, lastEventAt: stamp, activeTurnId: null, retiredTurnIds: new Set(), lifecycle: "idle_open",
      };
      this.save(key, card);
    } else if (stamp < card.lastEventAt) {
      return this.project(card);
    }
    if (event.type !== "turn_started" && (
        (event.turnId !== undefined && event.turnId !== card.activeTurnId) ||
        ((event.type === "turn_completed" || event.type === "waiting_user") &&
          (event.turnId ?? null) !== card.activeTurnId))) return null;
    if (event.type === "turn_started") {
      if (card.activeTurnId !== null && !event.turnId) return null;
      if (event.turnId !== undefined && card.retiredTurnIds.has(event.turnId)) return this.project(card);
      // A repeated start for the turn already running (e.g. the prompt arrives after the start marker) only refreshes the message.
      const sameTurn = event.turnId !== undefined && card.activeTurnId === event.turnId;
      if (card.activeTurnId !== null && card.activeTurnId !== event.turnId) card.retiredTurnIds.add(card.activeTurnId);
      card.activeTurnId = event.turnId ?? null;
      if (event.workspaceDir) card.workspaceDir = normalizeWorkspacePath(event.workspaceDir);
      if (event.model) card.model = event.model;
      if (event.gitContext) card.gitContext = { ...event.gitContext };
      if (event.workItemId !== undefined) card.workItemId = event.workItemId;
      const full = fullHumanMessage(event.humanMessage, this.provenanceLabel);
      if (full !== null) {
        card.lastHumanMessage = displayMessage(full);
        const lines = this.constraints.get(key) ?? new Set<string>();
        for (const line of full.split("\n")) {
          if (containsNegationOrBoundary(line) || /必须|务必|\bmust\b/i.test(line)) lines.add(line.trim());
        }
        this.constraints.set(key, lines);
      }
      if (event.contextTokens !== undefined) card.contextTokens = assertNonNegFinite(event.contextTokens, "contextTokens");
      if (!sameTurn) card.turnCount += 1;
      card.lastActivityAt = stamp; card.lastEventAt = stamp;
      if (!sameTurn || card.lifecycle !== "waiting_user") card.lifecycle = "working";
      delete card.archiveReason;
    } else if (event.type === "waiting_user") {
      card.lastEventAt = stamp;
      if (card.lifecycle !== "archived") { card.lifecycle = "waiting_user"; card.lastActivityAt = stamp; }
    } else if (event.type === "turn_completed") {
      if (card.activeTurnId !== null) card.retiredTurnIds.add(card.activeTurnId);
      if (event.turnId !== undefined) card.retiredTurnIds.add(event.turnId);
      card.activeTurnId = null;
      card.touchedFiles = mergeUniqueStrings(card.touchedFiles, [event.touchedFiles, event.toolEditedFiles, event.shellTouchedFiles]);
      card.linkedPullRequests = mergeUniqueStrings(card.linkedPullRequests, [event.linkedPullRequests]);
      card.ambiguousFiles = mergeAmbiguous(card.ambiguousFiles ?? [], event.ambiguousFiles ?? [], card.touchedFiles);
      if (event.contextTokens !== undefined) card.contextTokens = assertNonNegFinite(event.contextTokens, "contextTokens");
      if (event.model) card.model = event.model;
      if (event.workItemId !== undefined) card.workItemId = event.workItemId;
      card.lastActivityAt = stamp; card.lastEventAt = stamp;
      if (card.lifecycle !== "archived") card.lifecycle = "idle_open";
    } else if (event.type === "process_exited" || event.type === "window_closed") {
      if (card.activeTurnId !== null) card.retiredTurnIds.add(card.activeTurnId);
      card.activeTurnId = null; card.lastEventAt = stamp;
      if (card.lifecycle !== "archived") card.lifecycle = "closed_recoverable";
    } else if (event.type === "archived" || event.type === "native_record_removed") {
      if (card.activeTurnId !== null) card.retiredTurnIds.add(card.activeTurnId);
      card.activeTurnId = null; card.lastEventAt = stamp; card.lifecycle = "archived";
      // A removed native record is final; a later user archive does not hide that the session cannot be resumed.
      if (event.type === "native_record_removed" || card.archiveReason !== "native_record_removed") {
        card.archiveReason = event.type === "archived" ? "user_archived" : "native_record_removed";
      }
    }
    this.bumpEpoch();
    return this.project(card);
  }

  getByRef(ref: SessionRef): SessionCard | undefined {
    const stored = this.cards.get(refKey(ref));
    return stored ? this.project(stored) : undefined;
  }
  evidenceDigest(ref: SessionRef): string | null {
    const card = this.cards.get(this.key(ref));
    if (!card || card.lifecycle === "archived" || this.accountScope !== ref.accountScope ||
        card.computerId !== ref.computerId || card.engine !== ref.engine || this.isTestSession(card)) return null;
    return createHash("sha256").update(JSON.stringify([ref.accountScope, card,
      Array.from(this.constraints.get(this.key(ref)) ?? [])])).digest("hex");
  }

  readonly getEvidenceSlice: SessionSnapshotPortV2["getEvidenceSlice"] = (auth, ref, hint, expected, revision) => {
    const status = "rejected_unauthorized";
    if (revision !== auth.currentAuthorizationRevision) return { status, reason: "authorization_revision_stale" };
    if (this.accountScope !== auth.accountScope || ref.accountScope !== auth.accountScope || hint.accountScope !== auth.accountScope)
      return { status, reason: "account_scope_mismatch" };
    if (!auth.authorizedComputerIds.includes(ref.computerId)) return { status, reason: "computer_unauthorized" };
    if (!auth.authorizedEngines.includes(ref.engine)) return { status, reason: "engine_unauthorized" };
    const digest = this.evidenceDigest(ref);
    if (!digest) return { status, reason: "session_not_in_authorized_snapshot" };
    if (digest !== expected) return { status: "digest_conflict", currentDigest: digest, expectedDigest: expected };
    const limit = Math.min(16000, hint.maxEvidenceTokens ?? 1500);
    const items: PortableSessionEvidenceItem[] = [];
    let estimatedTokens = 0, omittedCount = 0;
    for (const text of this.constraints.get(this.key(ref)) ?? []) {
      const cost = estimateHandoffTokensV2(text);
      if (!(estimatedTokens + cost <= limit)) { omittedCount++; continue; }
      estimatedTokens += cost;
      const sha256 = createHash("sha256").update(text).digest("hex");
      items.push({ itemId: sha256, text, sha256, kind: containsNegationOrBoundary(text) ? "negation" : "constraint", protected: true });
    }
    return { status: "ok", slice: { ref, snapshotDigest: digest, authorizationRevision: revision, readAt: this.now(),
      items, estimatedTokens, truncated: omittedCount > 0, omittedCount, protectedItemsOmitted: omittedCount > 0 } };
  };

  get(sessionId: string): SessionCard | undefined {
    const key = this.uniqueKey(sessionId);
    const stored = key ? this.cards.get(key) : undefined;
    return stored ? this.project(stored) : undefined;
  }

  list(filter: SessionSnapshotFilter = {}): SessionCard[] {
    const targetDir = filter.workspaceDir ? normalizeWorkspacePath(filter.workspaceDir) : null;
    const out: SessionCard[] = [];
    for (const stored of this.cards.values()) {
      if (!filter.includeArchived && stored.lifecycle === "archived") continue;
      if (targetDir && stored.workspaceDir !== targetDir) continue;
      if (filter.engines && !filter.engines.includes(stored.engine)) continue;
      if (filter.lifecycles && !filter.lifecycles.includes(stored.lifecycle)) continue;
      out.push(this.project(stored));
    }
    return out;
  }

  private project(stored: StoredCard): SessionCard {
    const cacheState: SessionCacheState = Math.max(0, this.now() - stored.lastActivityAt) <= this.cacheTtlMs ? "hot" : "cold";
    const { lastEventAt: _e, activeTurnId, retiredTurnIds: _r, ambiguousFiles, ...rest } = stored;
    return {
      ...rest, ...(activeTurnId !== null ? { activeTurnId } : {}), ...(stored.gitContext ? { gitContext: { ...stored.gitContext } } : {}),
      ...(ambiguousFiles?.length ? { ambiguousFiles: ambiguousFiles.map(a => ({ path: a.path, candidateSessionIds: [...a.candidateSessionIds] })) } : {}),
      touchedFiles: [...stored.touchedFiles], linkedPullRequests: [...stored.linkedPullRequests], cacheState,
    };
  }
}

/**
 * The single read entry shared by the scheduler and UI: a frozen get/list view with no mutation methods.
 * Reads are pure in-memory projections; they never touch the network, spawn processes, or call a model.
 */
export function createSessionSnapshotReader(source: SessionSnapshotReader): SessionSnapshotReader {
  const reader = Object.freeze({
    get: (sessionId: string) => source.get(sessionId),
    ...(source.getByRef && { getByRef: (ref: SessionRef) => source.getByRef!(ref) }),
    list: (filter?: SessionSnapshotFilter) => source.list(filter),
  });
  if (typeof (source as { stateEpoch?: unknown }).stateEpoch === "function" || snapshotEpochGetters.has(source)) {
    snapshotEpochGetters.set(reader, () => readSnapshotStateEpoch(source) ?? 0);
  }
  return reader;
}
