import {
  fillGrokWatchGap,
  followGrokJsonl,
  grokDiskFollowFrames,
  grokDiskFollowHistoryTurns,
  grokLiveMediaFrames,
  grokWatchStartCursor,
  openGrokDiskFollow,
  type GrokDiskFollowState,
  type GrokJsonlFollower,
  type GrokWatchCursor,
} from "./disk-follow.js";
import type { GbEvent } from "./protocol.js";
import {
  buildGrokHistoryResult,
  sealGrokHistoryResult,
  stripGrokHistoryLeaks,
  type GrokHistoryFailure,
  type GrokHistoryResult,
  type GrokSource,
} from "./history-result.js";
import { grokHistorySealDecision } from "./e2e-keys.js";
import {
  GROK_HISTORY_HYDRATE_ITEM_TIMEOUT_MS,
  GROK_HISTORY_LEGACY_MEDIA_BUDGET_MS,
  runGrokHistoryHydrateTimeout,
} from "./history-media.js";
import {
  mergeGrokHistoryTurns,
  type GrokHistorySlice,
  type GrokHistoryTurn,
  type GrokHistoryWindowOpts,
} from "./history.js";

export type GrokHistoryRequestMsg = {
  type?: string;
  sessionId?: unknown;
  requestId?: unknown;
  historyFormat?: unknown;
  expectedSourceEpoch?: unknown;
  tailTurns?: unknown;
  tail?: unknown;
  beforeIndex?: unknown;
  fromIndex?: unknown;
  limit?: unknown;
};

export type GrokHistoryHandlerDeps = {
  selfHosted?: boolean;
  resolvePath: (sessionId: string) => string | null;
  readWindow: (
    file: string,
    opts: GrokHistoryWindowOpts,
  ) => Promise<GrokHistorySlice>;
  persistDir?: string;
  now?: () => number;
  e2eEnabled?: boolean;
  cek?: Buffer | null;
  hydrateMedia?: (
    page: GrokHistorySlice,
    sessionId: string,
  ) => Promise<GrokHistorySlice>;
  hydrateTimeoutMs?: number;
  /** Longest a legacy body waits for inline images (tests shorten it). */
  legacyMediaBudgetMs?: number;
  watch?: {
    cursor?: GrokWatchCursor;
    fillGap?: typeof fillGrokWatchGap;
  };
};

export function requestedHistoryFormatV2(msg: GrokHistoryRequestMsg): boolean {
  return msg.historyFormat === 2 || msg.historyFormat === "2";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function degradePendingHistoryMedia(slice: GrokHistorySlice): GrokHistorySlice {
  return {
    ...slice,
    turns: slice.turns.map((turn) => ({
      ...turn,
      media: turn.media?.map((item) => {
        const state: string | undefined = item.state;
        return state === "pending" || state === "loading"
          ? {
              ...item,
              state: "unavailable" as const,
              reason: "transfer_failed" as const,
              retryable: true,
            }
          : item;
      }),
    })),
  };
}

export function readErrorToGrokHistoryFailure(error: unknown): GrokHistoryFailure {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  if (code === "ENOENT") return { code: "source_missing", retryable: true };
  if (code === "ETIMEDOUT" || code === "ETIME") {
    return { code: "read_timeout", retryable: true };
  }
  if (code === "ENOTSUP") return { code: "unsupported_history", retryable: false };
  return { code: "source_unreadable", retryable: true };
}

function windowOptsFromMsg(msg: GrokHistoryRequestMsg): GrokHistoryWindowOpts {
  const opts: GrokHistoryWindowOpts = {};
  const tailTurns = finiteNumber(msg.tailTurns);
  const tail = finiteNumber(msg.tail);
  const beforeIndex = finiteNumber(msg.beforeIndex);
  const fromIndex = finiteNumber(msg.fromIndex);
  const limit = finiteNumber(msg.limit);
  const expectedSourceEpoch = stringValue(msg.expectedSourceEpoch);
  if (tailTurns !== undefined) opts.tailTurns = tailTurns;
  if (tail !== undefined) opts.tail = tail;
  if (beforeIndex !== undefined) opts.beforeIndex = beforeIndex;
  if (fromIndex !== undefined) opts.fromIndex = fromIndex;
  if (limit !== undefined) opts.limit = limit;
  if (expectedSourceEpoch) opts.expectedSourceEpoch = expectedSourceEpoch;
  return opts;
}

async function maybeFillTailGap(
  file: string,
  slice: GrokHistorySlice,
  deps: GrokHistoryHandlerDeps,
): Promise<GrokHistorySlice> {
  const source = slice.source;
  const watch = deps.watch;
  if (!source || slice.failure || !watch?.cursor) return slice;
  if (watch.cursor.epoch !== source.epoch) return slice;
  if (watch.cursor.revision <= source.revision) return slice;
  const fill = watch.fillGap ?? fillGrokWatchGap;
  const gap = await fill({
    filePath: file,
    epoch: source.epoch,
    fromRevision: source.revision,
    toRevision: watch.cursor.revision,
    persistDir: deps.persistDir,
  });
  if ("failure" in gap) {
    return slice;
  }
  return {
    ...slice,
    turns: mergeGrokHistoryTurns(slice.turns, gap.turns),
    source: {
      ...source,
      revision: Math.max(source.revision, gap.source.revision),
    },
  };
}

export async function handleGrokHistoryRequest(
  msg: GrokHistoryRequestMsg,
  deps: GrokHistoryHandlerDeps,
): Promise<GrokHistoryResult> {
  const sessionId = String(msg.sessionId ?? "");
  const requestId = String(msg.requestId ?? "");
  const opts = windowOptsFromMsg(msg);
  if (deps.selfHosted && msg.historyFormat === 1) opts.historyFormat = 1;
  const fail = (failure: GrokHistoryFailure): GrokHistoryResult =>
    stripGrokHistoryLeaks(
      buildGrokHistoryResult({
        requestId,
        sessionId,
        failure,
        fromIndex: opts.fromIndex,
      }),
    );
  if (!sessionId) return fail({ code: "source_missing", retryable: true });
  const file = deps.resolvePath(sessionId);
  if (!file) return fail({ code: "source_missing", retryable: true });
  let slice: GrokHistorySlice;
  try {
    slice = await deps.readWindow(file, opts);
  } catch (error) {
    return fail(readErrorToGrokHistoryFailure(error));
  }
  // Self-hosted verified snapshots end at their fixed source boundary. Their
  // live follower delivers catch-up separately; official default is unchanged.
  if (!slice.failure && opts.historyFormat !== 1) {
    try {
      slice = await maybeFillTailGap(file, slice, deps);
    } catch {
      /* keep the snapshot; working catch-up retries the tail */
    }
  }
  const requestedV2 = requestedHistoryFormatV2(msg);
  const hydrateMedia = deps.hydrateMedia;
  if (!requestedV2 && hydrateMedia) {
    const itemTimeoutMs = deps.hydrateTimeoutMs ?? GROK_HISTORY_HYDRATE_ITEM_TIMEOUT_MS;
    const budgetMs = deps.legacyMediaBudgetMs ?? GROK_HISTORY_LEGACY_MEDIA_BUDGET_MS;
    const inProgress = slice;
    // 2-arg hydrateMedia callbacks do not forward timeoutMs.
    const work = Promise.resolve().then(() =>
      runGrokHistoryHydrateTimeout(itemTimeoutMs, () =>
        hydrateMedia(inProgress, sessionId),
      ),
    );
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<null>((resolve) => {
      budgetTimer = setTimeout(() => resolve(null), budgetMs);
    });
    try {
      // The body must reach an old phone before Cloud's history wait ends.
      // Items still uploading keep going and fill the cache for the next read.
      const done = await Promise.race([work, budget]);
      slice = done ?? degradePendingHistoryMedia(inProgress);
    } catch {
      slice = degradePendingHistoryMedia(inProgress);
    } finally {
      clearTimeout(budgetTimer);
    }
    work.catch(() => undefined);
  }
  const result = stripGrokHistoryLeaks(
    buildGrokHistoryResult({
      requestId,
      sessionId,
      slice,
      fromIndex: opts.fromIndex,
      historyMedia: requestedV2,
    }),
  );
  if (opts.historyFormat === 1 && !slice.failure) result.sourceValidation = "exact-prefix-v1";
  const seal = grokHistorySealDecision({
    policyEnabled: deps.e2eEnabled === true,
    cek: deps.cek ?? null,
  });
  if (seal === "key_unavailable") {
    return fail({ code: "protected_content_unavailable", retryable: true });
  }
  return sealGrokHistoryResult(result, deps.cek ?? null, seal === "seal");
}

export async function fillGrokHistoryWatchGap(input: {
  filePath: string;
  persistDir?: string;
  history: { epoch: string; revision: number };
  openFollow?: typeof openGrokDiskFollow;
  fillGap?: typeof fillGrokWatchGap;
  watchCursor?: typeof grokWatchStartCursor;
}): Promise<{
  cursor: GrokWatchCursor;
  gapTurns: GrokHistoryTurn[];
  failure?: GrokHistoryFailure;
}> {
  const cursorFn = input.watchCursor ?? grokWatchStartCursor;
  const fill = input.fillGap ?? fillGrokWatchGap;
  const cursor = await cursorFn(input.filePath, input.persistDir);
  if (cursor.epoch !== input.history.epoch) {
    return {
      cursor,
      gapTurns: [],
      failure: { code: "source_changed", retryable: true },
    };
  }
  if (cursor.revision <= input.history.revision) {
    return { cursor, gapTurns: [] };
  }
  const gap = await fill({
    filePath: input.filePath,
    epoch: input.history.epoch,
    fromRevision: input.history.revision,
    toRevision: cursor.revision,
    persistDir: input.persistDir,
  });
  if ("failure" in gap) {
    return { cursor, gapTurns: [], failure: gap.failure };
  }
  return { cursor, gapTurns: gap.turns };
}

export type GrokFollowNotifyCursor = {
  epoch: string;
  revision: number;
  path?: string;
};

export function shouldNotifyGrokFollowAfterHistory(input: {
  watchPassed: boolean;
  historyRevision: number;
  followCursor?: GrokFollowNotifyCursor | null;
}): boolean {
  if (!input.followCursor) return false;
  if (!input.watchPassed) return true;
  return input.followCursor.revision > input.historyRevision;
}

export async function notifyGrokFollowAfterHistory(input: {
  filePath: string;
  persistDir?: string;
  history: { epoch: string; revision: number };
  followCursor?: GrokFollowNotifyCursor | null;
  fillGap?: typeof fillGrokWatchGap;
}): Promise<{ gapTurns: GrokHistoryTurn[]; failure?: GrokHistoryFailure }> {
  const followCursor = input.followCursor;
  if (!followCursor) return { gapTurns: [] };
  const result = await fillGrokHistoryWatchGap({
    filePath: input.filePath,
    persistDir: input.persistDir,
    history: input.history,
    fillGap: input.fillGap,
    watchCursor: async () => ({
      epoch: followCursor.epoch,
      revision: followCursor.revision,
      path: followCursor.path ?? input.filePath,
    }),
  });
  return { gapTurns: result.gapTurns, failure: result.failure };
}

export type GrokIdentityFollowDeps = {
  sessionId: string;
  filePath: string;
  persistDir?: string;
  historyMark?: GrokSource | { epoch: string; revision: number };
  openFollow?: typeof openGrokDiskFollow;
  fillGap?: typeof fillGrokWatchGap;
  followJsonl?: typeof followGrokJsonl;
  emitFrames?: (frames: GbEvent[]) => void;
};

export type GrokIdentityFollowReady = {
  cursor: GrokWatchCursor | null;
  gapTurns: GrokHistoryTurn[];
  failure?: GrokHistoryFailure;
  state?: GrokDiskFollowState;
};

export type GrokIdentityFollowHandle = {
  stop: () => void;
  readonly stopped: boolean;
  ready: Promise<GrokIdentityFollowReady>;
};

type OpenedFollow = Awaited<ReturnType<typeof openGrokDiskFollow>>;

function copyFollowState(state: GrokDiskFollowState): GrokDiskFollowState {
  return {
    remainder: state.remainder,
    lastPhase: state.lastPhase,
    epoch: state.epoch,
    remainderOffset: state.remainderOffset,
    openTurn: state.openTurn,
    lastKind: state.lastKind,
    toolTurns: state.toolTurns ? new Map([...state.toolTurns].map(([id, turn]) => [id, { ...turn }])) : new Map(),
  };
}

export function startGrokIdentityFollow(
  deps: GrokIdentityFollowDeps,
): GrokIdentityFollowHandle {
  let cancelled = false;
  let follower: GrokJsonlFollower | null = null;
  const openFollow = deps.openFollow ?? openGrokDiskFollow;
  const fillGap = deps.fillGap ?? fillGrokWatchGap;
  const follow = deps.followJsonl ?? followGrokJsonl;

  const startTail = (opened: OpenedFollow, startOffset: number): void => {
    const framesState = copyFollowState(opened.state);
    const mediaSeen = new Map<string, number>();
    const resumed = opened.state.openTurn;
    if (resumed?.id) mediaSeen.set(resumed.id, resumed.media?.length ?? 0);
    const next = follow({
      filePath: deps.filePath,
      startOffset,
      onChunk: (chunk) => {
        if (cancelled) return;
        const { frames } = grokDiskFollowFrames(
          framesState,
          chunk,
          "updates",
          deps.sessionId,
        );
        const { turns } = grokDiskFollowHistoryTurns(opened.state, chunk);
        // Canonical fold owns turn identity and media refs; the line frames
        // carry text only, so images ride a follow-up frame for that turn.
        frames.push(...grokLiveMediaFrames(mediaSeen, turns, deps.sessionId));
        if (frames.length) deps.emitFrames?.(frames);
      },
    });
    follower = next;
    if (cancelled) {
      next.stop();
      follower = null;
    }
  };

  const ready = (async (): Promise<GrokIdentityFollowReady> => {
    let opened: OpenedFollow;
    try {
      opened = await openFollow(deps.filePath, deps.persistDir);
    } catch (error) {
      return {
        cursor: null,
        gapTurns: [],
        failure: readErrorToGrokHistoryFailure(error),
      };
    }
    if (cancelled) {
      return { cursor: opened.cursor, gapTurns: [], state: opened.state };
    }

    const mark = deps.historyMark;
    let gapTurns: GrokHistoryTurn[] = [];
    let failure: GrokHistoryFailure | undefined;
    let followOpened = opened;
    let followOffset = opened.cursor.revision;

    if (mark && opened.cursor.epoch !== mark.epoch) {
      failure = { code: "source_changed", retryable: true };
    } else if (mark && opened.cursor.revision > mark.revision) {
      try {
        const gap = await fillGap({
          filePath: deps.filePath,
          epoch: mark.epoch,
          fromRevision: mark.revision,
          toRevision: opened.cursor.revision,
          persistDir: deps.persistDir,
        });
        if (cancelled) {
          return { cursor: opened.cursor, gapTurns: [], state: opened.state };
        }
        if ("failure" in gap) {
          failure = gap.failure;
          if (gap.failure.code !== "source_changed") {
            followOpened = await openFollow(deps.filePath, deps.persistDir, {
              offset: mark.revision,
            });
            followOffset = mark.revision;
          }
        } else {
          gapTurns = gap.turns;
        }
      } catch (error) {
        failure = readErrorToGrokHistoryFailure(error);
        if (!cancelled) {
          try {
            followOpened = await openFollow(deps.filePath, deps.persistDir, {
              offset: mark.revision,
            });
            followOffset = mark.revision;
          } catch (openError) {
            return {
              cursor: opened.cursor,
              gapTurns: [],
              failure: readErrorToGrokHistoryFailure(openError),
            };
          }
        }
      }
    }

    if (cancelled) {
      return {
        cursor: followOpened.cursor,
        gapTurns,
        failure,
        state: followOpened.state,
      };
    }

    if (failure?.code === "source_changed") {
      followOpened = opened;
      followOffset = opened.cursor.revision;
    }
    startTail(followOpened, followOffset);

    return {
      cursor: followOpened.cursor,
      gapTurns,
      failure,
      state: followOpened.state,
    };
  })();

  return {
    get stopped() {
      return cancelled;
    },
    stop() {
      cancelled = true;
      follower?.stop();
      follower = null;
    },
    ready,
  };
}

export function beginGrokUpdatesFollow(
  deps: GrokIdentityFollowDeps & {
    onGapTurns?: (turns: GrokHistoryTurn[]) => void;
  },
): { stop: () => void; ready: Promise<GrokIdentityFollowReady> } {
  const handle = startGrokIdentityFollow(deps);
  const ready = handle.ready.then((result) => {
    if (!handle.stopped && result.gapTurns.length) {
      deps.onGapTurns?.(result.gapTurns);
    }
    return result;
  });
  return {
    stop() {
      handle.stop();
    },
    ready,
  };
}


