import { isSchedulerEngine, type SchedulerEngineId } from "../portable/engines.js";
import { MAX_SESSION_LIMIT, observeSessions } from "./index.js";

export const OBSERVE_USAGE = "nexting-harness observe [--engine <id>] [--limit <n>] [--active] [--json]";

export async function runObserveCommand(
  args: readonly string[], env: NodeJS.ProcessEnv, out: (line: string) => void, error: (line: string) => void,
): Promise<number> {
  let engine: SchedulerEngineId | undefined, limit: number | undefined, json = false, activeOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i], next = args[i + 1];
    if (arg === "--json") json = true;
    else if (arg === "--active") activeOnly = true;
    else if (arg === "--engine" && next && isSchedulerEngine(next)) { engine = next; i++; }
    else if (arg === "--limit" && /^[1-9]\d*$/.test(next) && Number(next) <= MAX_SESSION_LIMIT) { limit = Number(next); i++; }
    else { error(OBSERVE_USAGE); return 2; }
  }
  const report = await observeSessions({ env, engine, limit, activeOnly });
  if (json) out(JSON.stringify(report, null, 2));
  else for (const row of report.engines) {
    out([row.engine, row.sessions.length, row.issue, row.truncated ? "truncated" : ""].filter(v => v !== undefined && v !== "").join(" "));
    for (const s of row.sessions) {
      out([" ", s.state, s.sessionId, new Date(s.lastActivityAt).toISOString(), s.evidence, s.stale ? "stale" : "", s.workspaceDir].filter(Boolean).join(" "));
    }
  }
  return 0;
}
