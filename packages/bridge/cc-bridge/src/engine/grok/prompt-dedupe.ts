/**
 * Phone sends that could not reach Cloud wait on the phone and are resent with
 * the same requestId when the network returns. A resend
 * inside this window must not run the prompt twice: phones stop auto-resending
 * well before it (5 min), so a lost response is replayed instead of re-executed.
 */
export const GROK_PROMPT_DEDUPE_WINDOW_MS = 10 * 60_000;

type Entry = { at: number; outcome: Promise<boolean> };

export type GrokPromptClaim =
  | { kind: "run"; settle: (ok: boolean) => void }
  | { kind: "replay"; outcome: Promise<boolean> };

/**
 * Per-requestId claim for `gb_prompt`. The first claim runs; a later claim of
 * the same session+requestId while it runs or after it was accepted replays
 * that outcome. A failed attempt never handed the prompt to Grok, so the same
 * requestId may run again (phone 重试 reuses it).
 */
export function createGrokPromptDedupe(
  windowMs = GROK_PROMPT_DEDUPE_WINDOW_MS,
  now: () => number = Date.now,
) {
  const entries = new Map<string, Entry>();
  const prune = () => {
    const cutoff = now() - windowMs;
    for (const [key, entry] of entries) {
      if (entry.at < cutoff) entries.delete(key);
    }
  };
  return {
    async claim(
      sessionId: string,
      requestId: string,
    ): Promise<GrokPromptClaim> {
      prune();
      const key = `${sessionId}\0${requestId}`;
      while (requestId) {
        const existing = entries.get(key);
        if (!existing) break;
        if (await existing.outcome)
          return { kind: "replay", outcome: existing.outcome };
        // Failed before handoff: a retry with this id runs for real.
        if (entries.get(key) === existing) entries.delete(key);
      }
      let settle!: (ok: boolean) => void;
      const outcome = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      if (requestId) entries.set(key, { at: now(), outcome });
      return { kind: "run", settle };
    },
    size: () => entries.size,
  };
}
