import path from "node:path";
import type { PerceptionFrame, PerceptionScope, SessionObservation } from "./portable/agent-perception.js";
import { isSchedulerEngine, type SchedulerEngineId } from "./portable/engines.js";

// Structural subset of the local observer's bounded report. Never read a journal
// here or require a particular observer to be installed.
type LocalSession = Readonly<{
  sessionId: string;
  workspaceDir?: string;
  state: Exclude<SessionObservation["state"], "archived">;
  evidence: SessionObservation["evidence"];
  lastActivityAt: number;
  stale?: boolean;
}>;
export type LocalPerceptionReport = Readonly<{
  observedAt: number;
  activeEvidenceMs: number;
  engines: readonly Readonly<{
    engine: SchedulerEngineId;
    issue?: "not_found" | "unreadable" | "unsupported" | "partial";
    truncated?: boolean;
    counts?: Readonly<Record<LocalSession["state"], number>>;
    sessions: readonly LocalSession[];
  }>[];
}>;

/** Capture with the report, before any reconnect or login change. The host
 * supplies the exact authorized directory and native ID → opaque reference map
 * for this account, computer, project and engine. Neither a path nor an
 * observer's short login alias proves ownership. */
export type LocalPerceptionHost = Omit<PerceptionFrame, "kind" | "coverage" | "sessions" | "removed"> & Readonly<{
  workspaceDir: string;
  sessionRefs: ReadonlyMap<string, string>;
  maxSessionAgeMs: number;
}>;

// Local readers cap each engine at 50 rows and age silent starts or waits
// after 15 minutes. A host may impose a shorter lease.
const maxSessions = 50;
const maxActiveAgeMs = 15 * 60_000;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

/** Project one engine's observation. A rejected source cannot replace an
 * authorized frame. Failed scans retain unreadable coverage. */
export function localPerceptionFrame(
  scope: PerceptionScope, host: LocalPerceptionHost, report: LocalPerceptionReport, now: number,
): PerceptionFrame | null {
  const { accountScope, projectKey, authorizationRevision, computerId, engine, engineAccount, connectionEpoch } = host;
  if (!accountScope?.trim() || accountScope !== scope.accountScope || !projectKey?.trim() || projectKey !== scope.projectKey ||
      authorizationRevision !== scope.authorizationRevision || !Number.isSafeInteger(authorizationRevision) || authorizationRevision < 0 ||
      !computerId?.trim() || !engineAccount?.trim() || !isSchedulerEngine(engine) || !connectionEpoch?.trim()) return null;
  const grants = scope.bindings.filter(b => b.computerId === computerId && b.engine === engine);
  if (grants.length !== 1 || grants[0].engineAccount !== engineAccount || grants[0].connectionEpoch !== connectionEpoch) return null;
  if (!Number.isSafeInteger(host.revision) || host.revision < 0 || !host.workspaceDir || !path.isAbsolute(host.workspaceDir) ||
      !positive(host.maxSessionAgeMs) || !positive(now) || !positive(host.observedAt) || !positive(host.expiresAt) ||
      !positive(report.observedAt) || report.observedAt < host.observedAt || report.observedAt > now ||
      now >= host.expiresAt || !positive(report.activeEvidenceMs)) {
    return null;
  }

  const matches = report.engines.filter(row => row.engine === engine);
  if (matches.length !== 1) return null;
  const [row] = matches;
  const quota = host.quota;
  const frame: PerceptionFrame = {
    accountScope, projectKey, authorizationRevision, computerId, engine, engineAccount, connectionEpoch,
    kind: "snapshot", revision: host.revision, observedAt: report.observedAt, expiresAt: host.expiresAt,
    connection: host.connection, channelReady: host.channelReady, supportsReview: host.supportsReview,
    coverage: "unreadable", sessions: [],
    ...(quota?.engineAccount === engineAccount ? { quota: {
      engineAccount, source: quota.source, remainingPercent: quota.remainingPercent, displayOnly: quota.displayOnly,
      observedAt: quota.observedAt, expiresAt: quota.expiresAt,
    } } : {}),
  };
  if (row.issue === "unsupported") return { ...frame, coverage: "unsupported" };
  if ((row.issue && row.issue !== "partial") || row.sessions.length > maxSessions) return frame;

  // A filtered report may show just one of two IDs mapped to the same ref.
  // Check the authorized map itself before exposing any potentially wrong pin.
  const refs = new Set<string>();
  for (const [id, ref] of host.sessionRefs) {
    if (!id.trim() || id === "new" || !/^[\w.:-]{1,200}$/.test(ref) ||
        host.sessionRefs.has(ref) || refs.has(ref)) return frame;
    refs.add(ref);
  }

  // Counts in an active-only report describe the original sample.
  const filtered = row.counts && Object.values(row.counts).reduce((n, count) => n + count, 0) !== row.sessions.length;
  let partial = !!(row.truncated || row.issue || filtered);
  const sessions = new Map<string, SessionObservation>();
  const seen = new Set<string>();
  for (const item of row.sessions) {
    const sessionId = host.sessionRefs.get(item.sessionId);
    if (sessionId) {
      if (seen.has(sessionId)) return frame;
      seen.add(sessionId);
    }
    // Unrelated projects have no bearing on coverage. A missing or
    // conflicting binding inside the requested project does.
    if (!sessionId && item.workspaceDir && item.workspaceDir !== host.workspaceDir) continue;
    if (!sessionId || item.workspaceDir !== host.workspaceDir) {
      partial = true;
      continue;
    }
    const observedAt = item.lastActivityAt;
    if (!positive(observedAt) || observedAt > report.observedAt ||
        !["working", "waiting_user", "idle", "closed", "unknown"].includes(item.state) ||
        !["turn", "runtime", "record"].includes(item.evidence)) {
      partial = true;
      continue;
    }
    const active = item.state === "working" || item.state === "waiting_user";
    const ageLimit = active ? Math.min(maxActiveAgeMs, report.activeEvidenceMs, host.maxSessionAgeMs) : host.maxSessionAgeMs;
    const expiresAt = Math.min(host.expiresAt, observedAt + ageLimit);
    const state = item.stale || item.evidence === "record" || expiresAt <= now ? "unknown" : item.state;
    sessions.set(sessionId, { sessionId, state, evidence: item.evidence, observedAt, expiresAt });
  }
  return { ...frame, coverage: partial ? "partial" : "complete", sessions: [...sessions.values()] };
}
