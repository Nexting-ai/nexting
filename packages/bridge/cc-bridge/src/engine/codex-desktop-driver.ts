import { desktopModelSelection, settingsRevision, parseSettingsIntent, type CodexSettingsSnapshot, type CodexSettingsRequest, type CodexSettingsResult } from "./codex-session-settings.js";
// High-level Codex desktop driver over the IPC bus client. Turns phone intents
// into desktop app-server operations: submit a turn into an OPEN thread, open a
// not-open thread, create a brand-new thread (deeplink + send-trigger), and pipe
// the desktop's streaming broadcasts back out as bridge frames. All fragile,
// drift-prone mechanics are delegated (client = wire protocol, stream-map =
// broadcast shape, send-trigger = new-thread keystroke). Codex-only.

import type { CodexAccountFollower } from "./codex-account-follow.js";
import { selfHostedProfileEnabled } from "../bridge-profile.js";
import fs from "node:fs";
import { codexConversationTurns, CODEX_OBSERVER_CONTENT_ITEMS } from "./codex-conversation-turns.js";
import { asyncQuestionReply, panelAsyncQuestions, defaultAsyncQuestionStore, isAsyncQuestionParams, type AsyncQuestionStore } from "./codex-async-questions.js";
import { randomUUID } from "node:crypto";
import type { CodexUserInput } from "./codex-adapter.js";
import { currentConfirming, reasoningSummaryFrame } from "./codex-reasoning-summary.js";
import { observationFrames, observationProjection, rolloutObservation, subagentActivities } from "./codex-observation.js";
import type { RolloutTurn } from "./codex-rollout-turn.js";
import { projectDelta, projectSnapshot, projectUnresolvedRequests } from "./codex-observer-project.js";
import type { CodexScope, CodexSnapshot } from "./codex-observer-contract.js";
import { deriveDesktopActivity, nextActivityFrame } from "./codex-activity.js";
import type { TranslatedFrame } from "../stream-translate.js";
import {
  desktopIpcSocketPath,
  DesktopIpcRequestError,
  isDesktopOwnerGoneError,
} from "./codex-desktop-ipc.js";
import {
  desktopSidebarState,
  desktopMessageUpserts,
  mapStreamState,
  latestTurnReasoningSummaries,
  type DesktopSidebarState,
  type StreamChange,
  type StreamMapState,
} from "./codex-stream-map.js";
import {
  buildNewThreadUrl,
  sendTrigger,
  type TriggerRun,
} from "./codex-send-trigger.js";
import type { CodexControlMethod, CodexRequestId } from "./codex-control.js";
import {
  CODEX_OWNER_RESOLVE_ATTEMPTS,
  CODEX_OWNER_RESOLVE_GAPS_MS,
  resolveDesktopOwner,
} from "./codex-desktop-owner-resolve.js";
import { resolveCodexSourceLocale } from "./codex-source-locale.js";
import { codexGoalFrame, parseCodexThreadGoal, type CodexGoalState } from "./codex-thread-goal.js";

export const CODEX_DESKTOP_CONTROL_DISABLED = "codex_desktop_control_disabled_for_selfhost";
export const CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE =
  "此会话由原生 Codex App 控制，独立服务仅可查看历史。本次操作未执行，请在原生 Codex App 中继续。";
export class CodexDesktopControlDisabledError extends Error {
  readonly code = CODEX_DESKTOP_CONTROL_DISABLED;
  constructor() {
    super(CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE);
    this.name = "CodexDesktopControlDisabledError";
  }
}

/** Desktop owns a different app-server and its effective MCP configuration.
 * An isolated receiver may observe it, but cannot authorize its mutations. */
export function assertCodexDesktopControlEnabled(env = process.env): void {
  if (selfHostedProfileEnabled() || selfHostedProfileEnabled(env)) {
    throw new CodexDesktopControlDisabledError();
  }
}

/** Thrown when a turn targets a thread the desktop does not currently own (has
 * open). The phone must open it first (`codex://threads/<id>`) and retry. */
export class DesktopThreadNotOpenError extends Error {
  readonly conversationId: string;
  constructor(conversationId: string) {
    super(
      `Codex desktop is not hosting thread ${conversationId}. Reopen it in Codex and retry.`,
    );
    this.name = "DesktopThreadNotOpenError";
    this.conversationId = conversationId;
  }
}

/** The follower request left this process, then its socket timed out/closed
 * before a definitive response. Retrying could duplicate a destructive turn,
 * so callers must reconcile canonical state instead of reopening automatically. */
export class DesktopDispatchUnconfirmedError extends Error {
  readonly conversationId: string;
  constructor(conversationId: string, cause?: unknown) {
    super(
      `Codex may have received the turn for ${conversationId}; delivery needs confirmation.`,
      { cause },
    );
    this.name = "DesktopDispatchUnconfirmedError";
    this.conversationId = conversationId;
  }
}

/** The approval was observed from one Desktop owner, but the thread is now
 * owned by a different process (or no process). Sending it to the replacement
 * could approve an unrelated request with a reused JSON-RPC id, so it is always
 * rejected as stale and never rerouted. */
export class DesktopControlStaleOwnerError extends Error {
  constructor(
    readonly conversationId: string,
    readonly expectedOwnerId: string,
    readonly currentOwnerId?: string,
  ) {
    super(
      `Codex approval for ${conversationId} is stale because the Desktop owner changed.`,
    );
    this.name = "DesktopControlStaleOwnerError";
  }
}

/** Thrown when a new thread's first broadcast never materializes after the
 * deeplink + send-trigger — surfaced to the phone as an explicit error rather
 * than a silent hang. */
export class DesktopNewThreadTimeoutError extends Error {
  constructor() {
    super(
      "Codex did not start a new session. Open Codex on your Mac and try again.",
    );
    this.name = "DesktopNewThreadTimeoutError";
  }
}

/** The subset of DesktopIpcClient the driver needs (kept narrow so tests can
 * inject a lightweight fake). */
export type DriverClient = {
  isReady(): boolean;
  connectionEpoch(): number;
  ownerOf(conversationId: string): string | undefined;
  noteOwner?(conversationId: string, ownerId: string): void;
  request(
    method: string,
    params: unknown,
    targetClientId?: string,
    version?: number,
  ): Promise<any>;
  onBroadcast(cb: (method: string, params: any, raw: any) => void): void;
  broadcast(
    method: string,
    params: unknown,
    targetClientIds?: string[],
    version?: number,
  ): void;
};

export type ThreadUpdate = {
  conversationId: string;
  /** Desktop owner that emitted this exact snapshot/patch. */
  ownerId?: string;
  frames: TranslatedFrame[];
  needsResync: boolean;
};

export type DesktopActivityChange = {
  conversationId: string;
  running: boolean | undefined;
};

export type DesktopSidebarStateChange = {
  conversationId: string;
  state: DesktopSidebarState | undefined;
};

export type DesktopControlResponse = {
  conversationId: string;
  ownerId: string;
  method: CodexControlMethod;
  requestId: CodexRequestId;
  response: Record<string, unknown>;
  controlRequestId?: string;
  params?: Record<string, unknown>;
  cwd?: string;
};

export type DesktopDriverDeps = {
  accountFollower?: CodexAccountFollower;
  client: DriverClient;
  /** Command runner for deeplink `open`. */
  run: TriggerRun;
  runCtl?: (kind: "osascript" | "key-return", script?: string) => string;
  env?: Record<string, string | undefined>;
  existsSync?: (p: string) => boolean;
  socketPath?: string;
  /** @deprecated 15s single wait is gone; kept so callers still compile. */
  ownershipTimeoutMs?: number;
  /** Test seam: gaps between owner-resolve attempts. Default 1s then 2.5s. */
  ownerResolveGapsMs?: readonly number[];
  /** Retry a phone-open follow when Desktop IPC was not ready. */
  followRetryMs?: number;
  /** A declared phone-open follow that still has no Desktop state after this
   * long is declared again. Desktop answers every declaration with a snapshot. */
  followStateGraceMs?: number;
  log?: (line: string) => void;
  /** Latest turn boundary from the thread's rollout, used for a phone-open
   * thread while Desktop's live stream state is unavailable. */
  rolloutTurn?: (conversationId: string) => Promise<RolloutTurn | undefined>;
  /** Test seam: replace the gap wait. */
  ownerResolveWait?: (
    ms: number,
    conversationId: string,
  ) => Promise<"timeout" | "ready">;
  /** How long createThread waits for a brand-new conversationId broadcast. */
  newThreadTimeoutMs?: number;
  /** Ensure the current Desktop IPC connection is initialized. Used by
   * openThread so an already-attached child can recover after sleep/wake. */
  ensureReady?: () => Promise<void>;
  /** Test seam; production resolves Codex's macOS application language once. */
  sourceLocale?: string;
  asyncQuestionStore?: AsyncQuestionStore;
  /** Minimum gap between content-only observer deltas per conversation. */
  observerEmitIntervalMs?: number;
};

const SIDEBAR_IDLE_UNFOLLOW_GRACE_MS = 2_000;
/** Desktop can broadcast a state change per output chunk; each delta re-sends
 * changed entities. Latest-wins at most four content-only deltas per second. */
export const CODEX_OBSERVER_EMIT_INTERVAL_MS = 250;

/** Availability = the IPC socket exists AND (if a client is supplied) it has
 * completed its initialize handshake. */
export function isDesktopAvailable(deps: {
  existsSync: (p: string) => boolean;
  client?: { isReady(): boolean };
  socketPath?: string;
}): boolean {
  const socketPath = deps.socketPath ?? desktopIpcSocketPath();
  if (!deps.existsSync(socketPath)) return false;
  if (deps.client && !deps.client.isReady()) return false;
  return true;
}

const TIMEOUT_SENTINEL = "__codex_driver_timeout__";

export function createDesktopDriver(deps: DesktopDriverDeps) {
  const env = deps.env ?? process.env;
  const asyncQuestionStore = deps.asyncQuestionStore ?? defaultAsyncQuestionStore();
  const existsSync = deps.existsSync ?? fs.existsSync;
  const socketPath = deps.socketPath ?? desktopIpcSocketPath();
  const ownerResolveGapsMs = deps.ownerResolveGapsMs ?? CODEX_OWNER_RESOLVE_GAPS_MS;
  const newThreadTimeoutMs = deps.newThreadTimeoutMs ?? 30_000;
  const followRetryMs = deps.followRetryMs ?? 1_000;
  const followStateGraceMs = deps.followStateGraceMs ?? 3_000;
  /** Last following declaration per conversation, for the no-state deadline. */
  const followDeclaredAt = new Map<string, number>();
  /** Phone-open follows currently re-declared because no state arrived. */
  const statelessFollows = new Map<string, number>();
  /** Rollout turn evidence for phone-open threads without Desktop state. */
  const rolloutTurns = new Map<string, RolloutTurn>();
  const rolloutReads = new Set<string>();
  function refreshRolloutTurn(conversationId: string): void {
    if (!deps.rolloutTurn || rolloutReads.has(conversationId)) return;
    rolloutReads.add(conversationId);
    void deps.rolloutTurn(conversationId)
      .then((turn) => {
        if (!stickyFollows.has(conversationId)) return;
        const previous = rolloutTurns.get(conversationId);
        if (!turn) rolloutTurns.delete(conversationId);
        else rolloutTurns.set(conversationId, turn);
        if (currentState(conversationId)) return;
        if (previous?.status === turn?.status && previous?.turnId === turn?.turnId) return;
        const frames = changedObservationFrames(conversationId);
        if (frames.length) for (const cb of updateCbs) cb({ conversationId, frames, needsResync: true });
      })
      .catch(() => {})
      .finally(() => rolloutReads.delete(conversationId));
  }
  const sourceLocale = deps.sourceLocale ?? resolveCodexSourceLocale();
  const observerEmitIntervalMs = deps.observerEmitIntervalMs ?? CODEX_OBSERVER_EMIT_INTERVAL_MS;

  // Every conversationId we have ever observed. This is used ONLY to distinguish
  // a genuinely new thread in createThread; it is never current owner evidence.
  const observedThreadIds = new Set<string>();
  type StreamLease = {
    state: StreamMapState;
    connectionEpoch: number;
    ownerId: string;
  };
  const streamStates = new Map<string, StreamLease>();
  // The Desktop panel outlives stream resets (reconnect, resync, follow
  // toggles); remember which async questions it opened for this process.
  const panelQuestionIds = new Map<string, Set<string>>();
  function notePanelQuestions(conversationId: string, openIds: string[]): void {
    const ids = openIds.filter(id => id.startsWith("codex-async:"));
    if (ids.length) panelQuestionIds.set(conversationId, new Set(ids));
    else panelQuestionIds.delete(conversationId);
  }
  const generationId = randomUUID();
  const lifecycleSignatures = new Map<string, Map<string, string>>();
  const lastObserverSnapshots = new Map<string, CodexSnapshot>();
  const openedObserverEpochs = new Map<string, string>();
  // Delta throttle state. The baseline above changes only on emission, so a
  // coalesced delta always applies to the last revision the receiver saw.
  const lastObserverEmitAt = new Map<string, number>();
  const lastObserverRequests = new Map<string, string>();
  const pendingObserverFlush = new Map<string, ReturnType<typeof setTimeout>>();
  function cancelObserverFlush(conversationId: string): void {
    const timer = pendingObserverFlush.get(conversationId);
    if (timer) clearTimeout(timer);
    pendingObserverFlush.delete(conversationId);
  }
  function forgetObserverBaseline(conversationId: string): void {
    lastObserverSnapshots.delete(conversationId);
    openedObserverEpochs.delete(conversationId);
    lastObserverRequests.delete(conversationId);
    lastObserverEmitAt.delete(conversationId);
    cancelObserverFlush(conversationId);
  }
  let streamEpoch = deps.client.connectionEpoch();
  type ActivityRecord = {
    value: "running" | "idle";
    connectionEpoch: number;
    ownerId?: string;
  };
  const activity = new Map<string, ActivityRecord>();
  const activityCbs = new Set<(change: DesktopActivityChange) => void>();
  type SidebarStateRecord = {
    value: DesktopSidebarState;
    connectionEpoch: number;
    ownerId?: string;
    observedAtMs: number;
  };
  const sidebarStates = new Map<string, SidebarStateRecord>();
  const sidebarStateCbs = new Set<
    (change: DesktopSidebarStateChange) => void
  >();
  const followedSidebarOwners = new Map<string, string>();
  /** Phone-open sessions. Keep following even when thread/list still says idle. */
  const stickyFollows = new Set<string>();
  const transientFollows = new Map<string, ReturnType<typeof setTimeout>>();
  /** Just declared following; do not drop before the first snapshot/patch. */
  const awaitingSnapshot = new Set<string>();
  let followRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSidebarFollowIds: string[] = [];
  const updateCbs = new Set<(u: ThreadUpdate) => void>();
  // Resolvers awaiting a matching broadcast conversationId.
  const waiters = new Set<(conversationId: string) => void>();

  function setActivity(
    conversationId: string,
    nextActivity: "running" | "idle",
    ownerId?: string,
  ): void {
    const next: ActivityRecord = {
      value: nextActivity,
      connectionEpoch: deps.client.connectionEpoch(),
      ownerId,
    };
    const current = activity.get(conversationId);
    if (
      current?.value === next.value &&
      current.connectionEpoch === next.connectionEpoch &&
      current.ownerId === next.ownerId
    ) {
      return;
    }
    activity.set(conversationId, next);
    const change = {
      conversationId,
      running: nextActivity === "running",
    };
    for (const cb of activityCbs) cb(change);
  }

  function clearActivity(conversationId: string): void {
    if (!activity.delete(conversationId)) return;
    const change: DesktopActivityChange = {
      conversationId,
      running: undefined,
    };
    for (const cb of activityCbs) cb(change);
  }

  function setSidebarState(
    conversationId: string,
    value: DesktopSidebarState,
    ownerId?: string,
  ): void {
    const next: SidebarStateRecord = {
      value,
      connectionEpoch: deps.client.connectionEpoch(),
      ownerId,
      observedAtMs: Date.now(),
    };
    const current = sidebarStates.get(conversationId);
    if (
      current?.connectionEpoch === next.connectionEpoch &&
      current.ownerId === next.ownerId &&
      current.value.status === value.status &&
      current.value.hasUnreadTurn === value.hasUnreadTurn &&
      current.value.activeFlags.length === value.activeFlags.length &&
      current.value.activeFlags.every(
        (flag, index) => flag === value.activeFlags[index],
      )
    ) {
      return;
    }
    sidebarStates.set(conversationId, next);
    for (const cb of sidebarStateCbs) cb({ conversationId, state: value });
  }

  function clearSidebarState(conversationId: string): void {
    if (!sidebarStates.delete(conversationId)) return;
    for (const cb of sidebarStateCbs) {
      cb({ conversationId, state: undefined });
    }
  }

  // Projection baselines belong to the stream lease, not process lifetime.
  // Reopening needs a full snapshot, not a delta against a released baseline.
  function releaseStreamState(conversationId: string): void {
    streamStates.delete(conversationId);
    forgetObserverBaseline(conversationId);
    lifecycleSignatures.delete(conversationId);
  }

  function resetForCurrentEpoch(): number {
    const epoch = deps.client.connectionEpoch();
    if (epoch === streamEpoch) return epoch;
    streamEpoch = epoch;
    streamStates.clear();
    lifecycleSignatures.clear();
    for (const timer of pendingObserverFlush.values()) clearTimeout(timer);
    pendingObserverFlush.clear();
    lastObserverSnapshots.clear();
    openedObserverEpochs.clear();
    lastObserverRequests.clear();
    lastObserverEmitAt.clear();
    for (const id of stickyFollows) reemitObservation(id);
    followedSidebarOwners.clear();
    for (const conversationId of [...activity.keys()]) {
      clearActivity(conversationId);
    }
    for (const conversationId of [...sidebarStates.keys()]) {
      clearSidebarState(conversationId);
    }
    return epoch;
  }

  deps.client.onBroadcast((method, params, raw) => {
    const isState = method === "thread-stream-state-changed";
    const isFollowing = method === "thread-stream-following-changed";
    if (!isState && !isFollowing) return;
    const conversationId =
      params && typeof params.conversationId === "string"
        ? (params.conversationId as string)
        : undefined;
    if (!conversationId) return;
    const connectionEpoch = resetForCurrentEpoch();
    const sourceOwnerId =
      raw && typeof raw.sourceClientId === "string"
        ? raw.sourceClientId
        : undefined;
    // Opening a new Desktop task announces its owner. Follow immediately so
    // activity is observed even when no phone or Nexting window is open.
    if (isFollowing && params.following === true && sourceOwnerId &&
        deps.client.ownerOf(conversationId) === sourceOwnerId) {
      void ensureFollowed(conversationId);
    }
    const followedSidebarOwner = followedSidebarOwners.get(conversationId);
    observedThreadIds.add(conversationId);
    if (
      isFollowing &&
      followedSidebarOwner !== undefined &&
      followedSidebarOwner === sourceOwnerId
    ) {
      // Desktop's own UI can toggle its following flag while this Bridge keeps
      // an independent targeted follow. That UI event is not a turn boundary
      // and must not erase the Bridge's sidebar snapshot.
    } else if (isFollowing && params.following === true) {
      releaseStreamState(conversationId);
      clearActivity(conversationId);
      clearSidebarState(conversationId);
    } else if (
      isFollowing &&
      params.following === false &&
      !deps.client.ownerOf(conversationId)
    ) {
      releaseStreamState(conversationId);
      setActivity(conversationId, "idle", sourceOwnerId);
      clearSidebarState(conversationId);
    }
    if (isFollowing && !currentState(conversationId)) {
      const frames = settingsFrames(conversationId);
      if (frames.length) for (const cb of updateCbs) cb({ conversationId, ownerId: sourceOwnerId, frames, needsResync: true });
    }
    // Wake waiters first so openThread/createThread resolve promptly.
    for (const w of [...waiters]) w(conversationId);
    // Then map the broadcast into bridge frames for onThreadUpdate subscribers.
    if (isState && params.change) {
      const currentOwnerId =
        deps.client.ownerOf(conversationId) ??
        followedSidebarOwners.get(conversationId);
      const ownerId = sourceOwnerId ?? currentOwnerId;
      awaitingSnapshot.delete(conversationId);
      if (!ownerId || ownerId !== currentOwnerId) {
        releaseStreamState(conversationId);
        clearActivity(conversationId);
        clearSidebarState(conversationId);
        const update: ThreadUpdate = {
          conversationId,
          ownerId,
          frames: [...changedObservationFrames(conversationId), ...settingsFrames(conversationId)],
          needsResync: true,
        };
        for (const cb of updateCbs) cb(update);
        return;
      }
      const lease = streamStates.get(conversationId);
      const previous =
        lease?.connectionEpoch === connectionEpoch && lease.ownerId === ownerId
          ? lease.state
          : null;
      const result = mapStreamState(
        previous,
        params as { change: StreamChange; version?: unknown },
        sourceLocale,
        id => ["answered", "skipped"].includes(asyncQuestionStore.get(id) ?? ""),
        id => panelQuestionIds.get(conversationId)?.has(id) === true,
        CODEX_OBSERVER_CONTENT_ITEMS,
      );
      if (!result.needsResync) {
        // A reset dropped the prior ids, so the stream diff cannot cancel a
        // panel question settled meanwhile; close it from the panel memory.
        const stillOpen = new Set(result.next.openControlRequestIds);
        for (const id of panelQuestionIds.get(conversationId) ?? []) {
          if (!stillOpen.has(id) && !result.frames.some(f => f.type === "control_cancel" && f.controlRequestId === id)) {
            result.frames.push({ type: "control_cancel", controlRequestId: id });
          }
        }
        notePanelQuestions(conversationId, result.next.openControlRequestIds);
      }
      if (result.needsResync) {
        followedSidebarOwners.delete(conversationId);
        void ensureFollowed(conversationId);
        releaseStreamState(conversationId);
        clearActivity(conversationId);
        clearSidebarState(conversationId);
      } else {
        streamStates.set(conversationId, {
          state: result.next,
          connectionEpoch,
          ownerId,
        });
        if (result.activity === undefined) {
          clearActivity(conversationId);
        } else {
          setActivity(conversationId, result.activity, ownerId);
        }
        const sidebarState = desktopSidebarState(result.next.conversationState);
        if (sidebarState) {
          setSidebarState(conversationId, sidebarState, ownerId);
        } else {
          clearSidebarState(conversationId);
        }
      }
      const settings = [...settingsFrames(conversationId), ...goalFrames(conversationId)];
      // Approvals, cancels, turn boundaries and settings must not overtake the
      // content delta they belong to, so they flush the throttle immediately.
      const urgent = settings.length > 0 || result.frames.some(frame =>
        frame.type !== "event" || frame.kind === "term_turn");
      const update: ThreadUpdate = {
        conversationId,
        ownerId,
        frames: [...result.frames, ...changedObservationFrames(conversationId, urgent), ...settings],
        needsResync: result.needsResync,
      };
      for (const cb of updateCbs) cb(update);
    }
  });

  /** Resolve with the first broadcast conversationId matching `match`, else
   * reject with the timeout sentinel. */
  function awaitBroadcast(
    match: (conversationId: string) => boolean,
    timeoutMs: number,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let done = false;
      const waiter = (conversationId: string) => {
        if (done || !match(conversationId)) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(conversationId);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        waiters.delete(waiter);
        reject(new Error(TIMEOUT_SENTINEL));
      }, timeoutMs);
      waiters.add(waiter);
    });
  }

  /** Send a `thread-follower-*` request to the thread's current desktop owner.
   * Only definitive owner-loss responses become DesktopThreadNotOpenError.
   * Ambiguous transport loss becomes DesktopDispatchUnconfirmedError so callers
   * cannot accidentally execute a destructive turn twice. */
  async function followerRequest(
    conversationId: string,
    method: string,
    params: Record<string, unknown>,
    expectedOwnerId?: string,
    version = 1,
    admitWrite?: () => boolean,
  ): Promise<any> {
    assertCodexDesktopControlEnabled(env);
    if (method !== "thread-follower-interrupt-turn") deps.accountFollower?.guard(conversationId)();
    const owner =
      deps.client.ownerOf(conversationId) ??
      followedSidebarOwners.get(conversationId);
    if (expectedOwnerId && owner !== expectedOwnerId) {
      throw new DesktopControlStaleOwnerError(
        conversationId,
        expectedOwnerId,
        owner,
      );
    }
    if (!owner) throw new DesktopThreadNotOpenError(conversationId);
    if (admitWrite && !admitWrite()) throw new Error("admission_revoked");
    try {
      const res = await deps.client.request(
        method,
        { conversationId, ...params },
        owner,
        version,
      );
      if (
        res &&
        typeof res === "object" &&
        res.resultType &&
        res.resultType !== "success"
      ) {
        const message =
          typeof res.error === "string"
            ? res.error
            : typeof res.error?.message === "string"
              ? res.error.message
              : "Codex desktop rejected the request";
        if (message.includes("no-client-found")) {
          throw new DesktopThreadNotOpenError(conversationId);
        }
        throw new Error(message);
      }
      return res;
    } catch (error) {
      if (error instanceof DesktopThreadNotOpenError) throw error;
      if (isDesktopOwnerGoneError(error)) {
        throw new DesktopThreadNotOpenError(conversationId);
      }
      if (
        error instanceof DesktopIpcRequestError &&
        error.code === "not-ready"
      ) {
        throw new DesktopThreadNotOpenError(conversationId);
      }
      if (
        (error instanceof DesktopIpcRequestError &&
          (error.code === "socket-closed" ||
            error.code === "request-timeout")) ||
        (error instanceof Error &&
          (error.message.includes("socket closed") ||
            error.message.includes("request timed out")))
      ) {
        throw new DesktopDispatchUnconfirmedError(conversationId, error);
      }
      throw error;
    }
  }

  function turnParams(
    conversationId: string,
    text: string,
    clientUserMessageId?: string,
    input?: CodexUserInput[],
  ) {
    return {
      turnStart: {
        request: {
          threadId: conversationId,
          // Images ride in the request input exactly like the Desktop
          // composer's own sends ({type:"image", url:<data URL>}).
          input: input && input.length > 0 ? input : [{ type: "text", text, text_elements: [] }],
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
        },
        // Continue with the official task's model, permissions and workspace.
        context: { attachments: [], inheritThreadSettings: true },
      },
    };
  }

  /** Submit a phone turn into an OPEN thread via thread-follower-start-turn.
   * Reconnect IPC after sleep/wake, but never `open -g` the App. */
  async function submitTurn(
    conversationId: string,
    text: string,
    clientUserMessageId?: string,
    input?: CodexUserInput[],
    admitWrite?: () => boolean,
  ): Promise<any> {
    assertCodexDesktopControlEnabled(env);
    const checkAccount = deps.accountFollower?.guard(conversationId);
    await deps.ensureReady?.();
    await ensureFollowed(conversationId);
    checkAccount?.();
    return followerRequest(
      conversationId,
      "thread-follower-start-turn",
      turnParams(conversationId, text, clientUserMessageId, input),
      undefined,
      2,
      admitWrite,
    );
  }

  /** Steer the existing active turn through Desktop's dedicated operation.
   * Desktop rejects an idle task; this must never become a second new turn. */
  async function steerTurn(conversationId: string, text: string): Promise<any> {
    assertCodexDesktopControlEnabled(env);
    const checkAccount = deps.accountFollower?.guard(conversationId);
    await ensureFollowed(conversationId);
    checkAccount?.();
    return followerRequest(
      conversationId,
      "thread-follower-steer-turn",
      {
        input: [{ type: "text", text, text_elements: [] }],
        attachments: [],
        restoreMessage: {
          id: randomUUID(),
          text,
          context: {
            prompt: text,
            addedFiles: [],
            fileAttachments: [],
            ideContext: null,
            imageAttachments: [],
          },
          createdAt: Date.now(),
        },
      },
    );
  }

  /** Interrupt the running turn on an OPEN thread (the phone's stop button) via
   * thread-follower-interrupt-turn. */
  async function interruptTurn(
    conversationId: string,
    expectedTurnId?: string,
  ): Promise<unknown> {
    assertCodexDesktopControlEnabled(env);
    const current = currentObservation(conversationId);
    if (!expectedTurnId) throw new Error("missing_expected_turn_id");
    if (current.observationState !== "observing")
      throw new Error("observation_unavailable");
    if (
      current.turnId === expectedTurnId &&
      ["interrupted", "completed", "failed"].includes(current.status)
    )
      throw new Error(
        current.status === "interrupted"
          ? "turn_already_interrupted"
          : "turn_finished",
      );
    if (current.activeTurnId !== expectedTurnId)
      throw new Error("turn_mismatch");
    const result: unknown = await followerRequest(
      conversationId,
      "thread-follower-interrupt-turn",
      { mode: "user-stop", expectedTurnId },
      current.ownerId,
      4,
    );
    // Desktop returns ok:true with a null interruptedTurnId when its turn has
    // advanced since our snapshot. That is a definitive no-op, not acceptance.
    if (
      result !== null &&
      typeof result === "object" &&
      "interruptedTurnId" in result &&
      result.interruptedTurnId !== expectedTurnId
    ) {
      const latest = currentObservation(conversationId);
      if (latest.turnId === expectedTurnId) {
        if (latest.status === "interrupted") throw new Error("turn_already_interrupted");
        if (["completed", "failed"].includes(latest.status)) throw new Error("turn_finished");
      }
      throw new Error("turn_mismatch");
    }
    return result;
  }

  const emittedSettings = new Map<string, string>();
  function settingsFrames(id: string): TranslatedFrame[] {
    const settings = sessionSettings(id);
    const json = JSON.stringify(settings);
    if (emittedSettings.get(id) === json || (!settings && !emittedSettings.has(id))) return [];
    emittedSettings.set(id, json);
    return [{ type: "event", kind: "codex_settings", payload: { settingsJson: json } }];
  }
  // Goal truth exists only while a current snapshot is held. Lost observation
  // emits nothing, so phones keep the last known goal instead of clearing it.
  const emittedGoals = new Map<string, string>();
  const observedGoalRefs = new Map<string, [unknown, unknown]>();
  function desktopGoalState(conversationId: string): CodexGoalState | null {
    const state = currentState(conversationId)?.state.conversationState as Record<string, unknown> | undefined;
    if (!state || !Object.hasOwn(state, "threadGoal")) return null;
    const goal = parseCodexThreadGoal(state.threadGoal);
    if (state.threadGoal != null && !goal) return null;
    return { goal, completedGoal: parseCodexThreadGoal(state.completedThreadGoal), actionable: false, source: "desktop" };
  }
  function goalFrames(conversationId: string, force = false): TranslatedFrame[] {
    // Patches keep untouched objects, so unchanged references skip parsing.
    const state = currentState(conversationId)?.state.conversationState as Record<string, unknown> | undefined;
    const refs: [unknown, unknown] = [state?.threadGoal, state?.completedThreadGoal];
    const previous = observedGoalRefs.get(conversationId);
    if (!force && previous?.[0] === refs[0] && previous?.[1] === refs[1]) return [];
    observedGoalRefs.set(conversationId, refs);
    const goal = desktopGoalState(conversationId);
    if (!goal) return [];
    const json = JSON.stringify(goal);
    if (!force && emittedGoals.get(conversationId) === json) return [];
    emittedGoals.set(conversationId, json);
    return [codexGoalFrame(goal)];
  }
  const settingsScope = randomUUID();
  const unsupportedSettingsOwners = new Set<string>();
  const settingsVersions = new Map<string, { signature: string; revision: number }>();
  const settingsWrites = new Map<string, Promise<CodexSettingsResult>>();
  const settingsRequests = new Map<string, { intent: string; result: Promise<CodexSettingsResult> }>();
  function sessionSettings(conversationId: string): CodexSettingsSnapshot | null {
    const lease = currentState(conversationId);
    const state = lease?.state.conversationState;
    if (!lease || !state) return null;
    const selection = desktopModelSelection(state);
    if (!selection) return null;
    const signature = JSON.stringify([lease.connectionEpoch, lease.ownerId, selection]);
    const previous = settingsVersions.get(conversationId);
    const revision = previous?.signature === signature ? previous.revision : (previous?.revision ?? 0) + 1;
    settingsVersions.set(conversationId, { signature, revision });
    return { ...selection, revision: settingsRevision(settingsScope + conversationId, revision, selection),
      writable: !selfHostedProfileEnabled() && !selfHostedProfileEnabled(env) &&
        !unsupportedSettingsOwners.has(`${lease.connectionEpoch}:${lease.ownerId}`) };
  }
  async function performSettings(request: CodexSettingsRequest): Promise<CodexSettingsResult> {
    const id = request.sessionId;
    if (request.action !== "read" && (selfHostedProfileEnabled() || selfHostedProfileEnabled(env))) {
      return { status: "unavailable", settings: sessionSettings(id) };
    }
    try { await deps.ensureReady?.(); await observeBriefly(id); }
    catch { return { status: "unavailable", settings: null }; }
    const current = sessionSettings(id);
    if (!current) return { status: "unavailable", settings: null };
    if (request.action === "read") return { status: "current", settings: current };
    if (!current.writable) return { status: "unavailable", settings: current };
    const intent = parseSettingsIntent(request.intent);
    if (!intent) return { status: "invalid", settings: current };
    if (current.revision !== intent.expectedRevision) return { status: "conflict", settings: current };
    const lease = currentState(id)!;
    const patch: Record<string, unknown> = {};
    for (const key of ["model", "effort", "serviceTier"] as const) {
      if (intent.selection[key] !== current[key]) patch[key] = intent.selection[key];
    }
    if (!Object.keys(patch).length) return { status: "applied", settings: current };
    try {
      // Target the observed owner exactly once. No fallback/resume after uncertainty.
      assertCodexDesktopControlEnabled(env);
      deps.accountFollower?.guard(id)();
      const result = await deps.client.request("thread-follower-update-thread-settings", {
        conversationId: id, threadSettings: patch,
        condition: { ifModelEquals: lease.state.conversationState?.latestModel,
          ifEffortEquals: lease.state.conversationState?.latestReasoningEffort ?? null },
      }, lease.ownerId, 2);
      const applied = result?.result?.applied ?? result?.applied;
      if (applied === false) return { status: "conflict", settings: sessionSettings(id) };
      if (applied !== true) return { status: "unconfirmed", settings: sessionSettings(id) };
      // ACK is not readback. Wait only for the same owner's settings stream.
      const deadline = Date.now() + 2000;
      do {
        const nextLease = currentState(id);
        if (!nextLease || nextLease.ownerId !== lease.ownerId || nextLease.connectionEpoch !== lease.connectionEpoch)
          return { status: "unconfirmed", settings: null };
        const next = sessionSettings(id);
        if (next && Object.entries(patch).every(([key, value]) => next[key as keyof CodexSettingsSnapshot] === value))
          return { status: "applied", settings: next };
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      return { status: "unconfirmed", settings: sessionSettings(id) };
    } catch (error) {
      if (isDesktopOwnerGoneError(error)) {
        unsupportedSettingsOwners.add(`${lease.connectionEpoch}:${lease.ownerId}`);
        return { status: "unavailable", settings: sessionSettings(id) };
      }
      return { status: "unconfirmed", settings: sessionSettings(id) };
    }
  }
  function sessionSettingsRequest(request: CodexSettingsRequest): Promise<CodexSettingsResult> {
    if (request.action === "read") return (async () => { await settingsWrites.get(request.sessionId); return performSettings(request); })();
    const key = request.sessionId + ":" + request.requestId;
    const previous = settingsRequests.get(key);
    if (previous) return previous.intent === request.intent ? previous.result : Promise.resolve({ status: "invalid", settings: null });
    const pending = settingsWrites.get(request.sessionId);
    const result = (async () => { await pending; return performSettings(request); })();
    settingsWrites.set(request.sessionId, result);
    settingsRequests.set(key, { intent: request.intent, result });
    void result.finally(() => {
      if (settingsWrites.get(request.sessionId) === result) settingsWrites.delete(request.sessionId);
      if (settingsRequests.size > 256) settingsRequests.delete(settingsRequests.keys().next().value!);
    });
    return result;
  }

  function currentState(conversationId: string) {
    const lease = streamStates.get(conversationId);
    const owner =
      deps.client.ownerOf(conversationId) ??
      followedSidebarOwners.get(conversationId);
    return deps.client.isReady() &&
      lease?.connectionEpoch === deps.client.connectionEpoch() &&
      lease.ownerId === owner
      ? lease
      : undefined;
  }
  function currentObservation(conversationId: string) {
    const lease = currentState(conversationId);
    return observationProjection(lease?.state.conversationState ?? null, {
      generationId,
      connectionEpoch: deps.client.connectionEpoch(),
      ownerId: lease?.ownerId,
    }, sourceLocale);
  }
  function observerScope(conversationId: string, ownerId?: string): CodexScope {
    return {
      nextingAccountId: "bridge",
      sourceDeviceId: ownerId ?? "desktop",
      engine: "codex",
      codexAccountBinding: ownerId ?? "desktop",
      runtimeKind: "desktop",
      threadId: conversationId,
    };
  }

  /** `urgent` bypasses the delta throttle: request/control/lifecycle/settings
   * frames in the same update must not overtake the content they refer to. */
  function observerProjectionFrames(conversationId: string, urgent = false): TranslatedFrame[] {
    const lease = currentState(conversationId);
    // A targeted follow can precede the first snapshot. Use its discovered
    // owner so the opening and later snapshot have the same binding.
    const ownerId = lease?.ownerId ?? (deps.client.isReady()
      ? deps.client.ownerOf(conversationId) ?? followedSidebarOwners.get(conversationId)
      : undefined);
    const scope = observerScope(conversationId, ownerId);
    const frames: TranslatedFrame[] = [];
    const openingIdentity = JSON.stringify([generationId, ownerId ?? "desktop"]);
    if (openedObserverEpochs.get(conversationId) !== openingIdentity) {
      openedObserverEpochs.set(conversationId, openingIdentity);
      lastObserverSnapshots.delete(conversationId);
      frames.push({
        type: "event",
        kind: "codex_observation_opened",
        payload: {
          observationId: `${conversationId}:${generationId}`,
          scope,
          window: { windowId: "parent" },
          bridgeConnectionEpoch: deps.client.connectionEpoch(),
          projectionEpoch: generationId,
          streamEpoch: String(deps.client.connectionEpoch()),
          lease: { ttlMs: 30_000, evidence: "native-snapshot" },
        },
      });
    }
    const conversationState = lease?.state.conversationState ?? null;
    if (!conversationState) return frames;
    const previous = lastObserverSnapshots.get(conversationId);
    const requests = JSON.stringify(projectUnresolvedRequests(conversationState));
    if (previous && previous.projectionEpoch === generationId && !urgent &&
        requests === lastObserverRequests.get(conversationId)) {
      const waitMs = (lastObserverEmitAt.get(conversationId) ?? 0) + observerEmitIntervalMs - Date.now();
      if (waitMs > 0) {
        // Latest wins: the trailing flush projects whatever state is current then.
        if (!pendingObserverFlush.has(conversationId)) {
          const timer = setTimeout(() => flushObserverProjection(conversationId), waitMs);
          timer.unref?.();
          pendingObserverFlush.set(conversationId, timer);
        }
        return frames;
      }
    }
    const snapshot = projectSnapshot({
      state: conversationState,
      maxItems: CODEX_OBSERVER_CONTENT_ITEMS,
      scope,
      windowId: "parent",
      projectionEpoch: generationId,
      revision: lease?.state.revision ?? 0,
      identity: { ownerId, ownerGeneration: generationId },
      nowMs: Date.now(),
      leaseTtlMs: 30_000,
    });
    cancelObserverFlush(conversationId);
    if (!previous || previous.projectionEpoch !== snapshot.projectionEpoch) {
      noteObserverEmit(conversationId, snapshot, requests);
      frames.push({ type: "event", kind: "codex_snapshot", payload: snapshot });
      return frames;
    }
    const delta = projectDelta(previous, snapshot);
    if (delta) {
      // The receiver only knows revisions that we actually emitted. Advancing
      // the baseline on an invisible change makes the next delta unapplyable.
      noteObserverEmit(conversationId, snapshot, requests);
      frames.push({ type: "event", kind: "codex_delta", payload: delta });
    }
    return frames;
  }
  function noteObserverEmit(conversationId: string, snapshot: CodexSnapshot, requests: string): void {
    lastObserverSnapshots.set(conversationId, snapshot);
    lastObserverRequests.set(conversationId, requests);
    lastObserverEmitAt.set(conversationId, Date.now());
  }
  function flushObserverProjection(conversationId: string): void {
    pendingObserverFlush.delete(conversationId);
    const frames = changedObservationFrames(conversationId, true);
    if (!frames.length) return;
    const lease = currentState(conversationId);
    for (const cb of updateCbs) cb({ conversationId, ownerId: lease?.ownerId, frames, needsResync: !lease });
  }

  function lifecycleFrames(conversationId: string): TranslatedFrame[] {
    const lease = currentState(conversationId);
    const rollout = lease ? undefined : rolloutTurns.get(conversationId);
    if (rollout) {
      // Desktop's live state is unavailable; the rollout still proves whether
      // the phone-open thread is working. Desktop state replaces it on arrival.
      return [{ type: "event", kind: "codex_observation", payload: rolloutObservation({
        generationId, connectionEpoch: deps.client.connectionEpoch(),
      }, rollout) }];
    }
    return observationFrames(
      lease?.state.conversationState ?? null,
      conversationId,
      {
        generationId,
        connectionEpoch: deps.client.connectionEpoch(),
        ownerId: lease?.ownerId,
      },
      sourceLocale,
      CODEX_OBSERVER_CONTENT_ITEMS,
    );
  }
  function currentObservationFrames(conversationId: string) {
    return [...lifecycleFrames(conversationId), ...observerProjectionFrames(conversationId, true)];
  }
  function changedObservationFrames(conversationId: string, urgent = false) {
    const lifecycle = lifecycleFrames(conversationId).filter((frame) => {
      if (frame.type !== "event") return false;
      let signatures = lifecycleSignatures.get(conversationId);
      if (!signatures) {
        signatures = new Map();
        lifecycleSignatures.set(conversationId, signatures);
      }
      const key = `${frame.kind}:${String(frame.payload.id ?? "")}`;
      const signature = JSON.stringify(frame.payload);
      if (signatures.get(key) === signature) return false;
      signatures.set(key, signature);
      return true;
    });
    // Projection revisions already suppress unchanged state. A lifecycle
    // transition (e.g. turn completed) flushes the content it describes in
    // the same update, preserving the pre-throttle order.
    return [...lifecycle, ...observerProjectionFrames(conversationId, urgent || lifecycle.length > 0)];
  }
  function reemitObservation(conversationId: string): void {
    // A new subscriber/transport recovery may have missed the last delta.
    // Replay a bounded full baseline, never a delta against an unseen revision.
    forgetObserverBaseline(conversationId);
    const lease = currentState(conversationId);
    const frames = currentObservationFrames(conversationId);
    const settings = sessionSettings(conversationId);
    if (settings || emittedSettings.has(conversationId)) {
      const settingsJson = JSON.stringify(settings);
      emittedSettings.set(conversationId, settingsJson);
      frames.push({ type: "event", kind: "codex_settings", payload: { settingsJson } });
    }
    frames.push(...goalFrames(conversationId, true));
    if (lease?.state.conversationState) {
      frames.push(...desktopMessageUpserts(lease.state.conversationState, CODEX_OBSERVER_CONTENT_ITEMS));
      const current = currentObservation(conversationId);
      const confirming = currentConfirming(
        latestTurnReasoningSummaries(lease.state.conversationState),
      );
      if (confirming && current.activeTurnId)
        frames.push(reasoningSummaryFrame(confirming, true));
      const activity = deriveDesktopActivity(lease.state.conversationState);
      if (activity)
        frames.push(
          ...nextActivityFrame(
            null,
            activity,
            () =>
              currentObservation(conversationId).turnStartedAt ??
              new Date().toISOString(),
          ).frames,
        );
    }
    for (const cb of updateCbs)
      cb({
        conversationId,
        ownerId: lease?.ownerId,
        frames,
        needsResync: !lease,
      });
  }

  async function respondToAsyncQuestion(request: DesktopControlResponse): Promise<unknown> {
    const params = request.params;
    if (!isAsyncQuestionParams(params) || !request.controlRequestId) throw new Error("Invalid asynchronous Codex question");
    const lease = streamStates.get(request.conversationId);
    const currentOwner = deps.client.ownerOf(request.conversationId) ?? followedSidebarOwners.get(request.conversationId);
    if (currentOwner !== request.ownerId || lease?.ownerId !== request.ownerId || lease.connectionEpoch !== deps.client.connectionEpoch()) {
      throw new DesktopControlStaleOwnerError(request.conversationId, request.ownerId, currentOwner);
    }
    const openIds = new Set([...lease.state.openControlRequestIds, ...(panelQuestionIds.get(request.conversationId) ?? [])]);
    const current = panelAsyncQuestions(lease.state.conversationState, request.conversationId, id => openIds.has(id))
      .find(control => control.controlRequestId === request.controlRequestId);
    const outcome = asyncQuestionStore.get(request.controlRequestId);
    if (outcome === "sending" || outcome === "unconfirmed") throw new DesktopDispatchUnconfirmedError(request.conversationId);
    if (!current || current.params.turnId !== params.turnId || outcome) {
      throw new Error("This Codex question is no longer active");
    }
    const answers = request.response.answers;
    const skip = answers !== null && typeof answers === "object" && !Array.isArray(answers) && Object.keys(answers).length === 0;
    const text = skip ? null : asyncQuestionReply({ method: request.method, requestId: request.requestId, params: current.params }, request.response);
    if (!skip && text === null) throw new Error("Invalid asynchronous Codex answer");
    asyncQuestionStore.set(request.controlRequestId, skip ? "skipped" : "sending");
    if (text !== null) {
      try {
        // Like the Desktop panel, an answer steers whichever turn is running
        // (the question's own or a later one); once the thread is idle it is
        // sent as the next message. Desktop's steer never creates a turn.
        const latest = codexConversationTurns(lease.state.conversationState).at(-1);
        const latestTurnId = latest?.turnId ?? latest?.id;
        const runningTurnId = latest?.status === "inProgress" && typeof latestTurnId === "string" ? latestTurnId : null;
        const cwd = request.cwd ?? lease.state.conversationState?.cwd ?? "/";
        const result: unknown = runningTurnId
          ? await followerRequest(request.conversationId, "thread-follower-steer-turn", {
            input: [{ type: "text", text, text_elements: [] }],
            restoreMessage: {
              id: randomUUID(), text,
              context: { prompt: text, turnTrigger: "send_user_message_async_question",
                addedFiles: [], fileAttachments: [], ideContext: null, imageAttachments: [],
                commentAttachments: [], workspaceRoots: [cwd] },
              cwd, createdAt: Date.now(),
            },
          }, request.ownerId)
          : await followerRequest(request.conversationId, "thread-follower-start-turn",
            turnParams(request.conversationId, text), request.ownerId, 2);
        const resultRecord = result && typeof result === "object" ? result as Record<string, unknown> : null;
        if (runningTurnId && typeof resultRecord?.turnId === "string" && resultRecord.turnId !== runningTurnId) {
          throw new DesktopDispatchUnconfirmedError(request.conversationId);
        }
        asyncQuestionStore.set(request.controlRequestId, "answered");
      } catch (error) {
        if (error instanceof DesktopDispatchUnconfirmedError) asyncQuestionStore.set(request.controlRequestId, "unconfirmed");
        else asyncQuestionStore.reopen(request.controlRequestId);
        throw error;
      }
    }
    const update: ThreadUpdate = { conversationId: request.conversationId, ownerId: request.ownerId,
      needsResync: false, frames: [{ type: "control_cancel", controlRequestId: request.controlRequestId }] };
    for (const cb of updateCbs) cb(update);
    return { resultType: "success", localSkipped: skip };
  }

  async function respondToControl(request: DesktopControlResponse): Promise<any> {
    assertCodexDesktopControlEnabled(env);
    if (isAsyncQuestionParams(request.params)) return respondToAsyncQuestion(request);
    let followerMethod: string;
    let payload: Record<string, unknown>;
    switch (request.method) {
      case "item/commandExecution/requestApproval":
        followerMethod = "thread-follower-command-approval-decision";
        payload = request.response;
        break;
      case "item/fileChange/requestApproval":
        followerMethod = "thread-follower-file-approval-decision";
        payload = request.response;
        break;
      case "item/permissions/requestApproval":
        followerMethod =
          "thread-follower-permissions-request-approval-response";
        payload = { response: request.response };
        break;
      case "item/tool/requestUserInput":
        followerMethod = "thread-follower-submit-user-input";
        payload = { response: request.response };
        break;
      case "mcpServer/elicitation/request":
        followerMethod =
          "thread-follower-submit-mcp-server-elicitation-response";
        payload = { response: request.response };
        break;
    }
    return followerRequest(
      request.conversationId,
      followerMethod,
      { requestId: request.requestId, ...payload },
      request.ownerId,
    );
  }

  function waitForOwnerOrTimeout(
    conversationId: string,
    ms: number,
  ): Promise<"timeout" | "ready"> {
    if (deps.client.ownerOf(conversationId)) return Promise.resolve("ready");
    return new Promise((resolve) => {
      let done = false;
      const finish = (result: "timeout" | "ready") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(onBroadcast);
        resolve(result);
      };
      const onBroadcast = (id: string) => {
        if (id === conversationId && deps.client.ownerOf(conversationId)) {
          finish("ready");
        }
      };
      const timer = setTimeout(() => finish("timeout"), ms);
      waiters.add(onBroadcast);
    });
  }

  /** Open a not-open thread: peek / discover up to 3 times, first success wins. */
  async function openThread(conversationId: string): Promise<void> {
    assertCodexDesktopControlEnabled(env);
    try {
      await deps.ensureReady?.();
    } catch {
      throw new DesktopThreadNotOpenError(conversationId);
    }
    const owner = await resolveDesktopOwner({
      peek: () =>
        deps.client.ownerOf(conversationId) ??
        followedSidebarOwners.get(conversationId),
      discover: async () => {
        try {
          const discovered = await deps.client.request(
            "thread-owner-discovery",
            { hostId: "local", conversationId },
          );
          const ownerId =
            typeof discovered?.handledByClientId === "string"
              ? discovered.handledByClientId
              : undefined;
          if (ownerId) deps.client.noteOwner?.(conversationId, ownerId);
          return ownerId;
        } catch {
          return undefined;
        }
      },
      reopen: async () => {
        assertCodexDesktopControlEnabled(env);
        try {
          await Promise.resolve(
            deps.run("open", ["-g", `codex://threads/${conversationId}`]),
          );
        } catch {
          /* Deeplink miss is not fatal; later probes may still find an owner. */
        }
      },
      wait: (ms) =>
        deps.ownerResolveWait
          ? deps.ownerResolveWait(ms, conversationId)
          : waitForOwnerOrTimeout(conversationId, ms),
      attempts: CODEX_OWNER_RESOLVE_ATTEMPTS,
      gapsMs: ownerResolveGapsMs,
    });
    if (!owner) throw new DesktopThreadNotOpenError(conversationId);
  }

  /** Mint a brand-new empty Desktop thread, then wait for its conversationId.
   * The user turn is submitTurn after this returns — do not send it here. */
  async function createThread(cwd: string): Promise<string> {
    assertCodexDesktopControlEnabled(env);
    const before = new Set(observedThreadIds);
    // Register the new-id wait BEFORE firing anything (race-free).
    const wait = awaitBroadcast((id) => !before.has(id), newThreadTimeoutMs);
    try {
      await Promise.resolve(deps.run("open", [buildNewThreadUrl(cwd)]));
      sendTrigger({ env, runCtl: deps.runCtl });
      return await wait;
    } catch (err) {
      if (err instanceof Error && err.message === TIMEOUT_SENTINEL) {
        throw new DesktopNewThreadTimeoutError();
      }
      throw err;
    }
  }

  /** Best-effort: register an EXISTING (spawn-created) thread into the desktop's
   * sidebar by firing the `codex://threads/<id>` open deeplink. The desktop
   * resumes the thread from the shared rollout jsonl and inserts it into its own
   * `threads` table (the sidebar's data source) — this is the ONLY way a session
   * the bridge created via the spawned app-server can appear in the desktop GUI,
   * since the desktop app-server exposes no thread/start RPC to outsiders.
   * Fire-and-forget: never blocks the session, never throws, no ownership wait
   * (unlike `openThread`, which is for turn injection). Verified:
   * firing this deeplink registers a spawn-created session into the sidebar. */
  function registerInSidebar(conversationId: string): void {
    if (selfHostedProfileEnabled() || selfHostedProfileEnabled(env)) return;
    try {
      void Promise.resolve(
        deps.run("open", ["-g", `codex://threads/${conversationId}`]),
      ).catch(() => {
        /* async viewer registration failure cannot break the managed runner */
      });
    } catch {
      /* non-fatal — sidebar registration is a best-effort nicety */
    }
  }

  /** Subscribe to mapped streaming updates for every thread the desktop hosts. */
  function onThreadUpdate(cb: (u: ThreadUpdate) => void): () => void {
    updateCbs.add(cb);
    return () => updateCbs.delete(cb);
  }

  function onActivityChange(
    cb: (change: DesktopActivityChange) => void,
  ): () => void {
    activityCbs.add(cb);
    return () => activityCbs.delete(cb);
  }

  function onSidebarStateChange(
    cb: (change: DesktopSidebarStateChange) => void,
  ): () => void {
    sidebarStateCbs.add(cb);
    return () => sidebarStateCbs.delete(cb);
  }

  /** Ask the Desktop owner to stream conversationState. Codex App already has
   * this JSON locally; a passive IPC client only receives it after following. */
  // Desktop answers owner discovery for an unloaded thread only after 10s.
  // Share one in-flight declaration per thread instead of stacking another on
  // every snapshot.
  const followsInFlight = new Map<string, Promise<void>>();
  function ensureFollowed(conversationId: string): Promise<void> {
    const pending = followsInFlight.get(conversationId);
    if (pending) return pending;
    const next = declareFollow(conversationId).finally(() => {
      followsInFlight.delete(conversationId);
    });
    followsInFlight.set(conversationId, next);
    return next;
  }

  async function declareFollow(conversationId: string): Promise<void> {
    if (!deps.client.isReady()) return;
    let ownerId = deps.client.ownerOf(conversationId);
    if (!ownerId) {
      try {
        const discovered = await deps.client.request(
          "thread-owner-discovery",
          { hostId: "local", conversationId },
        );
        ownerId =
          typeof discovered?.handledByClientId === "string"
            ? discovered.handledByClientId
            : undefined;
      } catch {
        return;
      }
    }
    if (!ownerId || !deps.client.isReady()) return;
    if (followedSidebarOwners.get(conversationId) === ownerId) return;
    const previousOwner = followedSidebarOwners.get(conversationId);
    if (previousOwner && previousOwner !== ownerId) {
      try {
        deps.client.broadcast(
          "thread-stream-following-changed",
          { hostId: "local", conversationId, following: false },
          [previousOwner],
        );
      } catch {
        // Best effort: stale owners may disappear between discovery calls.
      }
      releaseStreamState(conversationId);
      clearActivity(conversationId);
      clearSidebarState(conversationId);
    }
    try {
      deps.client.broadcast(
        "thread-stream-following-changed",
        { hostId: "local", conversationId, following: true },
        [ownerId],
      );
      followedSidebarOwners.set(conversationId, ownerId);
      awaitingSnapshot.add(conversationId);
      followDeclaredAt.set(conversationId, Date.now());
    } catch {
      // IPC may close between discovery and declaration. The next snapshot
      // sweep retries after the runtime reconnects.
    }
  }

  function armFollowRetry(): void {
    if (followRetryTimer != null) return;
    if (stickyFollows.size === 0) return;
    followRetryTimer = setTimeout(() => {
      followRetryTimer = null;
      void retryStickyFollows();
    }, followRetryMs);
    followRetryTimer.unref?.();
  }

  function stopFollowRetry(): void {
    if (followRetryTimer == null) return;
    clearTimeout(followRetryTimer);
    followRetryTimer = null;
  }

  async function retryStickyFollows(): Promise<void> {
    if (stickyFollows.size === 0) {
      stopFollowRetry();
      return;
    }
    if (!deps.client.isReady()) {
      armFollowRetry();
      return;
    }
    // A recorded follow is not proof that Desktop is streaming to us. Phone-open
    // follows without state past the grace period are declared again.
    const now = Date.now();
    const missing = [...stickyFollows].filter((id) => {
      if (!followedSidebarOwners.has(id)) return true;
      if (currentState(id)) {
        const since = statelessFollows.get(id);
        if (since !== undefined) {
          statelessFollows.delete(id);
          deps.log?.(`[codex-desktop] follow state restored conv=${id.slice(0, 8)} after=${now - since}ms`);
        }
        return false;
      }
      if (now - (followDeclaredAt.get(id) ?? 0) < followStateGraceMs) return false;
      if (!statelessFollows.has(id)) {
        statelessFollows.set(id, followDeclaredAt.get(id) ?? now);
        deps.log?.(`[codex-desktop] follow has no state conv=${id.slice(0, 8)}; declaring again`);
      }
      followedSidebarOwners.delete(id);
      return true;
    });
    if (missing.length === 0) return;
    await Promise.all(missing.map((id) => ensureFollowed(id)));
    if ([...stickyFollows].some((id) => !followedSidebarOwners.has(id))) {
      armFollowRetry();
    }
  }

  async function followThread(conversationId: string): Promise<void> {
    resetForCurrentEpoch();
    stickyFollows.add(conversationId);
    refreshRolloutTurn(conversationId);
    reemitObservation(conversationId);
    await ensureFollowed(conversationId);
    if (!followedSidebarOwners.has(conversationId)) armFollowRetry();
  }

  async function observeBriefly(conversationId: string): Promise<void> {
    if (!stickyFollows.has(conversationId)) {
      const previous = transientFollows.get(conversationId);
      if (previous) clearTimeout(previous);
      const timer = setTimeout(() => {
        transientFollows.delete(conversationId);
        void syncSidebarFollows(lastSidebarFollowIds);
      }, 30_000);
      timer.unref?.();
      transientFollows.set(conversationId, timer);
    }
    resetForCurrentEpoch();
    if (currentState(conversationId)) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        updateCbs.delete(onUpdate);
        if (error) reject(error);
        else resolve();
      };
      const onUpdate = (update: ThreadUpdate) => {
        if (
          update.conversationId === conversationId &&
          currentState(conversationId)
        )
          finish();
      };
      const timer = setTimeout(
        () => finish(new Error("subagent_unavailable")),
        2_000,
      );
      updateCbs.add(onUpdate);
      void ensureFollowed(conversationId).catch(() =>
        finish(new Error("subagent_unavailable")),
      );
    });
  }

  async function unfollowThread(conversationId: string): Promise<void> {
    stickyFollows.delete(conversationId);
    awaitingSnapshot.delete(conversationId);
    statelessFollows.delete(conversationId);
    rolloutTurns.delete(conversationId);
    if (stickyFollows.size === 0) stopFollowRetry();
    await syncSidebarFollows(lastSidebarFollowIds);
  }

  /** Ask the Desktop owner to stream state only for sessions whose rollout
   * proves an active turn. A separate read-only app-server reports those rows
   * as `notLoaded`; this targeted follower declaration is what makes Desktop
   * send the authoritative runtime flags and unread state. Phone-open threads
   * stay followed even when that list still says idle/notLoaded. */
  async function syncSidebarFollows(conversationIds: string[]): Promise<void> {
    resetForCurrentEpoch();
    if (!deps.client.isReady()) return;
    lastSidebarFollowIds = conversationIds;
    const desired = new Set([...conversationIds, ...stickyFollows, ...transientFollows.keys()]);

    for (const [conversationId, ownerId] of followedSidebarOwners) {
      if (desired.has(conversationId)) continue;
      if (awaitingSnapshot.has(conversationId)) continue;
      const currentState = sidebarStates.get(conversationId);
      if (currentState?.value.status === "running") continue;
      if (currentState?.value.hasUnreadTurn === true) continue;
      if (
        currentState?.value.status === "idle" &&
        Date.now() - currentState.observedAtMs < SIDEBAR_IDLE_UNFOLLOW_GRACE_MS
      ) {
        continue;
      }
      try {
        deps.client.broadcast(
          "thread-stream-following-changed",
          { hostId: "local", conversationId, following: false },
          [ownerId],
        );
      } catch {
        // A reconnect already removed the old owner; local state still clears.
      }
      followedSidebarOwners.delete(conversationId);
      awaitingSnapshot.delete(conversationId);
      releaseStreamState(conversationId);
      clearActivity(conversationId);
      clearSidebarState(conversationId);
    }

    await Promise.all([...desired].map((id) => ensureFollowed(id)));
  }

  function activityFor(conversationId: string): "running" | "idle" | undefined {
    if (!deps.client.isReady()) return undefined;
    const current = activity.get(conversationId);
    if (!current) return undefined;
    if (current.connectionEpoch !== deps.client.connectionEpoch()) {
      activity.delete(conversationId);
      releaseStreamState(conversationId);
      return undefined;
    }
    const owner =
      deps.client.ownerOf(conversationId) ??
      followedSidebarOwners.get(conversationId);
    if (
      current.value === "idle" &&
      owner !== undefined &&
      current.ownerId !== owner
    ) {
      activity.delete(conversationId);
      return undefined;
    }
    // A following-stopped idle tombstone stays valid only while ownerless; an
    // explicit idle stream state remains valid while its exact owner is current.
    // Running activity is valid only while the exact owner that emitted it still
    // owns the thread.
    if (current.value === "running" && current.ownerId !== owner) {
      activity.delete(conversationId);
      return undefined;
    }
    return current.value;
  }

  function sidebarStateFor(
    conversationId: string,
  ): DesktopSidebarState | undefined {
    if (!deps.client.isReady()) return undefined;
    const current = sidebarStates.get(conversationId);
    if (!current) return undefined;
    if (current.connectionEpoch !== deps.client.connectionEpoch()) {
      sidebarStates.delete(conversationId);
      releaseStreamState(conversationId);
      return undefined;
    }
    const owner =
      deps.client.ownerOf(conversationId) ??
      followedSidebarOwners.get(conversationId);
    if (current.ownerId !== owner) {
      sidebarStates.delete(conversationId);
      return undefined;
    }
    return current.value;
  }

  function isAvailable(): boolean {
    return isDesktopAvailable({ existsSync, client: deps.client, socketPath });
  }

  function isThreadHosted(conversationId: string): boolean {
    return Boolean(deps.client.ownerOf(conversationId));
  }

  return {
    sessionSettingsRequest,
    submitTurn,
    submitTurnGuarded: submitTurn,
    steerTurn,
    interruptTurn,
    respondToControl,
    openThread,
    createThread,
    registerInSidebar,
    onThreadUpdate,
    currentObservation,
    reemitObservation,
    subagentActivitiesFor: (id: string) => subagentActivities(currentState(id)?.state.conversationState ?? null, id),
    refreshObservations: () => {
      resetForCurrentEpoch();
      for (const id of stickyFollows) {
        if (!currentState(id)) refreshRolloutTurn(id);
        const frames = changedObservationFrames(id);
        if (frames.length) for (const cb of updateCbs) cb({ conversationId: id, frames, needsResync: !currentState(id) });
      }
      void retryStickyFollows();
    },
    onActivityChange,
    activityFor,
    onSidebarStateChange,
    syncSidebarFollows,
    followThread,
    observeBriefly,
    unfollowThread,
    sidebarStateFor,
    isAvailable,
    isThreadHosted,
  };
}

export type DesktopDriver = ReturnType<typeof createDesktopDriver>;
