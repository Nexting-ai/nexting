import { randomUUID } from "node:crypto";

// Only reconstructible observation data uses this lane. Commands, control
// requests, receipts, heartbeats and history RPCs retain their existing routes.
const KINDS = new Set(["codex_observation_opened", "codex_observation_reset", "codex_snapshot", "codex_delta",
  "codex_observation", "codex_subagent_activity", "codex_settings", "activity_status", "reasoning_summary", "stream_text_delta", "tool_use", "tool_result"]);
export function isCodexObserverFrame(frame: Record<string, unknown>): boolean {
  return frame.type === "cc_event" && typeof frame.sessionId === "string" && typeof frame.kind === "string" && KINDS.has(frame.kind);
}

type Options = { send: (wire: string) => void; resync: (session: string) => void; canSend?: () => boolean; maxQueuedBytes?: number };
type Item = { wire: string; bytes: number };

/** One acknowledged batch per physical connection, fair across watched threads.
 * Retried batches carry an unchanged ID and contain already-protected frames.
 * No encryption/key lookup or command replay occurs in this transport. */
export function createCodexObserverDelivery(options: Options) {
  const queues = new Map<string, Item[]>();
  const resync = new Set<string>();
  const epoch = randomUUID();
  let serial = 0, queuedBytes = 0, queuedFrames = 0;
  let disposed = false, scheduled = false;
  let inFlight: {id: string; wire: string} | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const maxQueuedBytes = options.maxQueuedBytes ?? 8 * 1024 * 1024;

  function transmit() {
    if (disposed || !inFlight) return;
    clearTimeout(retry);
    if (options.canSend?.() !== false) options.send(inFlight.wire);
    retry = setTimeout(transmit, 15_000);
    retry.unref?.();
  }
  function schedule() {
    if (disposed || scheduled || inFlight) return;
    scheduled = true;
    void Promise.resolve().then(() => { scheduled = false; flush(); });
  }
  function flush() {
    if (disposed || inFlight) return;
    // Restore dropped sessions once there is headroom, even if another watched
    // thread continues streaming. A fresh opening precedes its snapshot.
    if (queuedBytes < maxQueuedBytes / 2 && queuedFrames < 2048) {
      for (const session of [...resync]) {
        resync.delete(session);
        options.resync(session);
        if (queuedBytes >= maxQueuedBytes / 2 || queuedFrames >= 2048) break;
      }
    }
    const frames: string[] = [];
    let bytes = 128;
    while (queues.size && frames.length < 16) {
      const session = queues.keys().next().value!;
      const queue = queues.get(session)!;
      const next = queue[0];
      if (frames.length && bytes + next.bytes > 192 * 1024) break;
      queue.shift(); queues.delete(session);
      if (queue.length) queues.set(session, queue);
      queuedBytes -= next.bytes; queuedFrames--;
      frames.push(next.wire); bytes += next.bytes;
    }
    if (frames.length) {
      const id = `${epoch}:${++serial}`;
      inFlight = { id, wire: JSON.stringify({type: "codex_observer_batch", id, frames}) };
      transmit();
      return;
    }
  }
  return {
    enqueue(session: string, wire: string) {
      if (disposed || resync.has(session)) return;
      const bytes = Buffer.byteLength(JSON.stringify(wire)) + 1;
      if (bytes > maxQueuedBytes) throw new Error("codex_observer_frame_too_large");
      if (queuedBytes + bytes > maxQueuedBytes || queuedFrames >= 4096) {
        const removed = queues.get(session) ?? [];
        for (const item of removed) queuedBytes -= item.bytes;
        queuedFrames -= removed.length;
        queues.delete(session); resync.add(session); schedule(); return;
      }
      const queue = queues.get(session) ?? [];
      queue.push({wire, bytes}); queues.set(session, queue);
      queuedBytes += bytes; queuedFrames++; schedule();
    },
    ack(id: string) {
      if (disposed || inFlight?.id !== id) return;
      clearTimeout(retry); inFlight = undefined; schedule();
    },
    resume() {
      if (inFlight) transmit();
      else schedule();
    },
    dispose() {
      disposed = true; clearTimeout(retry); queues.clear(); resync.clear(); inFlight = undefined;
      queuedBytes = 0; queuedFrames = 0;
    },
  };
}
