/** Find the Desktop owner for a resumed Codex thread.
 *
 * First success wins. Missing owner / not-ready is retried; a later
 * `turn/start` that is already unconfirmed must not use this loop.
 *
 * Attempt 1 is immediate. After a miss: wait 1s, try again, and reopen
 * the thread if still empty. After a second miss: wait 2.5s, try once
 * more. Three misses fail. A ready owner during a wait aborts the wait.
 */
export const CODEX_OWNER_RESOLVE_ATTEMPTS = 3;
export const CODEX_OWNER_RESOLVE_GAPS_MS = [1_000, 2_500] as const;

export type OwnerResolveWaitResult = "timeout" | "ready";

export type DesktopOwnerResolveInput = {
  peek: () => string | undefined;
  discover: () => Promise<string | undefined>;
  reopen: () => Promise<void>;
  wait: (ms: number) => Promise<OwnerResolveWaitResult>;
  attempts?: number;
  gapsMs?: readonly number[];
};

export async function resolveDesktopOwner(
  input: DesktopOwnerResolveInput,
): Promise<string | undefined> {
  const attempts = Math.max(1, input.attempts ?? CODEX_OWNER_RESOLVE_ATTEMPTS);
  const gaps = input.gapsMs ?? CODEX_OWNER_RESOLVE_GAPS_MS;

  for (let i = 0; i < attempts; i += 1) {
    const found = input.peek() ?? (await input.discover());
    if (found) return found;

    const isLast = i === attempts - 1;
    if (i === 1) await input.reopen();
    if (isLast) return undefined;

    const gap = gaps[i] ?? gaps[gaps.length - 1] ?? 1_000;
    const waited = await input.wait(gap);
    if (waited === "ready") {
      const ready = input.peek() ?? (await input.discover());
      if (ready) return ready;
    }
  }
  return undefined;
}
