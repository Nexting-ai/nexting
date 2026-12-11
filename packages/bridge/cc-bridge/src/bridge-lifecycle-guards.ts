/** A brief ACK followed by close is still a failed connection. Only an ACKed
 * socket that stays up for a full stable interval forgives previous failures. */
export function createReconnectBackoff(options: {
  now?: () => number;
  random?: () => number;
  stableMs?: number;
} = {}) {
  const now = options.now ?? (() => performance.now());
  const random = options.random ?? Math.random;
  let base = 1000;
  let outageSince: number | undefined;
  let openedAt: number | undefined;
  let acknowledged = false;
  const stable = () => openedAt !== undefined && acknowledged && now() - openedAt >= (options.stableMs ?? 60_000);
  return {
    opened: () => { openedAt = now(); acknowledged = false; },
    acked: () => { acknowledged = true; },
    stable,
    nextDelay: () => {
      if (stable()) { base = 1000; outageSince = undefined; }
      outageSince ??= now();
      const cap = now() - outageSince >= 5 * 60_000 ? 120_000 : 30_000;
      openedAt = undefined;
      acknowledged = false;
      const delay = Math.min(cap, Math.max(800, Math.round(base * (0.8 + random() * 0.4))));
      base = Math.min(cap, base * 2);
      return delay;
    },
  };
}
