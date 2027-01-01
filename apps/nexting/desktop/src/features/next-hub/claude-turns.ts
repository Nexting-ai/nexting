import type { ClaudeTurn } from "../../../electron/shared/local-transcript";

export type ClaudeTurns = {
  byId: ReadonlyMap<string, ClaudeTurn>;
  observe: (sessionId: string) => () => void;
};

type Target = { engine?: string | null; sessionId?: string };

// The dispatch feed describes the assignment. Its cached running bit is
// never evidence that the native process is working on this conversation.
export function claudeState(turns: ClaudeTurns | undefined, target: Target) {
  if (!turns || target.engine !== "claude" || !target.sessionId || target.sessionId === "new")
    return;
  return turns.byId.get(target.sessionId)?.state ?? "unknown";
}
