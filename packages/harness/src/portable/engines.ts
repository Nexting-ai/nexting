// The agents the scheduler knows, and the user's order and switches. No imports: this file loads anywhere.

export const SCHEDULER_ENGINES = [
  "cc", "codex", "cursor", "grok",
  "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity",
] as const;
export type SchedulerEngineId = typeof SCHEDULER_ENGINES[number];
export const ENGINE_NAME: Record<SchedulerEngineId, string> = {
  cc: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode",
  kimi: "Kimi Code", hermes: "Hermes", openclaw: "OpenClaw", dsh: "DeepSeek Harness", pi: "Pi", antigravity: "Antigravity",
};
export const ROSTER = SCHEDULER_ENGINES.map((id) => ({ id, name: ENGINE_NAME[id] }));
export const isSchedulerEngine = (id: string): id is SchedulerEngineId => (SCHEDULER_ENGINES as readonly string[]).includes(id);
export type Prefs = { order: SchedulerEngineId[]; off: SchedulerEngineId[] };
