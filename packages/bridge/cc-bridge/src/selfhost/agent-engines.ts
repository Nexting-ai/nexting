// These desktop programs expose the ACP protocol over their own standard I/O.
export const ACP_ENGINES = ["opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
export type AcpEngine = typeof ACP_ENGINES[number];
export const SCHEDULER_CHANNEL = "scheduler" as const;
export type SchedulerChannel = typeof SCHEDULER_CHANNEL;
export function isAcpEngine(value: unknown): value is AcpEngine {
  return typeof value === "string" && ACP_ENGINES.some(engine => engine === value);
}
export function isSchedulerChannel(value: unknown): value is SchedulerChannel {
  return value === SCHEDULER_CHANNEL;
}
export function usesAgentChannel(value: unknown): boolean {
  return value === "grok" || isSchedulerChannel(value) || isAcpEngine(value);
}
