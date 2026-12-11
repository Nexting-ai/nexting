export const CRASH_LOOP_THRESHOLD = 5;

/** Shared pure timing policy; no runtime, installation or Cloud dependency. */
export function restartDelayMs(attempt: number): number {
  return attempt < CRASH_LOOP_THRESHOLD
    ? 250 * 2 ** Math.max(0, attempt - 1)
    : Math.min(
        300_000,
        60_000 * 2 ** Math.min(3, attempt - CRASH_LOOP_THRESHOLD),
      );
}
