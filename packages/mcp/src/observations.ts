import { createHash } from "node:crypto";
import type { EngineObservation, observeSessions } from "../../harness/dist/observe/index.js";

type Report = Awaited<ReturnType<typeof observeSessions>>;

export function activity(row: EngineObservation) {
  // A prior session is evidence of the model used there, never authority to
  // choose a credential. Do not substitute an older, better-labelled session.
  const latest = row.engine === "opencode" ? row.sessions[0] : undefined;
  return {
    ...row.counts,
    ...(latest?.model ? { latest_observed_model: latest.model, latest_session_at: latest.lastActivityAt } : {}),
    ...(row.issue ? { issue: row.issue } : {}),
    ...(row.truncated ? { truncated: true } : {}),
  };
}

// References disambiguate local sessions without handing out native resume ids.
// Never spread a native card into an MCP reply: other projects can contain private data.
function reference(engine: string, id: string) {
  return createHash("sha256").update(engine).update("\0").update(id).digest("hex").slice(0, 16);
}

export function sessionView(report: Report, includeWorkspace: boolean) {
  return {
    observed_at: report.observedAt,
    active_evidence_ms: report.activeEvidenceMs,
    engines: report.engines.map(row => ({
      engine: row.engine, activity: activity(row),
      sessions: row.sessions.map(s => ({
        ref: reference(row.engine, s.sessionId),
        parent_ref: s.parentSessionId ? reference(row.engine, s.parentSessionId) : undefined,
        state: s.state, evidence: s.evidence, last_activity_at: s.lastActivityAt,
        stale: s.stale, context_tokens: s.contextTokens, model: s.model,
        ...(includeWorkspace ? { workspace: s.workspaceDir } : {}),
      })),
    })),
  };
}
