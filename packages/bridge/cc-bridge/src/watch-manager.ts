import { bridgeStateDir } from "./bridge-profile.js";
// Owns the set of transcript followers. UI interest and execution interest are
// deliberately separate: leaving Chat may stop the phone's SSE subscription,
// but a phone-dispatched turn must keep tailing until the engine finishes so
// its durable transcript append reaches cloud storage/APNs.

import os from "node:os";
import path from "node:path";
import {
  createCCSubagentWatcher,
  type CCSubagentTranscriptRequest,
  type CCSubagentWatcher,
  type CCSubagentWatcherEvent,
} from "./cc-subagent-watcher.js";
import type { ChildBinding } from "./cc-subagent-registry.js";
import { findSessionFile } from "./scanner.js";
import {
  createTranscriptFollower,
  type TranscriptFollower,
} from "./transcript-watcher.js";

const WATCH_TTL_MS = 10 * 60 * 1000; // phone keepalive re-watches every 4 min
const SWEEP_MS = 60 * 1000;
// Periodic truth watermark: re-send watch_ok{entryCount, periodic:true} for
// every live follower so the phone can detect "I'm behind" within ~30s even
// when the event pipe silently dropped frames (a 45s half-dead
// bridge WS once lost a turn's frames → phone stale for 24 min until manual pull).
const REANNOUNCE_MS = 30 * 1000;
const EXECUTION_TTL_MS = 24 * 60 * 60 * 1000;
const EXECUTION_RELEASE_DELAY_MS = 10 * 1000;
const CC_SUBAGENT_PARSER_REVISION = 1;
const OPAQUE_HANDLE_RE = /^[A-Za-z0-9_-]{22,128}$/;

function defaultSubagentManifestPath(binding: ChildBinding): string {
  if (!OPAQUE_HANDLE_RE.test(binding.childHandle)) {
    throw new Error("childHandle is malformed");
  }
  return path.join(bridgeStateDir(os.homedir()),
    "cc-subagent-generations",
    `${binding.childHandle}.json`,
  );
}

function sameWorkspaceRootIdentity(
  left: ChildBinding["workspaceRootIdentity"],
  right: ChildBinding["workspaceRootIdentity"],
): boolean {
  if (!left || !right) return left === right;
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function sameChildBinding(left: ChildBinding, right: ChildBinding): boolean {
  return (
    left.parentHandle === right.parentHandle &&
    left.childHandle === right.childHandle &&
    left.parentToolUseId === right.parentToolUseId &&
    left.agentId === right.agentId &&
    left.canonicalChildPath === right.canonicalChildPath &&
    left.childPathFingerprint === right.childPathFingerprint &&
    left.workspaceAuthority === right.workspaceAuthority &&
    sameWorkspaceRootIdentity(
      left.workspaceRootIdentity,
      right.workspaceRootIdentity,
    ) &&
    left.workspaceAuthorityState === right.workspaceAuthorityState
  );
}

export type WatchManager = {
  watch: (sessionId: string) => Promise<void>;
  unwatch: (sessionId: string) => void;
  /** Keep the canonical transcript follower alive independently of UI/SSE. */
  retainExecution: (sessionId: string) => Promise<void>;
  /** Release after a short settle window so the final jsonl write is observed. */
  releaseExecution: (sessionId: string) => void;
  /** Move an in-flight new-session lease from provisional to canonical id. */
  rekeyExecution: (oldSessionId: string, newSessionId: string) => Promise<void>;
  /** True while a follower is live for this session (turn-summary tailer uses
   * this to skip sessions whose appends already stream to the cloud). */
  has: (sessionId: string) => boolean;
  /** Sessions a phone currently has open (UI watches). */
  uiWatchedIds: () => string[];
  /** Start exactly one generation-aware watcher for an authoritative registry binding. */
  watchSubagent: (binding: ChildBinding) => Promise<void>;
  /** Force disk reconciliation for deterministic request/lifecycle callers. */
  pokeSubagent: (childHandle: string) => Promise<void>;
  /** Reconcile disk before serving a bounded child transcript page. */
  requestSubagentTranscript: (
    childHandle: string,
    request: CCSubagentTranscriptRequest,
  ) => Promise<CCSubagentWatcherEvent>;
  hasSubagent: (childHandle: string) => boolean;
  stopSubagent: (childHandle: string) => void;
  stopAll: () => void;
};

export function createWatchManager(
  send: (m: unknown) => boolean | void,
  deps?: {
    findFile?: (id: string) => Promise<string | null>;
    parse?: (lines: string[]) => import("./types.js").TranscriptEntry[];
    nativeFrames?: (lines: string[]) => Record<string, unknown>[];
    transform?: (
      entries: import("./types.js").TranscriptEntry[],
      sessionId: string,
      startIndex: number,
    ) => Promise<import("./types.js").TranscriptEntry[]>;
    log?: (line: string) => void;
    /** Test override for the periodic watch_ok re-announce interval. */
    reannounceMs?: number;
    /** Test override for the post-turn jsonl settle window. */
    executionReleaseDelayMs?: number;
    /** Test override for the orphaned-execution safety TTL. */
    executionTtlMs?: number;
    /**
     * Delay tearing down a jsonl follower after UI unwatch.
     * Cloud WS reconnect sends watch_stop then watch_start; stopping
     * immediately made the phone paper freeze while hop-2 stayed green.
     * Production default 15s; tests pass 0.
     */
    unwatchStopDelayMs?: number;
    /** Session-state frames sent on every UI watch (not periodic re-announce),
     * e.g. the model this session actually ran. */
    watchFrames?: (file: string) => Promise<Record<string, unknown>[]>;
    /** Test seam for lifecycle tests that must not depend on chokidar timing. */
    createFollower?: typeof createTranscriptFollower;
    /** Codex: snapshot size + count from the window index. */
    countEntries?: Parameters<typeof createTranscriptFollower>[0]["countEntries"];
    indexPersistDir?: string;
    /** CC-only child event seam; Task 4 can wrap these in its protected frames. */
    emitSubagent?: (event: CCSubagentWatcherEvent) => boolean | void;
    /** Durable path is keyed only by the registry-issued opaque child handle. */
    subagentManifestPath?: (binding: ChildBinding) => string;
    subagentParserRevision?: number;
    subagentBackstopMs?: number;
    createSubagentWatcher?: typeof createCCSubagentWatcher;
  },
): WatchManager {
  const findFile = deps?.findFile ?? findSessionFile;
  const log = deps?.log ?? (() => {});
  const executionTtlMs = deps?.executionTtlMs ?? EXECUTION_TTL_MS;
  const executionReleaseDelayMs =
    deps?.executionReleaseDelayMs ?? EXECUTION_RELEASE_DELAY_MS;
  const unwatchStopDelayMs = deps?.unwatchStopDelayMs ?? 15_000;
  const pendingUnwatchStops = new Map<string, NodeJS.Timeout>();
  const cancelPendingUnwatchStop = (sessionId: string) => {
    const timer = pendingUnwatchStops.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    pendingUnwatchStops.delete(sessionId);
  };
  const followers = new Map<
    string,
    { f: TranscriptFollower; lastTouch: number; file: string }
  >();
  const uiWatches = new Set<string>();
  const executionLeases = new Map<
    string,
    { expiresAt: number; releaseTimer?: NodeJS.Timeout }
  >();
  const starting = new Map<string, Promise<void>>();
  const subagents = new Map<
    string,
    { binding: ChildBinding; watcher: CCSubagentWatcher }
  >();
  type SubagentLane = {
    binding: ChildBinding;
    generation: number;
    start?: { generation: number; task: Promise<void> };
    queued?: { generation: number; task: Promise<void> };
  };
  const subagentLanes = new Map<string, SubagentLane>();

  const leaseIsActive = (sessionId: string, now = Date.now()) => {
    const lease = executionLeases.get(sessionId);
    return !!lease && lease.expiresAt > now;
  };

  const stopIfUnneeded = (sessionId: string) => {
    if (uiWatches.has(sessionId) || leaseIsActive(sessionId)) return;
    const w = followers.get(sessionId);
    if (w) {
      w.f.stop();
      followers.delete(sessionId);
      log(`watch stopped: ${sessionId.slice(0, 8)}`);
    }
  };

  const startFollower = (
    sessionId: string,
    notifyWatchFailure: boolean,
  ): Promise<void> => {
    const current = starting.get(sessionId);
    if (current) return current;
    let task!: Promise<void>;
    task = (async () => {
      if (followers.has(sessionId)) return;
      const file = await findFile(sessionId);
      if (!file) {
        if (notifyWatchFailure && uiWatches.has(sessionId)) {
          log(`watch failed (no file): ${sessionId.slice(0, 8)}`);
          send({
            type: "cc_event",
            sessionId,
            kind: "watch_failed",
            payload: { reason: "session_file_not_found" },
          });
        }
        return;
      }
      const f = (deps?.createFollower ?? createTranscriptFollower)({
        sessionId,
        file,
        emit: send,
        parse: deps?.parse,
        nativeFrames: deps?.nativeFrames,
        transform: deps?.transform,
        countEntries: deps?.countEntries,
        indexPersistDir: deps?.indexPersistDir,
      });
      await f.start();
      if (!uiWatches.has(sessionId) && !leaseIsActive(sessionId)) {
        f.stop();
        return;
      }
      followers.set(sessionId, { f, lastTouch: Date.now(), file });
      log(
        `watch started: ${sessionId.slice(0, 8)} (${f.entryCount()} entries)`,
      );
    })().finally(() => {
      if (starting.get(sessionId) === task) starting.delete(sessionId);
    });
    starting.set(sessionId, task);
    return task;
  };

  const retainExecution = async (sessionId: string): Promise<void> => {
    const previous = executionLeases.get(sessionId);
    if (previous?.releaseTimer) clearTimeout(previous.releaseTimer);
    executionLeases.set(sessionId, {
      expiresAt: Date.now() + executionTtlMs,
    });
    await startFollower(sessionId, false);
  };

  const cleanupSubagentLane = (
    childHandle: string,
    lane: SubagentLane,
  ): void => {
    if (
      subagentLanes.get(childHandle) === lane &&
      !lane.start &&
      !lane.queued
    ) {
      subagentLanes.delete(childHandle);
    }
  };

  const beginSubagentStart = (
    binding: ChildBinding,
    lane: SubagentLane,
    generation: number,
  ): Promise<void> => {
    let watcher: CCSubagentWatcher;
    try {
      watcher = (deps?.createSubagentWatcher ?? createCCSubagentWatcher)({
        childHandle: binding.childHandle,
        file: binding.canonicalChildPath,
        manifestPath:
          deps?.subagentManifestPath?.(binding) ??
          defaultSubagentManifestPath(binding),
        parserRevision:
          deps?.subagentParserRevision ?? CC_SUBAGENT_PARSER_REVISION,
        backstopMs: deps?.subagentBackstopMs,
        ...(binding.workspaceAuthority
          ? { workspaceAuthority: binding.workspaceAuthority }
          : {}),
        ...(binding.workspaceRootIdentity
          ? { workspaceRootIdentity: binding.workspaceRootIdentity }
          : {}),
        ...(binding.workspaceAuthorityState
          ? { workspaceAuthorityState: binding.workspaceAuthorityState }
          : {}),
        onError: (error) => {
          log(
            `subagent watch reconcile failed: ${binding.childHandle.slice(0, 8)} (${error.message})`,
          );
        },
        emit: (event) => {
          if (!deps?.emitSubagent) return false;
          return deps.emitSubagent(event) !== false;
        },
      });
    } catch (error) {
      cleanupSubagentLane(binding.childHandle, lane);
      return Promise.reject(error);
    }
    let task!: Promise<void>;
    task = (async () => {
      try {
        await watcher.start();
        if (
          subagentLanes.get(binding.childHandle) !== lane ||
          lane.generation !== generation
        ) {
          watcher.stop();
          return;
        }
        subagents.set(binding.childHandle, {
          binding: { ...binding },
          watcher,
        });
        log(`subagent watch started: ${binding.childHandle.slice(0, 8)}`);
      } catch (error) {
        watcher.stop();
        throw error;
      }
    })().finally(() => {
      if (lane.start?.task === task) lane.start = undefined;
      cleanupSubagentLane(binding.childHandle, lane);
    });
    lane.start = { generation, task };
    return task;
  };

  const queueSubagentStart = (
    binding: ChildBinding,
    lane: SubagentLane,
    blocker: Promise<void>,
  ): Promise<void> => {
    const generation = lane.generation + 1;
    lane.generation = generation;
    let task!: Promise<void>;
    task = (async () => {
      try {
        await blocker;
      } catch {
        // A failed or cancelled predecessor must not poison an explicit restart.
      }
      if (
        subagentLanes.get(binding.childHandle) !== lane ||
        lane.generation !== generation
      ) {
        return;
      }
      if (lane.queued?.task === task) lane.queued = undefined;
      return beginSubagentStart(binding, lane, generation);
    })().finally(() => {
      if (lane.queued?.task === task) lane.queued = undefined;
      cleanupSubagentLane(binding.childHandle, lane);
    });
    lane.queued = { generation, task };
    return task;
  };

  const watchSubagent = (binding: ChildBinding): Promise<void> => {
    const existing = subagents.get(binding.childHandle);
    if (existing) {
      if (!sameChildBinding(existing.binding, binding)) {
        throw new Error("subagent child binding changed");
      }
      return Promise.resolve();
    }

    let lane = subagentLanes.get(binding.childHandle);
    if (!lane) {
      lane = { binding: { ...binding }, generation: 0 };
      subagentLanes.set(binding.childHandle, lane);
    } else if (!sameChildBinding(lane.binding, binding)) {
      throw new Error("subagent child binding changed");
    }

    if (lane.start?.generation === lane.generation) return lane.start.task;
    if (lane.queued?.generation === lane.generation) return lane.queued.task;
    const blocker = lane.queued?.task ?? lane.start?.task;
    if (blocker) return queueSubagentStart(binding, lane, blocker);

    const generation = lane.generation + 1;
    lane.generation = generation;
    return beginSubagentStart(binding, lane, generation);
  };

  const activeSubagent = (childHandle: string): CCSubagentWatcher => {
    const active = subagents.get(childHandle);
    if (!active) throw new Error("unknown_child_handle");
    return active.watcher;
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, w] of followers) {
      if (uiWatches.has(id) && now - w.lastTouch > WATCH_TTL_MS) {
        uiWatches.delete(id);
      }
      stopIfUnneeded(id);
    }
    for (const [id, lease] of executionLeases) {
      if (lease.expiresAt > now) continue;
      if (lease.releaseTimer) clearTimeout(lease.releaseTimer);
      executionLeases.delete(id);
      stopIfUnneeded(id);
    }
  }, SWEEP_MS);
  sweep.unref?.();

  const ok = (sessionId: string, entryCount: number, periodic = false) =>
    send({
      type: "cc_event",
      sessionId,
      kind: "watch_ok",
      payload: { entryCount, ...(periodic ? { periodic: true } : {}) },
    });

  const announce = async (
    sessionId: string,
    watcher: { f: TranscriptFollower; lastTouch: number; file: string },
    periodic = false,
  ): Promise<void> => {
    try {
      const entryCount = await watcher.f.reconcileWatermark();
      if (!uiWatches.has(sessionId) || followers.get(sessionId) !== watcher) {
        return;
      }
      ok(sessionId, entryCount, periodic);
      if (!periodic && deps?.watchFrames) {
        for (const frame of await deps.watchFrames(watcher.file)) {
          send({ ...frame, sessionId });
        }
      }
    } catch (error) {
      log(
        `watch reconcile failed: ${sessionId.slice(0, 8)} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  };

  let reannounceRunning = false;
  const reannounce = setInterval(() => {
    if (reannounceRunning) return;
    reannounceRunning = true;
    void (async () => {
      try {
        for (const [id, watcher] of followers) {
          if (!uiWatches.has(id)) continue;
          await announce(id, watcher, true);
        }
      } finally {
        reannounceRunning = false;
      }
    })();
  }, deps?.reannounceMs ?? REANNOUNCE_MS);
  reannounce.unref?.();

  return {
    async watch(sessionId) {
      cancelPendingUnwatchStop(sessionId);
      uiWatches.add(sessionId);
      const existing = followers.get(sessionId);
      if (existing) {
        existing.lastTouch = Date.now();
        await announce(sessionId, existing);
        return;
      }
      await startFollower(sessionId, true);
      const started = followers.get(sessionId);
      if (started) await announce(sessionId, started);
    },
    retainExecution,
    releaseExecution(sessionId) {
      const lease = executionLeases.get(sessionId);
      if (!lease) return;
      if (lease.releaseTimer) clearTimeout(lease.releaseTimer);
      const releaseTimer = setTimeout(() => {
        const current = executionLeases.get(sessionId);
        if (!current || current.releaseTimer !== releaseTimer) return;
        executionLeases.delete(sessionId);
        stopIfUnneeded(sessionId);
      }, executionReleaseDelayMs);
      releaseTimer.unref?.();
      lease.releaseTimer = releaseTimer;
    },
    async rekeyExecution(oldSessionId, newSessionId) {
      if (oldSessionId === newSessionId) return;
      const oldLease = executionLeases.get(oldSessionId);
      if (!oldLease) return;
      if (oldLease.releaseTimer) clearTimeout(oldLease.releaseTimer);
      executionLeases.delete(oldSessionId);
      stopIfUnneeded(oldSessionId);
      await retainExecution(newSessionId);
    },
    has(sessionId) {
      return followers.has(sessionId);
    },
    uiWatchedIds: () => [...uiWatches],
    watchSubagent,
    async pokeSubagent(childHandle) {
      await activeSubagent(childHandle).poke();
    },
    async requestSubagentTranscript(childHandle, request) {
      const watcher = activeSubagent(childHandle);
      await watcher.poke();
      return watcher.requestTranscript(request);
    },
    hasSubagent(childHandle) {
      return subagents.has(childHandle);
    },
    stopSubagent(childHandle) {
      const active = subagents.get(childHandle);
      if (active) {
        active.watcher.stop();
        subagents.delete(childHandle);
        log(`subagent watch stopped: ${childHandle.slice(0, 8)}`);
      }
      const lane = subagentLanes.get(childHandle);
      if (!lane) return;
      lane.generation += 1;
      cleanupSubagentLane(childHandle, lane);
    },
    unwatch(sessionId) {
      uiWatches.delete(sessionId);
      if (unwatchStopDelayMs <= 0) {
        stopIfUnneeded(sessionId);
        return;
      }
      cancelPendingUnwatchStop(sessionId);
      const timer = setTimeout(() => {
        pendingUnwatchStops.delete(sessionId);
        stopIfUnneeded(sessionId);
      }, unwatchStopDelayMs);
      timer.unref?.();
      pendingUnwatchStops.set(sessionId, timer);
    },
    stopAll() {
      for (const timer of pendingUnwatchStops.values()) clearTimeout(timer);
      pendingUnwatchStops.clear();
      clearInterval(sweep);
      clearInterval(reannounce);
      for (const lease of executionLeases.values()) {
        if (lease.releaseTimer) clearTimeout(lease.releaseTimer);
      }
      executionLeases.clear();
      uiWatches.clear();
      for (const w of followers.values()) w.f.stop();
      followers.clear();
      for (const lane of subagentLanes.values()) lane.generation += 1;
      subagentLanes.clear();
      for (const active of subagents.values()) active.watcher.stop();
      subagents.clear();
    },
  };
}
