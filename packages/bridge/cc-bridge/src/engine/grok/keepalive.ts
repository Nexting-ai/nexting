/** Idle WSS through Cloudflare/Caddy is dropped without a close event.
 *  Application data must keep the path warm. A 20s beat lost this Mac at ~18s
 *  (Cloud saw 1006, client stayed half-open). Beat immediately on open, then
 *  every 10s. Two missed beats with no inbound = half-open — force close. */
export const GROK_HEARTBEAT_MS = 10_000;
export const GROK_STALE_MS = 20_000;
export const GROK_FIRST_ACK_MS = 15_000;
/** Cloud attaches `message` only after async token authorize. A fat
 *  `gb_snapshot` in the open burst (plus the 4s interval) reset this Mac
 *  at ~4.4s — Cloud 1006, client half-open. Heartbeat + hello first;
 *  snapshot on first Cloud frame, or this fallback if Cloud is quiet. */
export const GROK_SNAPSHOT_ARM_MS = 1_500; // delay after first Cloud frame, not after open
/** Occupancy changes already push. A 4s full dump 1006d hop-2 on this Mac
 *  at ~12s (third tick). Phone list is cache + a recency page. */
export const GROK_SNAPSHOT_MS = 60_000;

export function grokHeartbeatFrame(): { type: "gb_heartbeat" } {
  return { type: "gb_heartbeat" };
}

export function grokPlanOpenSends(): {
  heartbeat: true;
  hello: true;
  snapshot: false;
} {
  return { heartbeat: true, hello: true, snapshot: false };
}

export function grokSocketIsStale(
  lastRxMs: number,
  nowMs: number,
  staleMs: number = GROK_STALE_MS,
): boolean {
  return nowMs - lastRxMs >= staleMs;
}

/** First Cloud frame uses a shorter deadline. After ack, CF-silent drops
 *  still need a redial — receiveLiveness.shouldReconnect() does not. */
export function grokHeartbeatShouldRedial(input: {
  firstAck: boolean;
  lastRxMs: number;
  nowMs: number;
}): boolean {
  if (!input.firstAck) return input.nowMs - input.lastRxMs >= GROK_FIRST_ACK_MS;
  return grokSocketIsStale(input.lastRxMs, input.nowMs);
}

/** `ws.close()` on a CF-silent half-open never emits `close`, so the
 *  redial in the close handler never runs. Terminate and redial here. */
export function grokPlanStaleRecovery(): {
  terminate: true;
  redial: true;
} {
  return { terminate: true, redial: true };
}

/** Open is heartbeat + hello only. Cloud has not attached `message` yet
 *  (authorize is async). A 1.5s open timer still 1006s this Mac. */
export function grokPlanSnapshotArmOnOpen(): boolean {
  return false;
}

/** Heartbeat / gb_ready are keepalive, not a dump. Arming snapshot on the
 *  first ack piles the dump onto the open burst and 1006s hop-2. */
export function grokCloudFrameArmsSnapshot(type: string): boolean {
  return (
    type !== "gb_heartbeat" &&
    type !== "gb_heartbeat_ack" &&
    type !== "gb_ready"
  );
}

/** First Cloud frame (including heartbeat_ack / gb_ready) proves authorize
 *  finished. Schedule the delayed snapshot from that, never from open. */
export function grokCloudFrameSchedulesSnapshot(type: string): boolean {
  return (
    type === "gb_heartbeat" ||
    type === "gb_heartbeat_ack" ||
    type === "gb_ready" ||
    grokCloudFrameArmsSnapshot(type)
  );
}
