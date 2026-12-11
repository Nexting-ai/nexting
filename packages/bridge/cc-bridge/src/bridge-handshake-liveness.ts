/** Budget for "WS is OPEN but cc_hello never went out". Policy retries stay
 * on this socket; past this with no policy work the OPEN socket is a
 * Cloudflare corpse, not a live handshake. */
export const BRIDGE_CLIENT_HANDSHAKE_BUDGET_MS = 20_000;

export type ClientSocketState =
  | "none"
  | "connecting"
  | "open"
  | "closing"
  | "closed";

export type ClientLivenessAction = "ok" | "force-connect" | "kill-open-handshake";

/** Decide whether the client watchdog must redial. OPEN without hello past
 * the budget is not "live" — treating it as live leaves a dead hop: the Mac
 * holds TCP to the edge, the service never gets hello, the phone stays offline. */
export function decideClientLiveness(input: {
  stopped: boolean;
  helloSent: boolean;
  socketState: ClientSocketState;
  dialInFlight: boolean;
  retryPending: boolean;
  adoptedAtMs: number | null;
  nowMs: number;
  handshakeBudgetMs?: number;
  policySyncActive?: boolean;
}): ClientLivenessAction {
  if (input.stopped) return "ok";
  const budget = input.handshakeBudgetMs ?? BRIDGE_CLIENT_HANDSHAKE_BUDGET_MS;
  if (
    input.socketState === "open" &&
    !input.helloSent &&
    input.adoptedAtMs != null &&
    input.nowMs - input.adoptedAtMs >= budget &&
    input.policySyncActive !== true
  ) {
    return "kill-open-handshake";
  }
  if (input.socketState === "open" || input.socketState === "connecting") {
    return "ok";
  }
  if (input.dialInFlight || input.retryPending) return "ok";
  return "force-connect";
}
