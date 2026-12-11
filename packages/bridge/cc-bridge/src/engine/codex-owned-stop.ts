import { randomUUID } from "node:crypto";
import type { AdapterIO } from "./adapter.js";

// A bounded opportunity to catch native command-start notifications that arrive
// after Stop. This is NOT proof that native execution can no longer start work.
export const CODEX_OWNED_STOP_WINDOW_MS = 2_000;
const POLL_MS = 100;
const RPC_TIMEOUT_MS = 500;
const MAX_PAGES = 16;
const PAGE_SIZE = 100;
const MAX_IDENTITIES = 4096;

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue : null;
}
function identity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

export type OwnedStopResult = {
  reason: "window_elapsed" | "rpc_error" | "rpc_timeout" | "invalid_inventory" | "identity_capacity" | "write_failed";
  requested: number;
  acknowledged: number;
  // Neither item/completed, missing inventory nor a terminate ACK proves OS exit.
  processExit: "unknown";
};

type Target = { threadId: string; turnId: string };
type Stop = Target & {
  io: AdapterIO;
  isCurrent: () => boolean;
  requested: Set<string>;
  acknowledged: number;
  pending?: { id: string; method: "list" | "terminate"; timer: ReturnType<typeof setTimeout> };
  poll?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  cursors: Set<string>;
  pages: number;
  inventory: Map<string, string>;
  candidates: Array<[string, string]>;
};

/** Managed Stop's command cleanup, independent from the turn/interrupt primitive.
 * Only live item/started + a matching native inventory row grants authority.
 * No PID signalling, transcript inference, thread-wide clean, or exit claim.
 */
export function createCodexOwnedStop(onSettled: (result: OwnedStopResult) => void) {
  const prefix = `nexting-owned-stop:${randomUUID()}:`;
  let nextId = 0;
  let current: Target | null = null;
  let stop: Stop | null = null;
  const commands = new Map<string, string>(); // processId -> itemId for current turn
  const seen = new Map<string, Target & { itemId: string }>();
  const ambiguous = new Set<string>();
  let capacityExceeded = false;

  function clear(s: Stop) {
    clearTimeout(s.poll);
    clearTimeout(s.deadline);
    clearTimeout(s.pending?.timer);
  }
  function invalidate() {
    if (stop) clear(stop);
    stop = null;
  }
  function valid(s: Stop): boolean {
    if (stop !== s) return false;
    try { if (s.isCurrent()) return true; } catch { /* Lost ownership is unknown. */ }
    invalidate();
    return false;
  }
  function finish(s: Stop, reason: OwnedStopResult["reason"]) {
    if (!valid(s)) return;
    clear(s);
    stop = null;
    onSettled({ reason, requested: s.requested.size, acknowledged: s.acknowledged, processExit: "unknown" });
  }
  function request(s: Stop, method: "list" | "terminate", params: RecordValue) {
    if (!valid(s)) return;
    const id = `${prefix}${++nextId}`;
    const timer = setTimeout(() => finish(s, "rpc_timeout"), RPC_TIMEOUT_MS);
    timer.unref?.();
    s.pending = { id, method, timer };
    try {
      s.io.write(JSON.stringify({ id, method: `thread/backgroundTerminals/${method}`, params: { threadId: s.threadId, ...params } }) + "\n");
    } catch {
      finish(s, "write_failed");
    }
  }
  function poll(s: Stop) {
    if (!valid(s)) return;
    s.cursors.clear();
    s.pages = 0;
    s.inventory.clear();
    request(s, "list", { limit: PAGE_SIZE });
  }
  function terminateNext(s: Stop) {
    if (!valid(s)) return;
    while (s.candidates.length) {
      const [processId, itemId] = s.candidates.shift()!;
      if (commands.get(processId) !== itemId || ambiguous.has(processId) || s.requested.has(processId)) continue;
      // Request at most once per Stop, including lost/negative ACKs. Do not
      // automatically retry a native processId after it may have been reused.
      s.requested.add(processId);
      request(s, "terminate", { processId });
      return;
    }
    s.poll = setTimeout(() => poll(s), POLL_MS);
    s.poll.unref?.();
  }

  return {
    get isStopping() { return stop !== null; },
    reset() {
      invalidate();
      current = null;
      commands.clear();
      seen.clear();
      ambiguous.clear();
      capacityExceeded = false;
    },
    turnStarted(threadId: string, turnId: string) {
      if (current?.threadId === threadId && current.turnId === turnId) return;
      invalidate();
      commands.clear();
      current = { threadId, turnId };
    },
    turnEnded(threadId: string, turnId: string, interrupted: boolean) {
      if (current?.threadId !== threadId || current.turnId !== turnId) return;
      // Preserve the captured turn after interruption to catch delayed starts.
      if (interrupted && stop) return;
      invalidate();
      commands.clear();
      current = null;
    },
    itemStarted(params: RecordValue) {
      if (!current || params.threadId !== current.threadId || params.turnId !== current.turnId) return;
      const item = record(params.item);
      if (item?.type !== "commandExecution" || !identity(item.id) || !identity(item.processId)) return;
      const processId = item.processId;
      const previous = seen.get(processId);
      if (previous && (previous.threadId !== current.threadId || previous.turnId !== current.turnId || previous.itemId !== item.id)) {
        ambiguous.add(processId);
        commands.delete(processId);
        return;
      }
      if (!previous && seen.size >= MAX_IDENTITIES) {
        capacityExceeded = true;
        if (stop) finish(stop, "identity_capacity");
        return;
      }
      seen.set(processId, { ...current, itemId: item.id });
      // An item changing process identity is also ambiguous; do not choose one.
      for (const [otherId, itemId] of commands) {
        if (itemId === item.id && otherId !== processId) {
          ambiguous.add(otherId);
          ambiguous.add(processId);
        }
      }
      if (!ambiguous.has(processId)) commands.set(processId, item.id);
    },
    begin(threadId: string, turnId: string, io: AdapterIO, isCurrent: () => boolean) {
      if (stop) return; // Same-turn repeat cannot extend the deadline.
      if (current?.threadId !== threadId || current.turnId !== turnId) return;
      const s: Stop = { threadId, turnId, io, isCurrent, requested: new Set(), acknowledged: 0, cursors: new Set(), pages: 0, inventory: new Map(), candidates: [] };
      stop = s;
      s.deadline = setTimeout(() => finish(s, "window_elapsed"), CODEX_OWNED_STOP_WINDOW_MS);
      s.deadline.unref?.();
      // Let the existing synchronous interrupt dispatch happen first.
      s.poll = setTimeout(() => capacityExceeded ? finish(s, "identity_capacity") : poll(s), 0);
      s.poll.unref?.();
    },
    response(value: RecordValue): boolean {
      if (typeof value.id !== "string" || !value.id.startsWith(prefix)) return false;
      // Consume even expired replies/errors: they must not reach the adapter's
      // generic turn-error path or mutate a replacement turn.
      const s = stop;
      if (!s || s.pending?.id !== value.id || !valid(s)) return true;
      const method = s.pending.method;
      clearTimeout(s.pending.timer);
      s.pending = undefined;
      const result = record(value.result);
      if (value.error || !result) { finish(s, "rpc_error"); return true; }
      if (method === "terminate") {
        if (result.terminated === true) s.acknowledged++;
        terminateNext(s);
        return true;
      }
      if (!Array.isArray(result.data) || result.data.length > PAGE_SIZE || ++s.pages > MAX_PAGES) {
        finish(s, "invalid_inventory"); return true;
      }
      for (const entry of result.data) {
        const row = record(entry);
        if (!row || !identity(row.processId) || !identity(row.itemId) ||
            (s.inventory.has(row.processId) && s.inventory.get(row.processId) !== row.itemId)) {
          finish(s, "invalid_inventory"); return true;
        }
        s.inventory.set(row.processId, row.itemId);
      }
      const cursor = result.nextCursor;
      if (cursor != null) {
        if (!identity(cursor) || s.cursors.has(cursor) || s.pages >= MAX_PAGES) {
          finish(s, "invalid_inventory"); return true;
        }
        s.cursors.add(cursor);
        request(s, "list", { limit: PAGE_SIZE, cursor });
      } else {
        s.candidates = [...s.inventory].filter(([processId, itemId]) => commands.get(processId) === itemId);
        terminateNext(s);
      }
      return true;
    },
  };
}
