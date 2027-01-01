export type Observation = "connected" | "reconnecting" | "offline";
/** NextingAgentTurnStatusPolicy.clockAfterMilliseconds. */
export const CLOCK_AFTER_MS = 15_000;

/** NextingAgentTurnStatusPolicy.formatClock. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  return minutes > 0 ? `${minutes}m ${String(total % 60).padStart(2, "0")}s` : `${total}s`;
}
/** NextingAgentTurnStatusPolicy.clockText. */
export function clockText(elapsedMs: number): string | null {
  return elapsedMs >= CLOCK_AFTER_MS ? formatClock(elapsedMs) : null;
}
