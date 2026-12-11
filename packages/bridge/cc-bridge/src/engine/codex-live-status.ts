import type { TranslatedFrame } from "../stream-translate.js";

/** Last official live-status frames for one managed Codex thread. */
export type CodexLiveStatusLatch = {
  observation?: TranslatedFrame;
  reasoning?: TranslatedFrame;
  activity?: TranslatedFrame;
  status?: TranslatedFrame;
  termTurn?: TranslatedFrame;
};

function eventKind(frame: {
  type?: unknown;
  kind?: unknown;
}): string | undefined {
  if (frame.type !== "event") return undefined;
  return typeof frame.kind === "string" ? frame.kind : undefined;
}

function payloadRecord(
  frame: { payload?: unknown } | undefined,
): Record<string, unknown> | undefined {
  return frame?.payload && typeof frame.payload === "object"
    ? (frame.payload as Record<string, unknown>)
    : undefined;
}

/** Fold one adapter frame into the latch. Idle/end-of-turn clears it. */
export function applyCodexLiveStatusFrame(
  prev: CodexLiveStatusLatch | undefined,
  frame: { type?: unknown; kind?: unknown; payload?: unknown },
): CodexLiveStatusLatch | undefined {
  const kind = eventKind(frame);
  if (!kind) return prev;
  const next: CodexLiveStatusLatch = { ...(prev ?? {}) };
  const inactive = () => next.observation ? { observation: next.observation } : undefined;
  if (kind === "codex_observation") {
    next.observation = frame as TranslatedFrame;
    if (payloadRecord(frame)?.status !== "running") return inactive();
  } else if (kind === "reasoning_summary") {
    next.reasoning = frame as TranslatedFrame;
  } else if (kind === "activity_status") {
    next.activity = frame as TranslatedFrame;
    if (payloadRecord(frame)?.active === false) return inactive();
  } else if (kind === "status") {
    next.status = frame as TranslatedFrame;
    if (payloadRecord(frame)?.state === "idle") {
      if (!next.activity && !next.termTurn) return inactive();
    }
  } else if (kind === "term_turn") {
    next.termTurn = frame as TranslatedFrame;
    const payload = payloadRecord(frame);
    if (payload?.running === false && payload.continued !== true) {
      return inactive();
    }
  } else {
    return prev;
  }
  return next;
}

/** Frames to re-send when the phone (re)watches this thread. */
export function replayCodexLiveStatus(
  latch: CodexLiveStatusLatch | undefined,
): TranslatedFrame[] {
  if (!latch) return [];
  return [latch.observation, latch.activity, latch.status, latch.termTurn, latch.reasoning].filter(
    (frame): frame is TranslatedFrame => frame != null,
  );
}

export function moveCodexLiveStatusLatch<V>(
  map: Map<string, V>,
  oldId: string,
  newId: string,
): void {
  if (oldId === newId) return;
  const value = map.get(oldId) ?? map.get(oldId.toLowerCase());
  map.delete(oldId);
  map.delete(oldId.toLowerCase());
  if (value === undefined) return;
  map.set(newId, value);
}
