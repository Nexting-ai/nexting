import { isSchedulerEngine, SCHEDULER_ENGINES, type SchedulerEngineId } from "./engines.js";

// All identifiers are opaque, host-authorized references. An engine login is local
// to its computer, not the user's account identity or a cross-engine join key.
export type PerceptionBinding = Readonly<{
  computerId: string;
  engine: SchedulerEngineId;
  engineAccount: string | null;
  connectionEpoch: string;
}>;

type ScopeId = Readonly<{ accountScope: string; projectKey: string; authorizationRevision: number }>;
export type PerceptionScope = ScopeId & Readonly<{ bindings: readonly PerceptionBinding[] }>;
export type PerceptionRef = ScopeId & Omit<PerceptionBinding, "connectionEpoch"> & Readonly<{ sessionId: string }>;
export type SessionObservation = Readonly<{
  sessionId: string;
  state: "idle" | "working" | "waiting_user" | "unknown" | "closed" | "archived";
  evidence: "turn" | "runtime" | "record";
  observedAt: number;
  expiresAt: number;
}>;
export type PerceptionQuota = Readonly<{
  engineAccount: string;
  source: "official" | "cli" | "session";
  remainingPercent: number | null;
  displayOnly?: boolean;
  observedAt: number;
  expiresAt: number;
}>;
export type PerceptionFrame = ScopeId & PerceptionBinding & Readonly<{
  revision: number;
  kind: "snapshot" | "delta";
  observedAt: number;
  expiresAt: number;
  connection: "online" | "offline" | "unknown";
  channelReady: boolean | null;
  supportsReview: boolean | null;
  coverage: "complete" | "partial" | "unreadable" | "unsupported";
  quota?: PerceptionQuota;
  sessions: readonly SessionObservation[];
  removed?: readonly string[];
}>;

// Pass a verified attempt only for the original work item. Never infer delivery
// from bridge readiness or an idle observation.
export type PerceptionQuery = Readonly<{
  now: number;
  pinned?: PerceptionRef;
  minimumRemainingPercent?: number;
  attempt?: Readonly<{
    workId: string;
    target: PerceptionRef;
    status: "unconfirmed" | "accepted" | "verified" | "returned";
  }>;
}>;

export type FrameOutcome = "accepted" | "rejected" | "duplicate" | "outdated" | "gap";

export type PerceptionReason =
  | "eligible" | "not_pinned" | "unverified_account" | "unsupported" | "offline"
  | "connection_unknown" | "not_ready" | "capability_unknown" | "capability_denied"
  | "unobserved" | "expired" | "working" | "waiting_user" | "closed" | "archived"
  | "partial" | "quota_exhausted" | "quota_unconfirmed" | "quota_below_minimum"
  | "already_attempted";

export type PerceivedSession = Readonly<{
  ref: PerceptionRef;
  state: SessionObservation["state"];
  evidence: SessionObservation["evidence"];
  observedAt: number;
  expiresAt: number;
  reason: PerceptionReason;
}>;

export type PerceivedSource = PerceptionBinding & Readonly<{
  coverage: PerceptionFrame["coverage"] | "missing" | "gap";
  connection: PerceptionFrame["connection"];
  channelReady: boolean | null;
  supportsReview: boolean | null;
  observedAt: number | null;
  expiresAt: number | null;
  quota: PerceptionQuota | null;
  revision: number | null;
}>;

export type PerceptionSnapshot = ScopeId & Readonly<{
  asOf: number;
  sources: readonly PerceivedSource[];
  sessions: readonly PerceivedSession[];
  candidates: readonly PerceptionRef[];
  followUp: "wait_for_connection" | "check_receipt" | "track" | "check_return" | "returned"
    | "target_unavailable" | null;
}>;

export type PerceptionChange = Readonly<{
  asOf: number;
  reset: boolean;
  sources: readonly PerceivedSource[];
  upserted: readonly PerceivedSession[];
  removed: readonly PerceptionRef[];
  followUp?: PerceptionSnapshot["followUp"];
}>;

// Upper bounds only. A host must independently prove the operation, engine
// login, current turn, task binding and connection before a session qualifies.
export const PERCEPTION_CAPABILITIES = Object.freeze(SCHEDULER_ENGINES.map(engine => Object.freeze({
  engine,
  review: engine === "cc" || engine === "codex" ? "automatic" :
    engine === "cursor" || engine === "grok" ? "pinned" : "observe",
} as const)));

const named = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const tick = (value: number) => Number.isSafeInteger(value) && value >= 0;
const sameScope = (a: ScopeId, b: ScopeId) => a.accountScope === b.accountScope &&
  a.projectKey === b.projectKey && a.authorizationRevision === b.authorizationRevision;
const sourceKey = (item: Pick<PerceptionBinding, "computerId" | "engine">) =>
  JSON.stringify([item.computerId, item.engine]);
const sessionKey = (ref: PerceptionRef) => JSON.stringify([ref.computerId, ref.engine, ref.engineAccount, ref.sessionId]);
const sameTarget = (a: PerceptionRef, b: PerceptionRef) => sameScope(a, b) && sessionKey(a) === sessionKey(b);
const sameBinding = (a: PerceptionBinding, b: PerceptionBinding) => a.connectionEpoch === b.connectionEpoch &&
  a.engineAccount === b.engineAccount && a.engine === b.engine && a.computerId === b.computerId;

function scopeId({ accountScope, projectKey, authorizationRevision }: ScopeId): ScopeId {
  return { accountScope, projectKey, authorizationRevision };
}

function checkedBindings(scope: PerceptionScope) {
  if (!named(scope.accountScope) || !named(scope.projectKey) || !tick(scope.authorizationRevision)) {
    throw new Error("invalid_perception_scope");
  }
  const bindings = new Map<string, PerceptionBinding>();
  for (const { computerId, engine, engineAccount, connectionEpoch } of scope.bindings) {
    const key = sourceKey({ computerId, engine });
    if (!named(computerId) || !isSchedulerEngine(engine) || !named(connectionEpoch) ||
        !(engineAccount === null || named(engineAccount)) || bindings.has(key)) {
      throw new Error("invalid_perception_binding");
    }
    bindings.set(key, { computerId, engine, engineAccount, connectionEpoch });
  }
  return bindings;
}

type SourceState = {
  revision: number;
  observedAt: number;
  expiresAt: number;
  connection: PerceptionFrame["connection"];
  channelReady: boolean | null;
  supportsReview: boolean | null;
  coverage: PerceivedSource["coverage"];
  quota: PerceptionQuota | null;
  heldZero?: PerceptionQuota;
  sessions: Map<string, SessionObservation>;
  // Absence in a complete snapshot supersedes older facts. Keep per-ID
  // removals only until the next complete snapshot subsumes them.
  idleFrom: number;
  absentAt: number;
  removedAt: Map<string, number>;
};

function quotaFor(frame: PerceptionFrame, now: number, previous: PerceptionQuota | null = null): PerceptionQuota | null {
  const q = frame.quota;
  if (!q) return previous;
  if (!named(q.engineAccount) || q.engineAccount !== frame.engineAccount ||
      !["official", "cli", "session"].includes(q.source) || !tick(q.observedAt) ||
      !tick(q.expiresAt) || q.observedAt > frame.observedAt || q.expiresAt < q.observedAt ||
      (q.remainingPercent !== null && (!Number.isFinite(q.remainingPercent) ||
        q.remainingPercent < 0 || q.remainingPercent > 100))) return previous;
  const { engineAccount, source, remainingPercent, observedAt } = q;
  const authoritative = previous && !previous.displayOnly && previous.remainingPercent !== null;
  const usable = !q.displayOnly && remainingPercent !== null && q.expiresAt > now;
  const comparable = authoritative || !usable;
  if (comparable && previous && previous.observedAt > observedAt) return previous;
  const tied = comparable && previous?.observedAt === observedAt;
  // Only newer, usable evidence can lift a known limit. A failed refresh,
  // a supplemental window, or a duplicate cannot renew or relax that limit.
  if (authoritative && (!usable || (tied && remainingPercent >= previous.remainingPercent))) return previous;
  const expiresAt = tied ? Math.min(previous.expiresAt, q.expiresAt) : q.expiresAt;
  return { engineAccount, source, remainingPercent, observedAt, expiresAt, displayOnly: q.displayOnly === true };
}

// A lost session update does not erase an independently timed quota limit.
// Until resync, a reading can block or tighten a live limit, never grant
// positive quota or extend the period in which a minimum can be satisfied.
function quotaDuringGap(frame: PerceptionFrame, now: number, previous: PerceptionQuota | null) {
  const next = quotaFor(frame, now, previous);
  if (!next || next === previous || next.displayOnly || next.expiresAt <= now || next.remainingPercent === null) return previous;
  if (next.remainingPercent === 0) return next;
  if (!previous || previous.displayOnly || previous.expiresAt <= now || previous.remainingPercent === null ||
      next.remainingPercent >= previous.remainingPercent) return previous;
  return { ...next, expiresAt: Math.min(previous.expiresAt, next.expiresAt) };
}

// A shorter zero during a gap must not release a longer confirmed block.
// Keep the newest reading for ordering and the longer zero with its original
// provenance. A fresh positive reading after resync clears both.
function quotaState(frame: PerceptionFrame, now: number, old: SourceState | undefined, gap: boolean) {
  const previous = old?.quota ?? null;
  const quota = gap ? quotaDuringGap(frame, now, previous) : quotaFor(frame, now, previous);
  const protecting = gap || (old?.heldZero?.expiresAt ?? 0) > now;
  if (!protecting || quota?.remainingPercent !== 0 || quota.displayOnly) return { quota };
  const prior = old?.heldZero ?? previous;
  const longest = prior?.remainingPercent === 0 && !prior.displayOnly && prior.expiresAt > quota.expiresAt
    ? prior : quota;
  return { quota, heldZero: longest.expiresAt > now ? longest : undefined };
}

function sourceView(binding: PerceptionBinding, state: SourceState | undefined, now: number): PerceivedSource {
  const live = state && now < state.expiresAt && state.coverage !== "gap";
  const online = live && state.connection === "online";
  const quota = state?.heldZero && state.quota && state.quota.expiresAt <= now && now < state.heldZero.expiresAt
    ? state.heldZero : state?.quota;
  return {
    ...binding,
    coverage: state?.coverage ?? "missing",
    connection: live ? state.connection : "unknown",
    channelReady: online ? state.channelReady : null,
    supportsReview: online ? state.supportsReview : null,
    observedAt: state?.observedAt ?? null,
    expiresAt: state?.expiresAt ?? null,
    quota: quota ? { ...quota, displayOnly: !!quota.displayOnly || now >= quota.expiresAt } : null,
    revision: state?.revision ?? null,
  };
}

function reasonFor(query: PerceptionQuery, source: PerceivedSource, ref: PerceptionRef,
                   state: SessionObservation["state"], expired: boolean): PerceptionReason {
  if (query.attempt) return "already_attempted";
  if (query.pinned && !sameTarget(query.pinned, ref)) return "not_pinned";
  if (source.engineAccount === null) return "unverified_account";
  const support = PERCEPTION_CAPABILITIES.find(c => c.engine === ref.engine)?.review;
  if (!support || support === "observe" || source.coverage === "unsupported") return "unsupported";
  if (source.connection === "offline") return "offline";
  if (source.connection !== "online") return "connection_unknown";
  if (source.channelReady !== true) return "not_ready";
  if (source.supportsReview !== true) return source.supportsReview === false ? "capability_denied" : "capability_unknown";
  if (source.coverage === "unreadable") return "unobserved";
  if (expired) return "expired";
  if (state === "unknown") return "unobserved";
  if (state !== "idle") return state;
  if (!query.pinned && (source.coverage === "partial" || support === "pinned")) return "partial";
  const remaining = source.quota?.displayOnly ? null : source.quota?.remainingPercent ?? null;
  if (remaining === 0) return "quota_exhausted";
  const floor = query.minimumRemainingPercent;
  if (floor !== undefined) {
    if (remaining === null || !Number.isFinite(floor) || floor < 0 || floor > 100) return "quota_unconfirmed";
    if (remaining < floor) return "quota_below_minimum";
  }
  return "eligible";
}

function followUp(query: PerceptionQuery, snapshot: ScopeId, sources: PerceivedSource[],
                  sessions: PerceivedSession[]): PerceptionSnapshot["followUp"] {
  const { attempt, pinned } = query;
  if (!attempt) return pinned && !sessions.some(s => sameTarget(s.ref, pinned)) ? "target_unavailable" : null;
  const { target } = attempt;
  const source = sources.find(s => s.computerId === target.computerId && s.engine === target.engine &&
    s.engineAccount !== null && s.engineAccount === target.engineAccount);
  if (!source || !sameScope(snapshot, target) || !named(attempt.workId) || !named(target.sessionId) ||
      (pinned && !sameTarget(target, pinned))) return "target_unavailable";
  switch (attempt.status) {
    case "returned": return "returned";
    case "verified": return "check_return";
    case "accepted": return "track";
    case "unconfirmed": return source.connection === "online" ? "check_receipt" : "wait_for_connection";
    default: return "target_unavailable";
  }
}

// One observer per host authorization context. No background reads or timers.
// A monotonic high-water mark prevents clock rollback from renewing evidence.
export function createPerceptionObserver(initial: PerceptionScope) {
  let scope = scopeId(initial);
  let bindings = checkedBindings(initial);
  const states = new Map<string, SourceState>();
  let clock = 0;

  function replaceScope(next: PerceptionScope): void {
    if (next.accountScope === scope.accountScope && next.authorizationRevision < scope.authorizationRevision) return;
    const updated = checkedBindings(next);
    for (const [key, binding] of bindings) {
      const replacement = updated.get(key);
      if (!sameScope(scope, next) || !replacement || !sameBinding(binding, replacement)) states.delete(key);
    }
    scope = scopeId(next);
    bindings = updated;
  }

  function apply(frame: PerceptionFrame, now: number): FrameOutcome {
    const key = sourceKey(frame);
    const binding = bindings.get(key);
    if (!binding || !sameScope(scope, frame) || !sameBinding(binding, frame) || !tick(now)) return "rejected";
    const old = states.get(key);
    const repairing = old?.coverage === "gap" && frame.kind === "snapshot" && frame.coverage === "complete" &&
      frame.connection === "online" && frame.expiresAt > Math.max(clock, now);
    if (!tick(frame.revision) || !tick(frame.observedAt) || frame.observedAt > now) return "rejected";
    if (old && (frame.revision < old.revision || frame.observedAt < old.observedAt)) return "outdated";
    if (old && frame.revision === old.revision && !repairing) return "duplicate";
    clock = Math.max(clock, now);
    const { revision, observedAt, connection } = frame;
    // If an event is missing, do not keep offering the old idle session. Only
    // an authoritative snapshot can establish a new baseline.
    const gap = (): FrameOutcome => {
      states.set(key, { revision, observedAt, expiresAt: observedAt, coverage: "gap",
        connection: "unknown", channelReady: null, supportsReview: null,
        sessions: new Map(Array.from(old?.sessions ?? [], ([id, row]) => [id, { ...row, state: "unknown" }])),
        idleFrom: observedAt, absentAt: old?.absentAt ?? -1, removedAt: old?.removedAt ?? new Map(),
        ...quotaState(frame, clock, old, true) });
      return "gap";
    };
    if (old?.coverage === "gap" && !repairing) return gap();
    if (frame.kind === "delta" && (!old || (old.coverage !== "complete" && old.coverage !== "partial") ||
        revision !== old.revision + 1 || old.connection !== "online" || clock >= old.expiresAt)) return gap();
    if (!["snapshot", "delta"].includes(frame.kind) || !["online", "offline", "unknown"].includes(connection) ||
        !["complete", "partial", "unreadable", "unsupported"].includes(frame.coverage) ||
        !tick(frame.expiresAt) || frame.expiresAt < observedAt || !Array.isArray(frame.sessions) ||
        (frame.removed !== undefined && !Array.isArray(frame.removed))) return gap();

    const readable = frame.coverage === "complete" || frame.coverage === "partial";
    // Evidence sampled before a loss of continuity cannot re-establish idle,
    // even if a later envelope or another delta brings it back.
    const idleFrom = !readable || connection !== "online" ? observedAt :
      Math.max(old?.idleFrom ?? 0, old && old.expiresAt <= clock ? old.expiresAt : 0);
    const replace = frame.kind === "snapshot" && frame.coverage === "complete" && connection === "online";
    const sessions = replace ? new Map<string, SessionObservation>() : new Map(old?.sessions);
    const removedAt = replace ? new Map<string, number>() : new Map(old?.removedAt);
    const seen = new Set<string>();
    if (readable && connection === "online") {
      for (const id of frame.removed ?? []) {
        if (!named(id) || seen.has(id)) return gap();
        seen.add(id);
        sessions.delete(id);
        if (!replace) removedAt.set(id, observedAt);
      }
      for (const row of frame.sessions) {
        if (!row || !named(row.sessionId) || seen.has(row.sessionId) ||
            !tick(row.observedAt) || !tick(row.expiresAt) || row.observedAt > observedAt ||
            row.expiresAt < row.observedAt ||
            !["record", "turn", "runtime"].includes(row.evidence) ||
            !["idle", "working", "waiting_user", "closed", "archived", "unknown"].includes(row.state)) return gap();
        const { sessionId, evidence, state, observedAt: sampled, expiresAt } = row;
        const prior = old?.sessions.get(sessionId);
        seen.add(sessionId);
        if (!prior && old && sampled <= (old.removedAt.get(sessionId) ?? old.absentAt)) continue;
        removedAt.delete(sessionId);
        // A fresh envelope alone cannot renew an old observation or reverse a
        // concurrent busy/approval signal into an idle signal.
        if (prior && sampled < prior.observedAt) {
          sessions.set(sessionId, prior);
        } else if (prior && sampled === prior.observedAt && prior.state !== state && state === "idle") {
          sessions.set(sessionId, { ...prior, state: "unknown" });
        } else {
          sessions.set(sessionId, { sessionId, state: evidence === "record" ? "unknown" : state,
            evidence, observedAt: sampled, expiresAt: prior && sampled === prior.observedAt
              ? Math.min(prior.expiresAt, expiresAt) : expiresAt });
        }
      }
    }
    if (frame.kind === "snapshot" || !readable || connection !== "online") {
      // Truncation or a read failure must not look like a complete, empty list.
      for (const [id, row] of sessions) {
        if (!seen.has(id)) sessions.set(id, { ...row, state: "unknown" });
      }
    }
    // A delta can update a known row, never certify that a truncated list is complete.
    const coverage = frame.kind === "delta" && old?.coverage === "partial" && frame.coverage === "complete"
      ? "partial" : frame.coverage;
    states.set(key, { revision, observedAt, expiresAt: frame.expiresAt, connection,
      channelReady: frame.channelReady, supportsReview: frame.supportsReview,
      coverage, ...quotaState(frame, clock, old, false), sessions, removedAt,
      idleFrom, absentAt: replace ? observedAt : old?.absentAt ?? -1 });
    return "accepted";
  }

  function read(query: PerceptionQuery): PerceptionSnapshot {
    if (!tick(query.now)) throw new Error("invalid_perception_time");
    clock = Math.max(clock, query.now);
    const sources: PerceivedSource[] = [];
    const sessions: PerceivedSession[] = [];
    const candidates: PerceptionRef[] = [];
    for (const [key, binding] of bindings) {
      const store = states.get(key);
      const source = sourceView(binding, store, clock);
      sources.push(source);
      if (!store) continue;
      for (const row of store.sessions.values()) {
        const ref = { ...scope, computerId: binding.computerId, engine: binding.engine,
          engineAccount: binding.engineAccount, sessionId: row.sessionId };
        const expired = clock >= row.expiresAt;
        // This also covers a retained row when the latest frame carried an older sample.
        const staleIdle = row.state === "idle" && row.observedAt < store.idleFrom;
        const state = expired || staleIdle || source.connection !== "online" ? "unknown" : row.state;
        const reason = reasonFor(query, source, ref, state, expired);
        sessions.push({ ref, state, reason, evidence: row.evidence, observedAt: row.observedAt, expiresAt: row.expiresAt });
        if (reason === "eligible") candidates.push(ref);
      }
    }
    return { ...scope, asOf: clock, sources, sessions, candidates, followUp: followUp(query, scope, sources, sessions) };
  }

  return { replaceScope, apply, read };
}

// Consumers keep their own cursors. On authorization or login changes they
// replace the entire view; removed private references must not cross scopes.
export function diffPerception(before: PerceptionSnapshot | undefined, after: PerceptionSnapshot): PerceptionChange {
  const prior = new Map(before?.sources.map(s => [sourceKey(s), s]));
  if (!before || !sameScope(before, after) || prior.size !== after.sources.length ||
      after.sources.some(s => {
        const old = prior.get(sourceKey(s));
        return !old || !sameBinding(s, old);
      })) {
    return { asOf: after.asOf, reset: true, sources: after.sources, upserted: after.sessions, removed: [], followUp: after.followUp };
  }
  const sources = after.sources.filter(s => {
    const old = prior.get(sourceKey(s));
    return !old || old.connection !== s.connection || old.coverage !== s.coverage ||
      old.channelReady !== s.channelReady || old.supportsReview !== s.supportsReview ||
      old.quota?.remainingPercent !== s.quota?.remainingPercent || old.quota?.source !== s.quota?.source ||
      old.quota?.displayOnly !== s.quota?.displayOnly;
  });
  const previous = new Map(before.sessions.map(row => [sessionKey(row.ref), row]));
  const upserted = after.sessions.filter(row => {
    const key = sessionKey(row.ref);
    const old = previous.get(key);
    previous.delete(key);
    return !old || old.reason !== row.reason || old.state !== row.state || old.evidence !== row.evidence;
  });
  return { asOf: after.asOf, reset: false, sources, upserted, removed: Array.from(previous.values(), r => r.ref),
    ...(after.followUp !== before.followUp ? { followUp: after.followUp } : {}) };
}
