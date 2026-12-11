/** Official thread/list can fail (app-server initialize/list timeout). The
 * old fallback walked every jsonl under ~/.codex/sessions to pick 50 rows.
 * That census starved the Cloud heartbeat and hop 2 flapped. The picker is
 * a catalog: last good list, or empty until the official list returns. */

export const CODEX_LIST_RPC_MIN_INTERVAL_MS = 60_000;
export const HEARTBEAT_LIST_GRACE_MS = 60_000;

export function pickCodexSessionList<T>(input: {
  rpc: T[] | null;
  lastGood: T[] | null;
  lastGoodAtMs: number | null;
  nowMs: number;
  requireOfficial?: boolean;
}): { source: "rpc" | "cache" | "empty"; sessions: T[] } {
  if (input.rpc !== null) {
    return { source: "rpc", sessions: input.rpc };
  }
  if (input.requireOfficial) throw new Error("codex_sidebar_refresh_unavailable");
  if (input.lastGood) {
    return { source: "cache", sessions: input.lastGood };
  }
  return { source: "empty", sessions: [] };
}

export function shouldSkipCodexListRpc(input: {
  force: boolean;
  lastGoodAtMs: number | null;
  nowMs: number;
  minIntervalMs?: number;
}): boolean {
  if (input.force) return false;
  if (input.lastGoodAtMs == null) return false;
  // Picker is not a live catalog. Timer/fs jsonl must not re-list thousands of
  // threads. Pull-to-refresh is the only official reorder.
  return true;
}

/** jsonl writes are transcript, not the picker. Pin/archive state files may
 * republish pins onto the last list without a full thread/list walk. */
export function shouldWatchCodexJsonlForPicker(): boolean {
  return false;
}

/** A slow session list is not a dead Cloud socket. Defer the heartbeat kill
 * while listing, but not forever. */
export function shouldDeferHeartbeatKill(input: {
  snapshotInFlight: boolean;
  snapshotStartedAtMs: number | null;
  nowMs: number;
  graceMs?: number;
}): boolean {
  if (!input.snapshotInFlight || input.snapshotStartedAtMs == null) {
    return false;
  }
  const grace = input.graceMs ?? HEARTBEAT_LIST_GRACE_MS;
  return input.nowMs - input.snapshotStartedAtMs < grace;
}
