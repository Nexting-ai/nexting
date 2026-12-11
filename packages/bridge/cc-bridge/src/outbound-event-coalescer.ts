type SendNow = (frame: unknown) => void;

type PendingDelta = {
  sessionId: string;
  frame: Record<string, any>;
  field: "text" | "delta";
  text: string;
  identity: string;
  timer: ReturnType<typeof setTimeout>;
};

export type OutboundEventCoalescer = {
  send: (frame: unknown) => void;
  flushSession: (sessionId: string) => void;
  flushAll: () => void;
  stop: () => void;
};

export function createOutboundEventCoalescer(
  sendNow: SendNow,
  opts?: { delayMs?: number },
): OutboundEventCoalescer {
  const delayMs = opts?.delayMs ?? 50;
  const pending = new Map<string, PendingDelta>();

  function keyFor(delta: {
    sessionId: string;
    kind: string;
    index: unknown;
    field: string;
  }): string {
    return JSON.stringify([delta.sessionId, delta.kind, delta.index ?? 0, delta.field]);
  }

  function flushKey(key: string): void {
    const item = pending.get(key);
    if (!item) return;
    pending.delete(key);
    clearTimeout(item.timer);
    sendNow({
      ...item.frame,
      payload: {
        ...(item.frame.payload ?? {}),
        [item.field]: item.text,
      },
    });
  }

  function queue(
    frame: Record<string, any>,
    delta: ReturnType<typeof readDelta>,
  ) {
    if (!delta) return;
    const key = keyFor(delta);
    const existing = pending.get(key);
    if (existing && existing.identity === delta.identity) {
      // Native snapshots replace one identified message. Concatenating their
      // cumulative text duplicates every earlier token on the phone.
      existing.text = delta.replace ? delta.text : existing.text + delta.text;
      existing.frame = frame;
      return;
    }
    // Reused indexes and append/replace transitions are publication boundaries,
    // not permission to combine two messages or change the earlier operation.
    if (existing) flushSession(delta.sessionId);
    const timer = setTimeout(() => flushKey(key), delayMs);
    timer.unref?.();
    pending.set(key, {
      sessionId: delta.sessionId,
      frame,
      field: delta.field,
      text: delta.text,
      identity: delta.identity,
      timer,
    });
  }

  function flushSession(sessionId: string): void {
    for (const [key, item] of Array.from(pending.entries())) {
      if (item.sessionId === sessionId) flushKey(key);
    }
  }

  function flushAll(): void {
    for (const key of Array.from(pending.keys())) flushKey(key);
  }

  return {
    send(frame) {
      const delta = readDelta(frame);
      if (delta) {
        queue(frame as Record<string, any>, delta);
        return;
      }

      const sessionId = readSessionId(frame);
      if (sessionId) flushSession(sessionId);
      sendNow(frame);
    },
    flushSession,
    flushAll,
    stop() {
      for (const item of pending.values()) clearTimeout(item.timer);
      pending.clear();
    },
  };
}

function readSessionId(frame: unknown): string | null {
  if (!frame || typeof frame !== "object") return null;
  const sessionId = (frame as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId ? sessionId : null;
}

function readDelta(frame: unknown): {
  sessionId: string;
  kind: string;
  index: unknown;
  field: "text" | "delta";
  text: string;
  replace: boolean;
  identity: string;
} | null {
  if (!frame || typeof frame !== "object") return null;
  const f = frame as Record<string, any>;
  if (f.type !== "cc_event") return null;
  if (f.kind !== "stream_text_delta" && f.kind !== "stream_thinking_delta") {
    return null;
  }
  const sessionId = readSessionId(frame);
  if (!sessionId) return null;
  const payload = f.payload;
  if (!payload || typeof payload !== "object") return null;
  const replace = payload.replace === true;
  const identity = JSON.stringify([payload.itemId ?? null, payload.turnId ?? null, replace]);
  if (typeof payload.text === "string") {
    return {
      sessionId,
      kind: f.kind,
      index: payload.index,
      field: "text",
      text: payload.text,
      replace,
      identity,
    };
  }
  if (typeof payload.delta === "string") {
    return {
      sessionId,
      kind: f.kind,
      index: payload.index,
      field: "delta",
      text: payload.delta,
      replace,
      identity,
    };
  }
  return null;
}
