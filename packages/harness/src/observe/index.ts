import os from "node:os";
import path from "node:path";
import { isSchedulerEngine, SCHEDULER_ENGINES, type SchedulerEngineId } from "../portable/engines.js";
import { SessionSnapshotStore } from "../snapshot.js";
import { TEST_REGISTRY_ENV } from "../test-registry.js";
import { profileDir } from "./files.js";
import { observeJournals } from "./journals.js";
import { observeNative } from "./native.js";
import { observeStores } from "./stores.js";
import type { EngineObservation, Observation, ObservationSource, ObserveOptions } from "./types.js";

export type { EngineObservation, Observation, ObservationSource, ObserveOptions } from "./types.js";
export const MAX_SESSION_LIMIT = 50;
export const ACTIVE_EVIDENCE_MS = 15 * 60_000;

/** Positive evidence is useful even on a partial scan. Absence is conclusive
 * only for a complete, readable sample with no unknown records. */
export function activeLocalSession(row: EngineObservation | undefined): boolean | undefined {
  if (!row?.counts) return undefined;
  if (row.counts.working || row.counts.waiting_user) return true;
  if (row.issue || row.truncated || row.counts.unknown) return undefined;
  return false;
}

function read(engine: SchedulerEngineId, options: ObserveOptions): Promise<ObservationSource> {
  switch (engine) {
    case "cc": case "codex": return observeNative(engine, options);
    case "cursor": case "grok": case "kimi": case "pi": case "dsh": return observeJournals(engine, options);
    case "hermes": case "openclaw": case "antigravity": case "opencode": return observeStores(engine, options);
  }
}

function normalize(engine: SchedulerEngineId, source: ObservationSource, filter: SessionSnapshotStore, options: ObserveOptions): EngineObservation {
  const byId = new Map<string, Observation>();
  let issue = source.issue;
  for (const item of source.sessions) {
    const { sessionId, lastActivityAt, evidence } = item;
    if (!/^[\w.:-]{1,200}$/.test(sessionId) || !Number.isSafeInteger(lastActivityAt) || lastActivityAt <= 0 ||
        lastActivityAt > options.now + 60_000) { issue = "partial"; continue; }
    if (filter.isTestSession(item)) continue;
    const previous = byId.get(sessionId);
    if (previous && (previous.lastActivityAt > lastActivityAt ||
      (previous.lastActivityAt === lastActivityAt && evidence !== "runtime"))) continue;
    const model = item.model ?? previous?.model;
    const workspaceDir = item.workspaceDir ?? previous?.workspaceDir;
    const contextTokens = item.contextTokens ?? previous?.contextTokens;
    // A missing terminal event is not proof of an indefinitely running turn.
    const stale = (item.state === "working" || item.state === "waiting_user") &&
      options.now - lastActivityAt > ACTIVE_EVIDENCE_MS;
    byId.set(sessionId, {
      sessionId, lastActivityAt, evidence, state: stale || evidence === "record" ? "unknown" : item.state,
      ...(item.parentSessionId && item.parentSessionId !== sessionId && /^[\w.:-]{1,200}$/.test(item.parentSessionId)
        ? { parentSessionId: item.parentSessionId } : {}),
      ...(stale ? { stale: true } : {}),
      ...(workspaceDir && path.isAbsolute(workspaceDir) && !/[\x00-\x1f\x7f]/.test(workspaceDir) && workspaceDir.length <= 1024 ? { workspaceDir } : {}),
      ...(model && /^[\w./:-]{1,150}$/.test(model) ? { model } : {}),
      ...(contextTokens !== undefined && Number.isSafeInteger(contextTokens) && contextTokens >= 0 ? { contextTokens } : {}),
    });
  }
  const sessions = [...byId.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.sessionId.localeCompare(b.sessionId));
  return { engine, sessions: sessions.slice(0, options.limit), ...(issue ? { issue } : {}),
    ...(source.truncated || sessions.length > options.limit ? { truncated: true } : {}) };
}

/** Local read-only observation. Engine stores and scheduler assignments are separate sources of truth. */
export async function observeSessions(input: Partial<Omit<ObserveOptions, "exclude">> & { engine?: SchedulerEngineId; activeOnly?: boolean } = {}) {
  const env = input.env ?? process.env;
  const home = input.home ?? env.HOME ?? os.homedir();
  if (!path.isAbsolute(home)) throw new RangeError("invalid_home");
  const limit = input.limit ?? (input.activeOnly ? MAX_SESSION_LIMIT : 10);
  const options = { home, env, now: input.now ?? Date.now(), limit: input.activeOnly ? MAX_SESSION_LIMIT : limit };
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SESSION_LIMIT) throw new RangeError("invalid_limit");
  if (input.engine !== undefined && !isSchedulerEngine(input.engine)) throw new RangeError("invalid_engine");
  const filter = new SessionSnapshotStore({
    testRegistryPath: profileDir(home, env[TEST_REGISTRY_ENV], path.join(home, ".nexting-harness", "test-sessions.json")),
  });
  const engines = await Promise.all((input.engine ? [input.engine] : SCHEDULER_ENGINES).map(async (engine): Promise<EngineObservation> => {
    try {
      const source = await read(engine, { ...options, exclude: item => filter.isTestSession(item) });
      const report = normalize(engine, source, filter, options);
      if (report.sessions.length || !report.issue) {
        const counts = { working: 0, waiting_user: 0, idle: 0, closed: 0, unknown: 0 };
        for (const session of report.sessions) counts[session.state]++;
        report.counts = counts;
      }
      if (input.activeOnly) {
        const active = report.sessions.filter(s => s.state === "working" || s.state === "waiting_user");
        if (active.length > limit) report.truncated = true;
        report.sessions = active.slice(0, limit);
      }
      return report;
    } catch {
      return { engine, sessions: [], issue: "unreadable" };
    }
  }));
  return { observedAt: options.now, activeEvidenceMs: ACTIVE_EVIDENCE_MS, engines };
}
