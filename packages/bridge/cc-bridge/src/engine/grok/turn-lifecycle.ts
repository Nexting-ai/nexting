import type { GrokEventPhase } from "./event-phase.js";

/** Only an actual session/prompt owns optimistic work. ACP load/replay and
 * bookkeeping notifications are observations, never new turns. A terminal
 * event may belong to an earlier TUI turn, so only this request's finally
 * retires its token. */
export function createGrokPromptTurns() {
  const prompts = new Map<string, symbol>();
  return {
    get size() {
      return prompts.size;
    },
    begin(sessionId: string): symbol {
      const token = Symbol(sessionId);
      prompts.set(sessionId, token);
      return token;
    },
    finish(sessionId: string, token: symbol): boolean {
      if (prompts.get(sessionId) !== token) return false;
      return prompts.delete(sessionId);
    },
    sessionIds(): string[] {
      return [...prompts.keys()];
    },
  };
}

export type GrokPromptTurns = ReturnType<typeof createGrokPromptTurns>;

/** An official terminal is negative evidence, not an absent working ID.
 * Preserve it when reconciling the two ledgers; a new prompt has its own token. */
export function grokWorkingTurnIds(input: {
  promptSessionIds: Iterable<string>;
  updateSessionIds: Iterable<string>;
  eventStates: Record<string, GrokEventPhase>;
}): string[] {
  const working = new Set(input.promptSessionIds);
  for (const id of input.updateSessionIds) {
    if (input.eventStates[id]?.activity !== "idle") working.add(id);
  }
  for (const [id, state] of Object.entries(input.eventStates)) {
    if (state.activity === "working") working.add(id);
  }
  return [...working];
}
