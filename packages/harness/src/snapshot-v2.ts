import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serialize, deserialize } from "node:v8";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { attributeShellChanges, readClaudeCodeSession, readCodexSession } from "./native/index.js";
import { hasSpanActivity, type NativeCheckpoint } from "./native/common.js";
import { CACHE_TTL_BY_ENGINE_MS, isSyntheticSession, matchesTestRoot, normalizeWorkspacePath } from "./snapshot.js";
import { bindEvidenceOwner, userSnapshotDigest, emptyFacts, foldHumanMessage, foldPullRequests, foldSpan, protectedText, selectEvidence, sha256, type Facts } from "./snapshot-evidence.js";
import {
  canonicalizeSnapshotDigestRows, isTrustedScopeAuthorizedForRef, sameSessionRef,
  type SessionSnapshotPortV2, type SessionRef, type SessionCardV2, type PortableSessionSnapshotFilter,
  type SnapshotReadResultV2, type SnapshotUpstreamFrom01, type TrustedSnapshotAuthScope,
  type RetrievalHintFrom03, type RefreshDispatchResultV2, type SessionEvidenceResultV2,
  type PortableTestRegistry, type PortableSessionLifecycle,
} from "./portable/contracts-v2.js";

type Live = NonNullable<SnapshotUpstreamFrom01["liveSessions"]>[number];
export type ShellObservation = {
  turnStart: number; turnEnd: number; changedFiles: readonly string[]; explicitFiles?: readonly string[];
  concurrentSessions: readonly { ref: SessionRef; workspaceDir: string; activeFrom: number; activeTo: number; explicitFiles?: readonly string[] }[];
};
type Source = {
  shellObservation?: ShellObservation;
  awaitingTranscript?: boolean;
  managedTurnCompleted?: boolean;
  managedTurnEndedAt?: number;
  priorManagedTurns?: readonly number[];
  catalogMetaAt?: number;
  catalogLaunchWorkspaceDir?: string;
  recordPath?: string | null; readError?: string; archived?: boolean; live?: Live; workspaceDir?: string;
  title?: string | null; origin?: string | null; workItemId?: string;
};
const parserVersion = 59;
type RuntimeCompletion = { endedAt: number; turnId?: string };
const activeState = (live?: Live) => live?.state === "working" || live?.state === "waiting_user" ? live.state : undefined;
type ReadableCheckpoint = Pick<Source, "recordPath"> & {
  cursor?: NativeCheckpoint; boundaryDigest?: string; inode?: number; mtime?: number;
  facts: Facts; ambiguous?: Map<string, SessionRef[]>;
};
type State = Source & ReadableCheckpoint & {
  lastReadable?: ReadableCheckpoint;
  shell?: { recordPath?: string; touched: Map<string, number>; ambiguous: Map<string, SessionRef[]> };
  activityVersion?: number;
  observationVersion?: number;
  pendingRecorded?: boolean;
  runtimeVersion?: number;
  runtimeAdvanced?: boolean;
  // Older checkpoints stored a count or anonymous completion timestamps.
  unpairedRuntimeCompletions?: number | (number | RuntimeCompletion)[];
  settlingRuntimeTurn?: number;
  activeTurnRecorded?: boolean;
  activityAnchor?: ReturnType<typeof activityBaseline>;
  parserVersion?: number;
  launchWorkspaceDir?: string;
};
type Options = { dbPath: string; now?: () => number; staleAfterMs?: number };
const key = (r: SessionRef) => [JSON.stringify(r.accountScope), r.computerId, r.engine, r.sessionId];
const where = "account=? AND computer=? AND engine=? AND session=?";
const pack = (state: State) => deflateRawSync(serialize(state), { level: 1 });
const unpack = (data: Uint8Array): State => deserialize(inflateRawSync(data));

type ActivityTail = Pick<NonNullable<NativeCheckpoint["tail"]>,
  "human" | "humanMessage" | "startedAt" | "lastModelAt" | "editedFiles" | "shellFiles"> & { waitingAt?: number };

function semanticTail(tail?: ActivityTail | null) {
  if (!tail || !hasSpanActivity(tail)) return null;
  const { human, humanMessage, startedAt, lastModelAt, editedFiles, shellFiles } = tail;
  const waitingAt = tail.waitingAt;
  return { human, humanMessage, startedAt, lastModelAt, waitingAt, editedFiles, shellFiles };
}

function humanPending(cursor?: NativeCheckpoint) {
  return cursor?.pending?.command ? null : cursor?.pending ?? null;
}

function activityBaseline(state: ReadableCheckpoint) {
  const { turns, activity, lastHuman, touched } = state.facts;
  // Parser buffers and alternate representations of a turn do not acknowledge delivery.
  // Pair automatic windows with runtime completions without inflating human counts.
  const automatic = (state.facts.automaticTurns ?? 0) + Number(!!state.cursor?.tail?.automatic);
  return { turns, automatic, activity, lastHuman, touched,
    tail: semanticTail(state.cursor?.tail), pending: humanPending(state.cursor) };
}

// A completed tail can confirm activity already visible when a partial card was pinned.
function visibleActivityDigest(state: State) {
  if (state.runtimeVersion === undefined) return null;
  return sha256(JSON.stringify([state.runtimeVersion, activityBaseline(state)],
    (_, value) => value instanceof Set ? [...value].sort() : value));
}

function lostFiles(before?: ReadonlySet<string>, after?: ReadonlySet<string>, retired?: ReadonlyMap<string, number>) {
  if (before) for (const file of before) if (!after?.has(file) && !retired?.has(file)) return true;
  return false;
}

// Reserve exact matches before falling back to FIFO for unidentified turns.
// A missing A must never consume a distinct B, even in a multi-turn flush.
function pairCompletions(queue: (number | RuntimeCompletion)[], advanced: number, ids: readonly (string | undefined)[]) {
  const known = new Map<string, number>();
  let anonymous = advanced;
  for (const id of ids.slice(-advanced)) {
    if (!id) continue;
    known.set(id, (known.get(id) ?? 0) + 1);
    anonymous--;
  }
  const remaining = queue.filter(entry => {
    const id = typeof entry === "number" ? undefined : entry.turnId;
    if (!id || !known.get(id)) return true;
    known.set(id, known.get(id)! - 1);
    return false;
  });
  let unmatched = advanced - anonymous - (queue.length - remaining.length);
  return remaining.filter(entry => {
    if (!unmatched || (typeof entry !== "number" && entry.turnId)) return true;
    unmatched--;
    return false;
  }).slice(anonymous);
}

// Keep the last complete activity across a reset so replaying old bytes cannot advance the queue.
function activityProgress(engine: SessionRef["engine"], prior: State, baseline: ReadableCheckpoint | undefined, state: State, readable: boolean,
  nativeIds: readonly (string | undefined)[], managedTurnCompleted = false, earlier: readonly number[] = [], endedAt?: number) {
  const runtime = earlier.length > 0 || managedTurnCompleted || activeState(prior.live) !== activeState(state.live) ||
    (!!state.live?.activeTurnId && prior.live?.activeTurnId !== state.live.activeTurnId);
  if (runtime && prior.live) state.runtimeAdvanced = true;
  const active = activeState(state.live);
  const started = active && (!activeState(prior.live) ||
    (state.live?.activeTurnId && state.live.activeTurnId !== prior.live?.activeTurnId));
  // Only the active marker belongs to the new runner. Older disk writes still settle FIFO.
  if (started && !earlier.length) delete state.activeTurnRecorded;
  // Completion and its transcript can arrive in either order, even across a restart.
  const completed = managedTurnCompleted || (!!activeState(prior.live) &&
    (state.live?.state === "idle" || state.live?.state === "closed"));
  const completions = earlier.length + Number(completed);
  if (typeof state.unpairedRuntimeCompletions === "number") {
    state.unpairedRuntimeCompletions = Array<number>(state.unpairedRuntimeCompletions).fill(0);
  }
  if (completions) {
    // At most the first completion can already be reflected by the previous checkpoint.
    const ends: RuntimeCompletion[] = earlier.map(endedAt => ({ endedAt }));
    if (completed) ends.push({ endedAt: endedAt ?? state.live?.observedAt ?? 0 });
    if (prior.live?.activeTurnId) ends[0].turnId = prior.live.activeTurnId;
    if (state.activeTurnRecorded) ends.shift();
    if (ends.length && engine !== "pi") {
      state.unpairedRuntimeCompletions = (state.unpairedRuntimeCompletions ?? []).concat(ends);
    }
    if (state.activeTurnRecorded && baseline?.cursor?.tail?.endedAt === null) {
      state.settlingRuntimeTurn = baseline.facts.turns + (baseline.facts.automaticTurns ?? 0) + 1;
    }
  }
  if (!active || completions) delete state.activeTurnRecorded;
  // Only sessions with a torn tail can have a hold requiring a visibility comparison.
  if (state.cursor?.truncated || prior.runtimeVersion !== undefined) {
    state.runtimeVersion = (prior.runtimeVersion ?? 0) + Number(runtime);
  }
  if (!readable) return runtime;
  const anchor = prior.activityAnchor;
  const before = anchor
    ? { turns: anchor.turns, automatic: anchor.automatic ?? 0, activity: anchor.activity, lastHuman: anchor.lastHuman, touched: anchor.touched,
        tail: semanticTail(anchor.tail), pending: anchor.pending }
    : baseline && activityBaseline(baseline);
  if (!before) return runtime;
  const after = activityBaseline(state);
  // An empty task window may move the last real span into the folded history.
  if (!prior.activityAnchor && before.tail && !after.tail && state.cursor?.tail && baseline?.cursor?.tail) {
    const facts = copyFacts(baseline.facts);
    foldSpan(facts, baseline.cursor.tail);
    if (isDeepStrictEqual(activityBaseline({ facts }), after)) return runtime;
  }
  const turns = (a: typeof before) => a.turns + a.automatic + Number(!!a.tail?.human);
  const time = (a: typeof before) => Math.max(a.activity ?? -Infinity, a.tail?.lastModelAt ?? a.tail?.startedAt ?? -Infinity);
  const newer = time(after) > time(before);
  const forward = turns(after) > turns(before) || newer;
  // A replacement transcript intentionally retires external attribution from the original file.
  const retired = baseline && (baseline.inode !== state.inode || baseline.recordPath !== state.recordPath)
    ? prior.shell?.touched : undefined;
  const lostEvidence = !forward && (
    lostFiles(before.touched, after.touched, retired) ||
    lostFiles(before.tail?.editedFiles, after.tail?.editedFiles) ||
    lostFiles(before.tail?.shellFiles, after.tail?.shellFiles) ||
    (before.pending && (!after.pending || after.pending.at < before.pending.at)) ||
    (before.tail?.lastModelAt != null && after.tail?.lastModelAt == null) ||
    (before.tail?.humanMessage && !after.tail?.humanMessage));
  if (state.cursor?.truncated || (turns(after) < turns(before) && (!newer || !turns(after))) || time(after) < time(before) || lostEvidence) {
    state.activityAnchor = before;
    return runtime;
  }
  delete state.activityAnchor;
  const advanced = turns(after) - turns(before);
  const unpaired = state.unpairedRuntimeCompletions ?? [];
  const awaiting = unpaired.length;
  // A pending Claude prompt can already have released a hold. Only its own
  // confirmation consumes that credit, not a replacement prompt or a later turn.
  const pending = before.pending;
  const confirmed = state.pendingRecorded && pending && advanced === 1 && after.tail?.human &&
    after.tail.startedAt === pending.at && after.tail.humanMessage === pending.text &&
    state.cursor?.tail?.turnId === pending.id;
  const newPending = after.pending && !isDeepStrictEqual(pending, after.pending);
  if (!after.pending || newPending) delete state.pendingRecorded;
  if (newPending && advanced >= awaiting) state.pendingRecorded = true;
  // The first tool call confirms a human turn but its remaining chunks still belong to it.
  const countedTail = after.tail?.human || state.cursor?.tail?.automatic;
  if (state.settlingRuntimeTurn !== undefined) {
    const previousId = baseline?.cursor?.tail?.turnId;
    const currentId = state.cursor?.tail?.turnId;
    const sameTurn = state.settlingRuntimeTurn === turns(after) &&
      (!previousId || !currentId || previousId === currentId);
    if (!sameTurn || state.cursor?.tail?.endedAt !== null || !countedTail) delete state.settlingRuntimeTurn;
    if (sameTurn) return runtime || !!(newPending && !awaiting);
  }
  if (advanced > 0) {
    const remaining = awaiting ? pairCompletions(unpaired, advanced, nativeIds) : [];
    const paired = awaiting - remaining.length;
    if (remaining.length) state.unpairedRuntimeCompletions = remaining;
    else delete state.unpairedRuntimeCompletions;
    // A first scan can load years of history while a new turn is still off disk.
    // Prefer explicit identity over a count delta, including on later scans.
    if (active && !completed && advanced > paired) {
      const id = state.live?.activeTurnId;
      const tail = state.cursor?.tail;
      // Without a runtime ID, a native span observed at the live sample can
      // already be complete by the time we read the file.
      const current = id && tail?.turnId ? id === tail.turnId :
        !!baseline?.cursor || (!id && countedTail && tail &&
          (tail.endedAt === null || tail.endedAt >= state.live!.observedAt));
      if (current) state.activeTurnRecorded = true;
    }
    // Claude confirms a human span on the first model/tool record. Codex
    // legacy spans without task boundaries can contain unrelated activity.
    const tail = state.cursor?.tail;
    const explicitWindow = engine === "cc" ? tail?.human : tail?.trigger || tail?.turnId;
    if (countedTail && tail?.endedAt === null && (explicitWindow || advanced === paired || confirmed)) {
      state.settlingRuntimeTurn = turns(after);
    }
    if (advanced === paired || confirmed) return runtime || !!(newPending && !remaining.length);
  } else if (awaiting && after.pending) {
    // A partial flush can expose the user request before the first model record.
    return runtime;
  }
  return runtime || !isDeepStrictEqual(before, after);
}

// Fact collections contain only primitive keys and values.
function copyFacts(f: Facts): Facts {
  return { ...f, items: new Map(f.items), touched: new Set(f.touched), mentioned: new Set(f.mentioned),
    prs: new Set(f.prs), cues: new Set(f.cues) };
}

function project(state: State) {
  const facts = copyFacts(state.facts);
  if (state.cursor?.tail) foldSpan(facts, state.cursor.tail);
  // A user may set new limits before the engine confirms the next turn.
  const pending = state.cursor?.pending;
  if (pending?.text) foldHumanMessage(facts, pending.text);
  return facts;
}

// Sample only the committed prefix, even when the transcript has grown.
function boundaryDigest(file: string, end: number) {
  const bytes = Buffer.allocUnsafe(Math.min(end, 768));
  const fd = fs.openSync(file, "r");
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const head = offset < 256;
      const limit = head ? Math.min(256, bytes.length) : bytes.length;
      const position = head ? offset : end - bytes.length + offset;
      const count = fs.readSync(fd, bytes, offset, limit - offset, position);
      if (!count) throw new Error("transcript_short_read");
      offset += count;
    }
    return createHash("sha256").update(bytes).digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function matchesFile(state: ReadableCheckpoint, stat: fs.Stats) {
  return stat.isFile() && state.cursor?.end === stat.size && state.inode === stat.ino && state.mtime === stat.mtimeMs;
}

function mergeShellFiles(facts: Facts, shell: State["shell"]) {
  for (const [file, turn] of shell?.touched ?? []) {
    facts.touched.add(file);
    const item = "touched_file:" + file;
    facts.items.set(item, Math.max(turn, facts.items.get(item) ?? turn));
  }
}

async function sameTranscript(ref: SessionRef, before: ReadableCheckpoint, after: State) {
  if (!before.recordPath || !after.recordPath || !before.cursor || !after.cursor ||
      before.cursor.end > after.cursor.end || before.cursor.sessionId !== after.cursor.sessionId ||
      (before.cursor.sessionId && before.cursor.sessionId !== ref.sessionId)) return false;
  if (before.recordPath === after.recordPath) {
    if (before.cursor.end === after.cursor.end && before.cursor.cwd !== after.cursor.cwd) return false;
    if (before.inode !== after.inode && (before.cursor.end !== after.cursor.end || before.cursor.truncated ||
        after.cursor.truncated || before.cursor.offset !== before.cursor.end || after.cursor.offset !== after.cursor.end ||
        before.cursor.spacingDigest !== after.cursor.spacingDigest || before.cursor.unterminated !== after.cursor.unterminated)) return false;
  }
  if (ref.engine === "cc") {
    if (before.recordPath !== after.recordPath) return false;
  } else if (ref.engine !== "codex" || before.cursor.sessionId !== ref.sessionId) return false;
  // A copy across filesystems can have a different inode. Compare the rebuilt native checkpoint.
  const archived = (file: string) => file.split(path.sep).includes("archived_sessions");
  if (before.recordPath !== after.recordPath && (path.basename(before.recordPath) !== path.basename(after.recordPath) ||
      archived(before.recordPath) === archived(after.recordPath))) return false;
  if (after.cursor.end > before.cursor.end) {
    if (!before.cursor.recordDigest || before.cursor.truncated || before.cursor.offset !== before.cursor.end) return false;
    // Verify exactly the previously committed bytes, excluding the newly appended events.
    const prefix: NativeCheckpoint = { offset: 0, end: before.cursor.end, truncated: false };
    const reader = ref.engine === "cc" ? readClaudeCodeSession : readCodexSession;
    await reader(after.recordPath, { computerId: ref.computerId, checkpoint: prefix });
    if (prefix.cwd !== before.cursor.cwd) return false;
    return !prefix.truncated && prefix.offset === prefix.end && prefix.recordDigest === before.cursor.recordDigest;
  }
  if (before.recordPath === after.recordPath) return !!before.cursor.recordDigest &&
    before.cursor.recordDigest === after.cursor.recordDigest;
  if (!isDeepStrictEqual(before.cursor, after.cursor)) return false;
  const reconstructed = copyFacts(after.facts);
  mergeShellFiles(reconstructed, after.shell);
  return isDeepStrictEqual(before.facts, reconstructed);
}

function hasNativeContent(state: State) {
  return state.facts.turns > 0 || state.facts.activity !== null || !!humanPending(state.cursor) ||
    (!!state.cursor?.tail && hasSpanActivity(state.cursor.tail));
}

function sourceNotice(state: State) {
  if (state.recordPath && state.cursor) {
    try {
      if (!matchesFile(state, fs.statSync(state.recordPath))) return "stale_snapshot";
      fs.accessSync(state.recordPath, fs.constants.R_OK);
    } catch { return "stale_snapshot"; }
  }
  if (state.cursor?.truncated) return "truncated_trailing_line";
  return hasNativeContent(state) ? undefined : "no_native_transcript";
}

function excludeSession(ref: SessionRef, state: State, dir: string, registry: PortableTestRegistry | undefined, previous: boolean) {
  const dirs = new Set([state.catalogLaunchWorkspaceDir, state.launchWorkspaceDir, state.workspaceDir, dir]);
  for (const workspaceDir of dirs) {
    if (isSyntheticSession({ sessionId: ref.sessionId, workspaceDir })) return true;
    if (registry && workspaceDir && matchesTestRoot(workspaceDir, registry.roots)) return true;
  }
  return registry ? registry.sessionIds.includes(ref.sessionId) : previous;
}

function lifecycle(state: State): PortableSessionLifecycle {
  if (state.archived) return "archived";
  const live = state.live;
  if (!live) return "unknown";
  if (!live.pidAlive || live.state === "closed") return "closed_recoverable";
  return live.state === "idle" ? "idle_open" : live.state;
}

// The compressed checkpoint already holds every protected fact. Rebuild the
// verification manifest from the same SQLite row, including any pending turn.
function decodeCard(encoded: string, checkpoint: Uint8Array): SessionCardV2 {
  const card: SessionCardV2 = JSON.parse(encoded);
  if (card.readStatus === "unreadable") return card;
  const { manifest } = protectedFacts(card.totalConstraintsCount ? project(unpack(checkpoint)) : emptyFacts());
  return { ...card, protectedHeadManifest: manifest.slice(0, 8), protectedTailManifest: manifest.slice(8) };
}

function protectedFacts(facts: Facts) {
  const protectedKeys = [...facts.items.keys()].filter(key => protectedText(key) !== null);
  const constraints = protectedKeys.map(key => protectedText(key)!);
  const manifest = protectedKeys.map((key, i) => {
    const kind = key.startsWith("constraint:") ? "constraint" as const : "negation" as const;
    const hash = sha256(constraints[i]!);
    return { itemId: kind + ":" + hash, kind, sha256: hash, protected: true as const };
  });
  return { manifest, constraints };
}

function cardFor(ref: SessionRef, state: State, now: number, version: number, facts: Facts): SessionCardV2 {
  const cp = state.cursor;
  const status = lifecycle(state);
  const { constraints, manifest } = protectedFacts(facts);
  const workspaceDir = cp?.cwd || state.workspaceDir || "";
  const base = {
    ref, workspaceDir, model: cp?.model ?? null, title: state.title, origin: state.origin, workItemId: state.workItemId,
    ...(cp?.branch ? { gitContext: { repoRoot: workspaceDir, branch: cp.branch } } : {}),
    ...(state.live?.activeTurnId && status === "working" ? { activeTurnId: state.live.activeTurnId } : {}),
    lastHumanMessage: facts.lastHuman, compressedSummary: [...facts.cues].join(" ") || null,
    touchedFiles: [...facts.touched], mentionedFiles: [...facts.mentioned], ambiguousFiles: [...state.ambiguous ?? []]
      .filter(([file]) => !facts.touched.has(file)).map(([path, candidateRefs]) => ({ path, candidateRefs, reason: "concurrent_shell" })),
    protectedHeadManifest: manifest.slice(0, 8), protectedTailManifest: manifest.slice(8),
    constraintsHead: constraints.slice(0, 8), totalConstraintsCount: constraints.length, linkedPullRequests: [...facts.prs],
    readAt: now, provenance: { source: cp ? "native_incremental" as const : "bridge_runtime" as const,
      cursorOffsetBytes: cp?.offset, snapshotVersion: version },
  };
  const ttl = cp?.claudeTtlMs ?? CACHE_TTL_BY_ENGINE_MS[ref.engine] ?? null;
  const lastActivityAt = facts.activity;
  const idleMs = lastActivityAt === null ? null : Math.max(0, now - lastActivityAt);
  const remaining = idleMs === null || ttl === null ? null : Math.max(0, ttl - idleMs);
  const cacheState = remaining === null ? "unknown" : remaining > 0 ? "hot" : "cold";
  if (cp?.truncated || !cp || facts.tokens === null || lastActivityAt === null || status === "unknown"
      || ttl === null || idleMs === null || remaining === null || cacheState === "unknown") {
    return { ...base, readStatus: "partial", lifecycle: status, hasReliableRuntimeLifecycle: status !== "unknown",
      degradedReason: cp?.truncated ? "truncated_trailing_line" : !cp || facts.tokens === null ? "no_native_transcript" : "stale_runtime_only",
      contextTokens: facts.tokens, turnCount: facts.turns || null, lastActivityAt, idleMs,
      cacheTtlMs: ttl, cacheRemainingMs: remaining, cacheState };
  }
  return { ...base, readStatus: "fresh", lifecycle: status, hasReliableRuntimeLifecycle: true,
    ...(status === "archived" ? { archiveReason: "user_archived" as const } : {}),
    contextTokens: facts.tokens, turnCount: facts.turns, lastActivityAt, idleMs, cacheTtlMs: ttl, cacheRemainingMs: remaining, cacheState };
}

export class SessionSnapshotStoreV2 implements SessionSnapshotPortV2 {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly staleAfter: number;
  private readonly stateCache = new Map<string, { state: State; bytes: Buffer }>();
  private readonly stmtSelectRow: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSelectState: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtFilter: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSelectByAccount: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSelectCard: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSelectCandidates: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSelectBySession: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtUpsert: ReturnType<DatabaseSync["prepare"]>;
  private readonly snapshotEpoch: string;
  private writes = Promise.resolve();

  constructor(options: Options) {
    this.now = options.now ?? Date.now;
    this.staleAfter = options.staleAfterMs ?? 60_000;
    if (options.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(options.dbPath, "a", 0o600));
    }
    this.db = new DatabaseSync(options.dbPath);
    try {
      this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS snapshots_v2 (
          account TEXT NOT NULL, computer TEXT NOT NULL, engine TEXT NOT NULL, session TEXT NOT NULL,
          card TEXT NOT NULL, state BLOB NOT NULL, observed REAL, catalogMetaAt REAL, excluded INTEGER NOT NULL, evidenceHash TEXT NOT NULL,
          activityVersion INTEGER NOT NULL DEFAULT 1, observationVersion INTEGER, visibleDigest TEXT, runtimeAdvanced INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account,computer,engine,session)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS snapshot_session ON snapshots_v2(account,session);
        CREATE TABLE IF NOT EXISTS snapshot_filters (
          seq INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, filterJson TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS trim_snapshot_filters AFTER INSERT ON snapshot_filters BEGIN
          DELETE FROM snapshot_filters WHERE seq <= (SELECT seq FROM snapshot_filters ORDER BY seq DESC LIMIT 1 OFFSET 256);
        END`);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Activity counters are comparable only within the database that issued them.
        this.db.exec("CREATE TABLE IF NOT EXISTS snapshot_identity (id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL)");
        this.db.prepare("INSERT OR IGNORE INTO snapshot_identity VALUES (1, ?)").run(randomUUID());
        this.snapshotEpoch = this.db.prepare("SELECT epoch FROM snapshot_identity WHERE id=1").get()!.epoch as string;
        const columns = new Set(this.db.prepare("PRAGMA table_info(snapshots_v2)").all().map(column => column.name));
        if (!columns.has("catalogMetaAt")) this.db.exec("ALTER TABLE snapshots_v2 ADD COLUMN catalogMetaAt REAL");
        if (!columns.has("observationVersion")) this.db.exec("ALTER TABLE snapshots_v2 ADD COLUMN observationVersion INTEGER");
        if (!columns.has("runtimeAdvanced")) this.db.exec("ALTER TABLE snapshots_v2 ADD COLUMN runtimeAdvanced INTEGER NOT NULL DEFAULT 0");
        if (!columns.has("visibleDigest")) this.db.exec("ALTER TABLE snapshots_v2 ADD COLUMN visibleDigest TEXT");
        if (!columns.has("activityVersion")) {
          this.db.exec("ALTER TABLE snapshots_v2 ADD COLUMN activityVersion INTEGER NOT NULL DEFAULT 1");
          // Preserve outstanding holds when upgrading a database with versions in the checkpoint.
          const migrate = this.db.prepare(`UPDATE snapshots_v2 SET activityVersion=? WHERE ${where}`);
          for (const row of this.db.prepare("SELECT account,computer,engine,session,state FROM snapshots_v2").iterate()) {
            const version = unpack(row.state as Uint8Array).activityVersion ?? 1;
            if (version !== 1) migrate.run(version, row.account, row.computer, row.engine, row.session);
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      this.stmtFilter = this.db.prepare("SELECT filterJson FROM snapshot_filters WHERE digest=?");
      this.stmtSelectRow = this.db.prepare(`SELECT card, state, observed, catalogMetaAt, excluded, evidenceHash FROM snapshots_v2 WHERE ${where}`);
      this.stmtSelectState = this.db.prepare(`SELECT state, evidenceHash FROM snapshots_v2 WHERE ${where}`);
      const selectCards = "SELECT card, state, observed, excluded, evidenceHash, activityVersion, visibleDigest, runtimeAdvanced FROM snapshots_v2 WHERE account=?";
      this.stmtSelectByAccount = this.db.prepare(selectCards + " ORDER BY computer,engine,session");
      this.stmtSelectCard = this.db.prepare(`SELECT card, state, observed, activityVersion FROM snapshots_v2 WHERE ${where} AND excluded=0`);
      this.stmtSelectCandidates = this.db.prepare(selectCards + " AND excluded=0 ORDER BY computer,engine,session");
      this.stmtSelectBySession = this.db.prepare(selectCards + " AND session=? AND excluded=0");
      this.stmtUpsert = this.db.prepare(`INSERT OR REPLACE INTO snapshots_v2
        (account,computer,engine,session,card,state,observed,excluded,evidenceHash,activityVersion,observationVersion,visibleDigest,runtimeAdvanced,catalogMetaAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.stateCache.clear();
    this.db.close();
  }

  private read(card: string, state: Uint8Array, observed: number | null, now: number): SessionCardV2 {
    const c = decodeCard(card, state);
    if (c.readStatus === "unreadable") return c;
    const stale = now - (observed ?? c.readAt) > this.staleAfter;
    const idleMs = c.lastActivityAt === null ? null : Math.max(0, now - c.lastActivityAt);
    const cacheRemainingMs = idleMs === null || c.cacheTtlMs === null ? null : Math.max(0, c.cacheTtlMs - idleMs);
    const cacheState = cacheRemainingMs === null ? "unknown" : cacheRemainingMs > 0 ? "hot" : "cold";
    if (c.readStatus === "partial") return { ...c, idleMs, cacheRemainingMs, cacheState,
      ...(stale ? { lifecycle: "unknown" as const, hasReliableRuntimeLifecycle: false, degradedReason: "stale_runtime_only" as const } : {}) };
    return { ...c, readStatus: stale ? "stale" : "fresh", idleMs: idleMs!, cacheRemainingMs: cacheRemainingMs!,
      cacheState: cacheRemainingMs! > 0 ? "hot" : "cold" };
  }

  get(ref: SessionRef): SessionCardV2 | undefined {
    const row = this.stmtSelectCard.get(...key(ref));
    if (!row) return undefined;
    return this.read(String(row.card), row.state as Uint8Array, row.observed as number | null, this.now());
  }

  getActivityVersion(ref: SessionRef): number | undefined {
    const row = this.db.prepare(`SELECT COALESCE(observationVersion,activityVersion) AS activityVersion FROM snapshots_v2 WHERE ${where} AND excluded=0`).get(...key(ref));
    return row?.activityVersion as number | undefined;
  }

  readDispatchCards(auth: TrustedSnapshotAuthScope, sessionId?: string) {
    const { cards, activityVersions, runtimeAdvances, visibleDigests } = this.readCards(auth, { includeArchived: true }, { sessionId });
    return { cards, activityVersions, runtimeAdvances, visibleDigests, snapshotEpoch: this.snapshotEpoch, accountScope: auth.accountScope, authorizationRevision: auth.currentAuthorizationRevision };
  }

  async reconcile(input: SnapshotUpstreamFrom01) {
    const entries = new Map<string, { ref: SessionRef; source: Source }>();
    for (const { ref } of [...input.recordFiles ?? [], ...input.liveSessions ?? []]) {
      if (input.accountScope !== ref.accountScope || input.engine !== ref.engine || input.computerId !== ref.computerId) {
        throw new Error("Mixed snapshot scope");
      }
    }
    for (const record of input.recordFiles ?? []) {
      entries.set(record.ref.sessionId, { ref: record.ref, source: { recordPath: record.recordPath, archived: record.archived } });
    }
    for (const live of input.liveSessions ?? []) {
      const entry = entries.get(live.ref.sessionId) ?? { ref: live.ref, source: {} };
      entry.source.live = live;
      entries.set(live.ref.sessionId, entry);
    }
    for (const { ref, source } of entries.values()) {
      await this.ingest(ref, source, input.testRegistry);
    }
  }

  ingest(ref: SessionRef, source: Source, registry?: PortableTestRegistry) {
    if (source.live && !sameSessionRef(ref, source.live.ref)) throw new Error("Mixed snapshot scope");
    return this.queueUpdate(ref, source, registry);
  }

  // Coalesce transcript reads, but commit catalog eligibility and runtime edges together.
  protected observeCatalog(ref: SessionRef, observation: Pick<Source,
    "live" | "catalogMetaAt" | "archived" | "workspaceDir" | "origin" | "title" | "workItemId">,
    registry?: PortableTestRegistry) {
    return this.queueUpdate(ref, observation, registry, true);
  }

  private queueUpdate(ref: SessionRef, source: Source, registry?: PortableTestRegistry, skipTranscript = false) {
    const input = structuredClone({ ref, source });
    const operation = this.writes.then(() => this.update(input.ref, input.source, registry, skipTranscript));
    this.writes = operation.then(() => {}, () => {});
    return operation;
  }

  private loadState(ref: SessionRef, row?: Record<string, unknown>): State {
    if (!row) return { facts: emptyFacts() };
    const cacheKey = JSON.stringify(key(ref));
    const cached = this.stateCache.get(cacheKey);
    if (cached && cached.bytes.equals(row.state as Uint8Array)) return cached.state;
    return unpack(row.state as Uint8Array);
  }

  private async update(ref: SessionRef, source: Source, registry?: PortableTestRegistry, skipTranscript = false) {
    const refKey = key(ref);
    const cacheKey = JSON.stringify(refKey);
    const row = this.stmtSelectRow.get(...refKey) as Record<string, unknown> | undefined;
    const previous: SessionCardV2 | undefined = row && decodeCard(String(row.card), row.state as Uint8Array);
    // An archive can be the first and last catalog row we ever see. Never
    // create a dispatchable card or recover a failed lookup without indexing.
    if (skipTranscript && ((!previous && !source.archived) || previous?.readStatus === "unreadable" || row?.excluded)) return;
    // Never expose an in-progress checkpoint to a reader of the committed digest.
    const prior = this.loadState(ref, row);
    // Older databases kept the catalog clock inside the compressed checkpoint.
    const { facts: committedFacts, catalogMetaAt: legacyCatalogAt, ...checkpoint } = prior;
    let catalogClock = typeof row?.catalogMetaAt === "number" ? row.catalogMetaAt : legacyCatalogAt;
    const state: State = { ...structuredClone(checkpoint), facts: copyFacts(committedFacts) };
    if (state.live && typeof row?.observed === "number") state.live = { ...state.live, observedAt: row.observed };
    // Desktop runtime and directory metadata can advance independently, including across restarts.
    const catalogFields = ["archived", "workspaceDir", "title", "origin", "workItemId"] as const;
    const catalogMetaAt = source.catalogMetaAt ??
      (catalogFields.some(field => source[field] !== undefined) ? source.live?.observedAt : undefined);
    if (catalogMetaAt !== undefined && catalogMetaAt < (catalogClock ?? 0)) {
      for (const field of catalogFields) delete source[field];
    } else if (catalogMetaAt !== undefined) catalogClock = catalogMetaAt;
    delete source.catalogMetaAt;
    const lastLive = state.live?.observedAt ?? 0;
    if (source.live && state.live && source.live.observedAt < lastLive) source = { ...source, live: state.live };
    const changedPath = source.recordPath && state.recordPath !== source.recordPath;
    const { shellObservation, awaitingTranscript, managedTurnCompleted, managedTurnEndedAt, priorManagedTurns, ...metadata } = source;
    // Preserve the first catalog workspace independently of native checkpoint resets and cwd changes.
    const launch = state.catalogLaunchWorkspaceDir || metadata.catalogLaunchWorkspaceDir?.trim() ||
      state.workspaceDir?.trim() || metadata.workspaceDir?.trim();
    if (launch) metadata.catalogLaunchWorkspaceDir = launch;
    else delete metadata.catalogLaunchWorkspaceDir;
    if (metadata.archived === undefined) delete metadata.archived;
    // A live-only observation cannot erase a previously discovered transcript or a lookup failure.
    if (source.readError || (awaitingTranscript && (prior.recordPath !== undefined || !source.live?.pidAlive))) {
      metadata.recordPath = null;
    }
    const live = source.live ?? state.live;
    if ((ref.engine === "cc" || ref.engine === "codex") && live && (!live.pidAlive || live.state === "closed") &&
        metadata.recordPath === undefined && state.recordPath === undefined) {
      metadata.recordPath = null;
      metadata.readError ??= "record_not_found";
    }
    const onlyObservation = !priorManagedTurns?.length && !managedTurnCompleted && !shellObservation && Object.entries(metadata).every(([field, value]) => {
      if (field !== "live") return state[field as keyof State] === value;
      const old = state.live, next = source.live;
      return old && next && old.state === next.state && old.activeTurnId === next.activeTurnId && old.pidAlive === next.pidAlive;
    });
    Object.assign(state, metadata);
    if (metadata.recordPath) state.readError = undefined;
    const now = this.now();
    const reuseObservation = (card: Exclude<SessionCardV2, { readStatus: "unreadable" }>) => {
      const excluded = excludeSession(ref, state, card.workspaceDir, registry, !!row!.excluded);
      const observed = state.live?.observedAt ?? null;
      if (observed !== row!.observed || (catalogClock ?? null) !== row!.catalogMetaAt || excluded !== !!row!.excluded) {
        this.db.prepare(`UPDATE snapshots_v2 SET observed=?, catalogMetaAt=?, excluded=? WHERE ${where}`)
          .run(observed, catalogClock ?? null, Number(excluded), ...refKey);
      }
      return excluded ? undefined : this.read(String(row!.card), row!.state as Uint8Array, observed, now);
    };
    if (onlyObservation && (skipTranscript || state.recordPath === undefined) && previous && previous.readStatus !== "unreadable") {
      return reuseObservation(previous);
    }
    const version = previous && previous.readStatus !== "unreadable" ? previous.provenance.snapshotVersion + 1 : 1;
    const baseline = previous?.readStatus === "unreadable" ? prior.lastReadable : prior;
    const nativeIds: (string | undefined)[] = [];
    let card: SessionCardV2;
    let evidenceHash = "";
    let rewritten = false;
    try {
      if (state.recordPath === null) throw Object.assign(new Error(), { code: state.readError ?? "record_not_found" });
      if (!skipTranscript && state.recordPath && (ref.engine === "cc" || ref.engine === "codex")) {
        const stat = fs.statSync(state.recordPath);
        if (!stat.isFile()) throw new Error("invalid_record");
        fs.accessSync(state.recordPath, fs.constants.R_OK);
        // Rebuild after an outage even if an in-place replacement preserved the file metadata.
        const recovering = previous?.readStatus === "unreadable";
        const rebuild = state.parserVersion !== parserVersion || state.cursor?.parserVersion !== parserVersion;
        const unchanged = !rebuild && !changedPath && matchesFile(state, stat) && !state.cursor?.truncated && previous && previous.readStatus !== "unreadable";
        if (unchanged && onlyObservation) return reuseObservation(previous);
        if (!unchanged) {
          // After rollback, a growing file can restore an earlier prefix rather than append to the shorter one.
          const restoring = state.activityAnchor && state.cursor && !state.cursor.truncated && stat.size > state.cursor.end;
          // Inodes can be reused after unlink. Older checkpoints need one full read.
          if (state.cursor && !changedPath && stat.ino === state.inode && stat.size > state.cursor.end) {
            rewritten = !state.boundaryDigest || boundaryDigest(state.recordPath, state.cursor.end) !== state.boundaryDigest;
          }
          if (!state.cursor || rewritten || rebuild || changedPath || recovering || restoring || stat.ino !== state.inode || stat.size < state.cursor.end ||
              (stat.size === state.cursor.end && stat.mtimeMs !== state.mtime)) {
            if (rebuild || recovering) state.launchWorkspaceDir = undefined;
            state.parserVersion = parserVersion;
            state.cursor = { parserVersion, offset: 0, end: stat.size, truncated: false };
            state.facts = emptyFacts();
            state.ambiguous = undefined;
          }
          state.inode = stat.ino;
          state.mtime = stat.mtimeMs;
          state.cursor.end = stat.size;
          state.boundaryDigest = boundaryDigest(state.recordPath, stat.size);
          const reader = ref.engine === "cc" ? readClaudeCodeSession : readCodexSession;
          // Legacy facts mixed native edits with external changes. Only subtract native edits
          // from the old folded turns, even when the file grew before the upgrade.
          const legacy = !recovering && !state.shell && baseline?.ambiguous && baseline.recordPath === state.recordPath &&
            state.cursor.offset === 0 ? baseline : undefined;
          const external = legacy && new Map([...legacy.facts.touched].map(file =>
            [file, legacy.facts.items.get("touched_file:" + file) ?? legacy.facts.turns]));
          await reader(state.recordPath, { computerId: ref.computerId, checkpoint: state.cursor,
            onStandalonePullRequests: urls => foldPullRequests(state.facts, urls),
            onSpans: spans => {
              // Include the previous tail on incremental reads. Only the final
              // count delta is eligible for pairing, also after a full rebuild.
              if (prior.unpairedRuntimeCompletions || prior.live?.activeTurnId) {
                for (const span of spans) if (span.human || span.automatic) nativeIds.push(span.turnId);
              }
              for (const span of spans.slice(0, -1)) {
                foldSpan(state.facts, span);
                if (legacy && external && state.facts.turns <= legacy.facts.turns) {
                  for (const file of span.editedFiles) external.delete(file);
                  for (const file of span.shellFiles) external.delete(file);
                }
              }
            } });
          if (state.cursor.sessionId && state.cursor.sessionId !== ref.sessionId) throw new Error("identity_mismatch");
          if (legacy?.ambiguous && external && (!legacy.cursor?.sessionId || legacy.cursor.sessionId === ref.sessionId)) {
            state.shell = { recordPath: state.recordPath, touched: external, ambiguous: structuredClone(legacy.ambiguous) };
          }
        }
      }
      if ((ref.engine === "cc" || ref.engine === "codex") && state.live &&
          (!state.live.pidAlive || state.live.state === "closed") && !hasNativeContent(state)) {
        throw Object.assign(new Error(), { code: "empty_transcript" });
      }
      state.launchWorkspaceDir = state.cursor?.launchWorkspaceDir || state.launchWorkspaceDir || state.cursor?.cwd;
      // External observations survive native checkpoint rebuilds, but never follow a different transcript.
      if (state.shell?.recordPath && state.recordPath) {
        if (state.shell.recordPath !== state.recordPath) {
          if (baseline && baseline.recordPath === state.shell.recordPath && await sameTranscript(ref, baseline, state)) {
            state.shell.recordPath = state.recordPath;
          } else delete state.shell;
        } else if (baseline?.cursor && state.cursor &&
            (rewritten || baseline.inode !== state.inode || state.cursor.end < baseline.cursor.end ||
              previous?.readStatus === "unreadable" || (state.cursor.end === baseline.cursor.end && baseline.mtime !== state.mtime)) &&
            !(await sameTranscript(ref, baseline, state))) {
          delete state.shell;
        }
      }
      if (shellObservation) {
        const peers = shellObservation.concurrentSessions.filter(s => s.ref.accountScope === ref.accountScope && s.ref.computerId === ref.computerId);
        const refs = new Map([ref, ...peers.map(p => p.ref)].map(r => [JSON.stringify(key(r)), r]));
        const result = attributeShellChanges({ ...shellObservation, sessionId: JSON.stringify(key(ref)),
          workspaceDir: state.cursor?.cwd || state.workspaceDir || "",
          concurrentSessions: peers.map(p => ({ ...p, sessionId: JSON.stringify(key(p.ref)) })) });
        const shell = state.shell ??= { recordPath: state.recordPath, touched: new Map(), ambiguous: new Map() };
        for (const file of result.attributed) shell.touched.set(file, state.facts.turns);
        for (const entry of result.ambiguous) shell.ambiguous.set(entry.path, entry.candidateSessionIds.map(id => refs.get(id)!));
      }
      if (state.shell) {
        state.shell.recordPath ??= state.recordPath;
        mergeShellFiles(state.facts, state.shell);
        state.ambiguous = state.shell.ambiguous;
      }
      const facts = project(state);
      evidenceHash = sha256(JSON.stringify([!!facts.incompleteProtection, ...facts.items.keys()]));
      card = cardFor(ref, state, now, version, facts);
      delete state.lastReadable;
    } catch (err) {
      // Recovery compares against the last valid observation, never the empty error projection.
      if (previous && previous.readStatus !== "unreadable") {
        const { recordPath, cursor, boundaryDigest, inode, mtime, facts, ambiguous } = prior;
        state.lastReadable = { recordPath, cursor, boundaryDigest, inode, mtime, facts, ambiguous };
      }
      state.cursor = undefined;
      state.boundaryDigest = undefined;
      state.ambiguous = undefined;
      state.inode = state.mtime = undefined;
      state.facts = emptyFacts();
      const lastKnown = previous?.readStatus === "unreadable" ? previous.lastKnown : previous && {
        capturedAt: previous.readAt, lifecycle: previous.lifecycle, contextTokens: previous.contextTokens ?? undefined };
      card = { ref, readStatus: "unreadable", readError: (err as NodeJS.ErrnoException).code ?? "invalid_record",
        workspaceDir: previous?.workspaceDir ?? state.workspaceDir ?? null, readAt: now, lifecycle: "unknown",
        contextTokens: null, turnCount: null, cacheState: "unknown", hasReliableRuntimeLifecycle: false, lastKnown };
    }
    const excluded = excludeSession(ref, state, card.workspaceDir ?? "", registry, !!row?.excluded);
    const activityChanged = activityProgress(ref.engine, prior, baseline, state, card.readStatus !== "unreadable",
      nativeIds, managedTurnCompleted, priorManagedTurns, managedTurnEndedAt);
    // A first observation has no earlier dispatch baseline to restore.
    if (!row) {
      delete state.activityAnchor;
      delete state.pendingRecorded;
    }
    state.activityVersion = row ? (prior.activityVersion ?? 1) + Number(activityChanged) : 1;
    // The native observation API also reports the first model materialization
    // of a live-only session. Dispatch consumes only the logical turn version.
    const firstModel = prior.pendingRecorded && previous?.readStatus === "partial" && previous.lastActivityAt == null &&
      card.readStatus !== "unreadable" && card.lastActivityAt != null;
    if (prior.observationVersion !== undefined || (firstModel && !activityChanged)) {
      state.observationVersion = (prior.observationVersion ?? prior.activityVersion ?? 1) + Number(activityChanged || firstModel);
    }
    const bytes = pack(state);
    const encoded = JSON.stringify(card, (key, value) =>
      key === "protectedHeadManifest" || key === "protectedTailManifest" ? undefined : value), observed = state.live?.observedAt ?? null;
    this.stmtUpsert.run(...refKey, encoded, bytes, observed, Number(excluded), evidenceHash, state.activityVersion, state.observationVersion ?? null, visibleActivityDigest(state), Number(!!state.runtimeAdvanced), catalogClock ?? null);
    if (this.stateCache.size > 512) this.stateCache.delete(this.stateCache.keys().next().value!);
    this.stateCache.set(cacheKey, { state, bytes });
    return excluded ? undefined : this.read(encoded, bytes, observed, now);
  }

  enumerateAuthorizedSnapshots(auth: TrustedSnapshotAuthScope, filter: PortableSessionSnapshotFilter = {}): SnapshotReadResultV2 {
    const result = this.readSnapshot(auth, filter);
    if (Object.keys(filter).length) {
      this.db.prepare("INSERT OR IGNORE INTO snapshot_filters(digest,filterJson) VALUES(?,?)")
        .run(result.snapshotDigest, JSON.stringify(filter));
    }
    return result;
  }

  private readCards(auth: TrustedSnapshotAuthScope, filter: PortableSessionSnapshotFilter, dispatch?: { sessionId?: string }) {
    const activityVersions: number[] = [];
    const runtimeAdvances: boolean[] = [];
    const visibleDigests: (string | undefined)[] = [];
    const readAt = this.now();
    const cards: SessionCardV2[] = [];
    let excludedTestCount = 0;
    const degradedSources: SnapshotReadResultV2["degradedSources"][number][] = [];
    const hashes: string[] = [];
    const account = JSON.stringify(auth.accountScope);
    const rows = !dispatch ? this.stmtSelectByAccount.all(account) : dispatch.sessionId === undefined
      ? this.stmtSelectCandidates.all(account) : this.stmtSelectBySession.all(account, dispatch.sessionId);
    for (const row of rows) {
      const card = this.read(String(row.card), row.state as Uint8Array, row.observed as number | null, readAt);
      const { engine, computerId } = card.ref;
      if (!isTrustedScopeAuthorizedForRef(auth, card.ref).ok ||
          (filter.engines && !filter.engines.includes(engine)) || (filter.computerIds && !filter.computerIds.includes(computerId)) ||
          (filter.workspaceDir && normalizeWorkspacePath(filter.workspaceDir) !== normalizeWorkspacePath(card.workspaceDir ?? "")) ||
          (!filter.includeArchived && card.lifecycle === "archived")) continue;
      if (row.excluded) { excludedTestCount++; continue; }
      activityVersions.push(Number(row.activityVersion));
      if (dispatch) runtimeAdvances.push(!!row.runtimeAdvanced);
      if (dispatch) visibleDigests.push(typeof row.visibleDigest === "string" ? row.visibleDigest : undefined);
      hashes.push(String(row.evidenceHash));
      if (card.readStatus !== "unreadable" && card.ambiguousFiles.length) {
        cards.push({ ...card, ambiguousFiles: card.ambiguousFiles.map(f => ({ ...f,
          candidateRefs: f.candidateRefs.filter(r => isTrustedScopeAuthorizedForRef(auth, r).ok) })) });
      } else cards.push(card);
      if (card.readStatus !== "fresh") degradedSources.push({ computerId, engine,
        reason: card.readStatus === "unreadable" ? card.readError : card.readStatus === "partial" ? card.degradedReason : "stale" });
    }
    return { cards, activityVersions, runtimeAdvances, visibleDigests, hashes, readAt, excludedTestCount, degradedSources };
  }

  private readSnapshot(auth: TrustedSnapshotAuthScope, filter: PortableSessionSnapshotFilter = {}): SnapshotReadResultV2 {
    const { cards, hashes, readAt, excludedTestCount, degradedSources } = this.readCards(auth, filter);
    const hash = sha256(JSON.stringify([auth.userId, auth.accountScope, filter, hashes, canonicalizeSnapshotDigestRows(cards),
      cards.map(c => c.readStatus === "unreadable" ? key(c.ref) : [key(c.ref), c.workspaceDir, c.activeTurnId,
        c.workItemId, c.lastHumanMessage, c.constraintsHead, c.ambiguousFiles, c.touchedFiles, c.mentionedFiles, c.linkedPullRequests])]));
    const snapshotDigest = userSnapshotDigest(auth.userId, hash);
    return { cards, readAt, snapshotDigest, authorizationRevision: auth.currentAuthorizationRevision,
      accountScope: auth.accountScope, excludedTestCount, degradedSources, modelCallsUsed: 0 };
  }

  private filterFor(digest: string): PortableSessionSnapshotFilter | undefined {
    const row = this.stmtFilter.get(digest);
    return row ? JSON.parse(String(row.filterJson)) : undefined;
  }

  async refreshForDispatch(auth: TrustedSnapshotAuthScope, refs: readonly SessionRef[], expectedDigest: string,
    revision: number): Promise<RefreshDispatchResultV2> {
    if (revision !== auth.currentAuthorizationRevision) return { status: "rejected_scope_mismatch", reason: "authorization_revision_stale" };
    for (const ref of refs) {
      const check = isTrustedScopeAuthorizedForRef(auth, ref);
      if (!check.ok) return { status: "rejected_scope_mismatch", reason: check.reason };
    }
    const filter = this.filterFor(expectedDigest);
    const before = this.enumerateAuthorizedSnapshots(auth, filter);
    if (refs.some(ref => !before.cards.some(c => sameSessionRef(c.ref, ref)))) {
      return { status: "rejected_scope_mismatch", reason: "session_not_authorized" };
    }
    if (before.snapshotDigest !== expectedDigest) return {
      status: "digest_conflict", currentDigest: before.snapshotDigest, expectedDigest, snapshot: before };
    for (const ref of refs) await this.ingest(ref, {});
    const snapshot = this.enumerateAuthorizedSnapshots(auth, filter);
    return { status: "ok", changed: snapshot.snapshotDigest !== expectedDigest, snapshot };
  }

  getEvidenceSlice(auth: TrustedSnapshotAuthScope, ref: SessionRef, hint: RetrievalHintFrom03, expectedDigest: string,
    revision: number): SessionEvidenceResultV2 {
    if (revision !== auth.currentAuthorizationRevision) return { status: "rejected_unauthorized", reason: "authorization_revision_stale" };
    const check = isTrustedScopeAuthorizedForRef(auth, ref);
    if (!check.ok) return { status: "rejected_unauthorized", reason: check.reason };
    if (hint.accountScope !== auth.accountScope) return { status: "rejected_unauthorized", reason: "account_scope_mismatch" };
    this.db.exec("BEGIN");
    try {
      const snapshot = this.readSnapshot(auth, this.filterFor(expectedDigest));
      const card = snapshot.cards.find(c => sameSessionRef(c.ref, ref));
      if (!card) return { status: "rejected_unauthorized", reason: "session_not_in_authorized_snapshot" };
      if (snapshot.snapshotDigest !== expectedDigest) return { status: "digest_conflict", currentDigest: snapshot.snapshotDigest, expectedDigest };
      const refKey = key(ref);
      const row = this.stmtSelectState.get(...refKey) as Record<string, unknown> | undefined;
      const state = this.loadState(ref, row);
      const unreadableNotice = card.readStatus === "unreadable" ? card.readError : sourceNotice(state);
      return { status: "ok", slice: bindEvidenceOwner({ ref: { ...ref }, readAt: snapshot.readAt, authorizationRevision: revision, snapshotDigest: expectedDigest,
        ...selectEvidence(project(state), hint, !!unreadableNotice),
        ...(unreadableNotice ? { unreadableNotice } : {}) }, auth.userId) };
    } finally { this.db.exec("END"); }
  }
}
