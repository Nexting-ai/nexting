export type AgentDisplayPreferences = {
  order: string[];
  hidden: string[];
  displayMode: "icons" | "labels";
  sortMode: "custom" | "remaining";
  showUsage: boolean;
};
export type AgentDisplaySnapshot = {
  deviceId: string;
  preferences: AgentDisplayPreferences;
  revision: number;
  mutationId: string | null;
  updatedAt: string | null;
};
export type AgentDisplayWrite = { preferences: AgentDisplayPreferences; expectedRevision: number; mutationId: string };

export const defaultAgentDisplay = (): AgentDisplayPreferences => ({
  order: ["claude", "codex", "cursor", "grok"], hidden: [], displayMode: "icons", sortMode: "custom", showUsage: true,
});

export const withoutHiddenAgents = <T extends string>(selected: readonly T[], hidden: readonly string[]): T[] =>
  selected.filter(id => !hidden.includes(id));

export function decodeAgentDisplay(raw: unknown, deviceId: string): AgentDisplaySnapshot {
  const row = raw as Partial<AgentDisplaySnapshot> | null;
  const p = row?.preferences;
  const ids = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 64
    && value.every(id => typeof id === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(id)) && new Set(value).size === value.length;
  if (!row || row.deviceId !== deviceId || !Number.isSafeInteger(row.revision) || row.revision! < 0
    || !p || !ids(p.order) || !ids(p.hidden) || !p.hidden.every(id => p.order.includes(id))
    || !["icons", "labels"].includes(p.displayMode) || !["custom", "remaining"].includes(p.sortMode)
    || typeof p.showUsage !== "boolean") throw new Error("invalid_agent_display");
  return {
    deviceId, preferences: { ...p, order: [...p.order], hidden: [...p.hidden] }, revision: row.revision!,
    mutationId: typeof row.mutationId === "string" ? row.mutationId : null,
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : null,
  };
}

/** Known engines append without discarding future IDs saved by another client. */
export function agentDisplayOrder<T extends string>(preferences: AgentDisplayPreferences, known: readonly T[], remaining: Partial<Record<T, number | null>> = {}): T[] {
  const order = [...preferences.order.filter((id): id is T => known.includes(id as T)), ...known.filter(id => !preferences.order.includes(id))];
  if (preferences.sortMode === "remaining") {
    order.sort((a, b) => (remaining[b] ?? -1) - (remaining[a] ?? -1));
  }
  return order;
}
