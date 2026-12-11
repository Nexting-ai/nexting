/**
 * Project Codex Desktop's drift-prone conversation state onto ordered turns.
 *
 * Codex <= 0.148 exposed `conversationState.turns`. Codex 0.149 keeps that
 * array empty and stores the live entities in `turnHistory.history`, ordered
 * by island entries. Keeping this compatibility shim shared prevents activity,
 * transcript, user-message, and reasoning projections from drifting apart.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function records(values: unknown[]): Record<string, unknown>[] {
  return values
    .map(asRecord)
    .filter((value): value is Record<string, unknown> => value !== null);
}

export function codexConversationTurns(
  state: Record<string, unknown> | null,
): Record<string, unknown>[] {
  if (!state) return [];

  const legacy = Array.isArray(state.turns) ? records(state.turns) : [];
  if (legacy.length > 0) return legacy;

  const turnHistory = asRecord(state.turnHistory);
  const history = asRecord(turnHistory?.history);
  const entities = asRecord(history?.entitiesByKey);
  if (!history || !entities) return legacy;

  const ordered: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const islands = Array.isArray(history.islands) ? history.islands : [];
  for (const islandValue of islands) {
    const island = asRecord(islandValue);
    const entries = Array.isArray(island?.entries) ? island.entries : [];
    for (const entryValue of entries) {
      const entry = asRecord(entryValue);
      if (!entry) continue;
      const entityKey =
        typeof entry.value === "string"
          ? entry.value
          : typeof entry.key === "string"
            ? entry.key
            : null;
      if (!entityKey || seen.has(entityKey)) continue;
      const entity = asRecord(entities[entityKey]);
      if (!entity) continue;
      seen.add(entityKey);
      ordered.push(entity);
    }
  }

  // A snapshot can briefly contain entities before its island ordering arrives.
  // Preserve live visibility during that window using object insertion order.
  return ordered.length > 0 ? ordered : records(Object.values(entities));
}

// Observer transport budget only; never a phone history or cache limit.
export const CODEX_OBSERVER_CONTENT_ITEMS = 40;

/** Bounded observation content; source coordinates never change when the tail moves.
 * History readers and parent/child authorization continue to use the full state. */
export function codexWindowTurns(state: Record<string, unknown> | null, maxItems = Infinity) {
  const turns = codexConversationTurns(state);
  let remaining = Math.max(0, maxItems);
  const selected: { turn: Record<string, unknown>; turnIndex: number; startIndex: number }[] = [];
  for (let turnIndex = turns.length - 1; turnIndex >= 0 && remaining > 0; turnIndex--) {
    const turn = turns[turnIndex];
    const count = Array.isArray(turn.items) ? turn.items.length : 0;
    const startIndex = Math.max(0, count - remaining);
    selected.push({turn, turnIndex, startIndex});
    remaining -= count - startIndex;
  }
  return selected.reverse();
}
