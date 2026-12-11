/** List snapshots are background. An open session's transcript RPC / watch
 * is the foreground job and must not wait behind a 168-row census.
 *
 * Yielding is bounded: a watch can stay open for hours (an app left on a
 * conversation), so an unbounded pause kept the catalog frozen until the next
 * reconnect and Cloud could not see sessions started meanwhile. A deferred
 * census is published at most `maxDeferMs` later even while still watched. */

export const CONTENT_FOREGROUND_MAX_DEFER_MS = 15_000;

export function shouldDeferAnonymousSnapshot(input: {
  contentReads: number;
  watchedSessions: number;
  requestId?: string;
}): boolean {
  if (input.requestId) return false;
  return input.contentReads > 0 || input.watchedSessions > 0;
}

export type ContentForegroundGateOptions = {
  maxDeferMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

/** `flushDeferred(overdue)`: `overdue` means the foreground is still busy and
 * the caller must publish without consulting `shouldDefer` again. */
export function createContentForegroundGate(
  flushDeferred: (overdue: boolean) => void,
  options: ContentForegroundGateOptions = {},
): {
  beginRead(): void;
  endRead(): void;
  watch(sessionId: string): void;
  unwatch(sessionId: string): void;
  shouldDefer(requestId?: string): boolean;
  noteAnonymousSkipped(): boolean;
  dispose(): void;
} {
  const maxDeferMs = options.maxDeferMs ?? CONTENT_FOREGROUND_MAX_DEFER_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  let contentReads = 0;
  const watched = new Set<string>();
  let deferred = false;
  let overdueTimer: unknown = null;

  const snapshot = () => ({
    contentReads,
    watchedSessions: watched.size,
  });

  const settle = (overdue: boolean) => {
    if (overdueTimer !== null) clearTimer(overdueTimer);
    overdueTimer = null;
    deferred = false;
    flushDeferred(overdue);
  };

  const flushIfIdle = () => {
    if (
      !deferred ||
      shouldDeferAnonymousSnapshot({ ...snapshot() })
    ) {
      return;
    }
    settle(false);
  };

  return {
    beginRead() {
      contentReads += 1;
    },
    endRead() {
      contentReads = Math.max(0, contentReads - 1);
      flushIfIdle();
    },
    watch(sessionId: string) {
      if (sessionId) watched.add(sessionId);
    },
    unwatch(sessionId: string) {
      watched.delete(sessionId);
      flushIfIdle();
    },
    shouldDefer(requestId?: string) {
      return shouldDeferAnonymousSnapshot({ ...snapshot(), requestId });
    },
    noteAnonymousSkipped() {
      deferred = true;
      // The deadline runs from the first skipped census, not the latest:
      // a steady stream of file changes must not postpone it forever.
      if (overdueTimer === null) {
        overdueTimer = setTimer(() => {
          overdueTimer = null;
          if (deferred) settle(true);
        }, maxDeferMs);
      }
      return true;
    },
    dispose() {
      if (overdueTimer !== null) clearTimer(overdueTimer);
      overdueTimer = null;
      deferred = false;
    },
  };
}
