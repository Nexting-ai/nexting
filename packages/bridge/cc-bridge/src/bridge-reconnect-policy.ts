/** When both ends are on the network, the bridge must stay up. A dropped
 * socket of the same computer identity redials immediately. A 4014 loser
 * does not knock again — the winner is already on duty. A 4012 revoke is
 * terminal. */

export type ReconnectPlan =
  | { action: "redial"; delayMs: 0 }
  | { action: "stand-down" }
  | { action: "identity-hold"; delayMs: number }
  | { action: "stop" };

/** Cloud refused this connection because ANOTHER physical machine is live on
 * the same computer identity (machine fingerprint differs). */
export const DEVICE_IN_USE_CLOSE_CODE = 4409;
export const DEVICE_IN_USE_REASON = "device_in_use_elsewhere";
/** Never fight the live machine: retry slowly so this one recovers once the
 * other machine leaves (5 min + up to 1 min jitter). */
export const IDENTITY_CONFLICT_RETRY_MS = 5 * 60_000;
export const IDENTITY_CONFLICT_JITTER_MS = 60_000;

/** True for the identity-conflict close. 4409 with another reason (e.g. a
 * same-machine "replaced") is not an identity conflict. */
export function isDeviceInUseElsewhere(
  closeCode: number,
  reason?: string | Buffer,
  rejectedFrameSeen = false,
): boolean {
  if (rejectedFrameSeen) return true;
  const text = typeof reason === "string" ? reason : reason?.toString("utf8") ?? "";
  return closeCode === DEVICE_IN_USE_CLOSE_CODE && text === DEVICE_IN_USE_REASON;
}

/** Inbound pre-close frame {"type":"bridge_rejected","reason":"device_in_use_elsewhere"}. */
export function isDeviceInUseRejectionFrame(msg: unknown): boolean {
  return Boolean(
    msg && typeof msg === "object" &&
    (msg as { type?: unknown }).type === "bridge_rejected" &&
    (msg as { reason?: unknown }).reason === DEVICE_IN_USE_REASON,
  );
}

export function identityConflictRetryDelayMs(random: () => number = Math.random): number {
  return IDENTITY_CONFLICT_RETRY_MS + Math.floor(Math.max(0, Math.min(1, random())) * IDENTITY_CONFLICT_JITTER_MS);
}

export function planBridgeReconnect(
  closeCode: number,
  options: { reason?: string | Buffer; rejectedFrameSeen?: boolean; random?: () => number } = {},
): ReconnectPlan {
  if (closeCode === 4012) return { action: "stop" };
  if (closeCode === 4014) return { action: "stand-down" };
  if (isDeviceInUseElsewhere(closeCode, options.reason, options.rejectedFrameSeen)) {
    return { action: "identity-hold", delayMs: identityConflictRetryDelayMs(options.random) };
  }
  return { action: "redial", delayMs: 0 };
}

/** HTTP E2E policy failed. The WS is already open — retry on this socket.
 * Closing 1013 just queues another dial and starves the new line. */
export type PolicySyncPlan =
  | { action: "retry-same-socket"; delayMs: 250 }
  | { action: "give-up" };

export function planPolicySyncFailure(input: {
  socketOpen: boolean;
  stopped: boolean;
}): PolicySyncPlan {
  if (input.stopped || !input.socketOpen) return { action: "give-up" };
  return { action: "retry-same-socket", delayMs: 250 };
}
