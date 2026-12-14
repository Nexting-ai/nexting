import { MAX_SESSION_LIMIT, observeSessions } from "../../harness/dist/observe/index.js";
import { setupRequired } from "../../harness/dist/scheduler/evidence.js";
import type { SchedulerEngineId } from "../../harness/dist/scheduler/types.js";
import type { SchedulerConnection } from "./connection.js";
import { boardView } from "./views.js";

type Row = Record<string, unknown>;
type BoardOptions = {
  engine?: SchedulerEngineId;
  refresh?: boolean;
  observe?: typeof observeSessions;
  self?: string;
  timeoutMs?: number;
};

/** CLI and MCP both use this path. The scheduler owns backoff and account selection. */
export async function teamBoard(connection: SchedulerConnection, options: BoardOptions = {}) {
  const delegated = connection.insideDispatchedStep();
  if (delegated && options.refresh) throw new Error("Only the lead can request a direct usage check.");
  if (options.engine && !options.refresh) throw new Error("Choose an engine only with refresh enabled.");
  async function ask(op: string, fields: Row = {}): Promise<Row> {
    const reply = await connection.request(op, fields);
    if (!reply.ok) throw new Error(String(reply.error ?? "scheduler_refused"));
    return reply;
  }
  // Match the active-only scan depth, retaining the latest model even after
  // a session goes idle. The board projects counts and metadata in memory.
  const activity = delegated ? undefined : (options.observe ?? observeSessions)({ limit: MAX_SESSION_LIMIT }).catch(() => undefined);
  const [{ agents }, board] = await Promise.all([
    ask("agents", { readiness: true, followUsage: !delegated && !options.refresh }),
    ask("snapshot", { verifyAccounts: !delegated }),
  ]);
  let snapshot = board.snapshot as Row;
  let refresh: string | undefined;
  const members = agents as Row[];
  if (!delegated) {
    const disabled = (snapshot.prefs as { off?: string[] })?.off ?? [];
    const rows = new Map((snapshot.tide as Row[]).map(row => [row.engine, row]));
    const engines = members.filter(agent => {
      if (!agent.installed || disabled.includes(String(agent.id))) return false;
      if (options.refresh) return !options.engine || agent.id === options.engine;
      const row = rows.get(agent.id);
      return row?.freshness !== "fresh" && !setupRequired(row?.error as string) &&
        !(typeof row?.retryAt === "number" && row.retryAt > Number(snapshot.now));
    }).map(agent => agent.id);
    if (options.engine && !engines.length) refresh = "not_enabled_or_installed";
    if (engines.length) {
      let timer: NodeJS.Timeout | undefined;
      const check = options.refresh
        ? ask("command", { command: { type: "scheduler_tide_refresh", engines } })
        : ask("refresh_due", { engines });
      try {
        refresh = await Promise.race([
          check.then(() => undefined, () => "unavailable"),
          new Promise<string>(resolve => {
            timer = setTimeout(() => resolve("pending"), options.timeoutMs ?? (options.refresh ? 40_000 : 8_000));
          }),
        ]);
      } finally { clearTimeout(timer); }
      snapshot = (await ask("snapshot", { verifyAccounts: true })).snapshot as Row;
    }
  }
  const report = await activity;
  const view = boardView(snapshot, members, options.self, connection.owner, report);
  return {
    ...view,
    ...(refresh ? { quota_refresh: refresh } : {}),
    ...(!delegated && !report ? { observation_unavailable: true } : {}),
  };
}
