/** Silence expires evidence, not an established connection. Only initial
 * registration has a reconnect deadline; actual close/error owns later recovery.
 * Outbound writes and OS network notifications never renew receive evidence. */
export const BRIDGE_RECEIVE_WAIT_MS = 180_000;

/** Sustained receive silence on an acknowledged connection after which the
 * bridge dials a replacement while keeping the original open. Longer than the
 * Cloud 35s admission freshness gate, so Cloud already refuses work on the
 * silent connection; far shorter than kernel TCP failure detection, which was
 * the only recovery for a black-holed connection (the service answered
 * bridge_offline for minutes while the bridge kept a silent socket). */
export const BRIDGE_REPLACEMENT_PROBE_MS = 45_000;

export function createBridgeReceiveLiveness(options: {
  now?: () => number;
  intervalMs?: number;
  silenceMs?: number;
  firstAckMs?: number;
  replacementProbeMs?: number;
  /** Retained for callers with injected legacy timings; never shortens wait. */
  networkChangeMs?: number;
} = {}) {
  const now = options.now ?? (() => performance.now());
  const intervalMs = options.intervalMs ?? 5_000;
  const silenceMs = options.silenceMs ?? BRIDGE_RECEIVE_WAIT_MS;
  const firstAckMs = options.firstAckMs ?? 30_000;
  const replacementProbeMs = options.replacementProbeMs ?? BRIDGE_REPLACEMENT_PROBE_MS;
  let lastReceived = now();
  let lastTick = lastReceived;
  let resumedAt = lastReceived;
  let acknowledged = false;
  function silentForMs(): number {
    const at = now();
    if (at - lastTick > Math.max(1_000, intervalMs * 3)) resumedAt = at;
    lastTick = at;
    return at - Math.max(lastReceived, resumedAt);
  }
  function expired(): boolean {
    return silentForMs() >= (acknowledged ? silenceMs : firstAckMs);
  }
  return {
    // Callers still send an immediate probe; a network change is not a close.
    networkChanged() {},
    received(ack = false) {
      lastReceived = now();
      acknowledged ||= ack;
    },
    expired,
    shouldReconnect() {
      const silent = expired();
      return !acknowledged && silent;
    },
    /** An acknowledged connection has heard nothing for the replacement
     * window. This never authorizes closing it; the caller may only dial a
     * replacement and retire the original once that replacement opens. */
    shouldProbeReplacement() {
      // Always observe the tick so a pre-ACK period is not mistaken for sleep.
      const silent = silentForMs();
      return acknowledged && silent >= replacementProbeMs;
    },
  };
}
