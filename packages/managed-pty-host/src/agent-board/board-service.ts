import { isDeepStrictEqual } from "node:util";
import {
  AGENT_BOARD_LIMITS,
  canGrantAccessProfile,
  isBoardCoordinatorHandle,
  isBoardHubTargetHandle,
  ManagedPtyError,
  validateBoardListScopesInput,
  validateBoardPostInput,
  validateBoardReadInput,
  validateBoardRegisterMemberInput,
  validateBoardStatusInput,
  validateBoardSyncSessionDirectoryInput,
  validateBoardWaitInput,
  type AgentOscState,
  type BoardEvent,
  type BoardHandoverSnapshot,
  type BoardLeadershipState,
  type BoardListScopesInput,
  type BoardListScopesResult,
  type BoardMemberRecord,
  type BoardMemberState,
  type BoardMemberTransport,
  type BoardPeerDescriptor,
  type BoardPeerRpcRequest,
  type BoardPeerRpcResponse,
  type BoardPostInput,
  type BoardPostResult,
  type BoardReadInput,
  type BoardReadResult,
  type BoardRegisterMemberInput,
  type BoardRegisterMemberResult,
  type BoardStatusInput,
  type BoardStatusResult,
  type BoardSyncSessionDirectoryInput,
  type BoardSyncSessionDirectoryResult,
  type BoardWaitInput,
  type BoardWaitResult,
} from "@nexting/managed-pty";
import {
  BoardStore,
  deriveBoardAccountHash,
  packBoardEventsWithinBudget,
  type LoadedBoardScope,
} from "./board-store.js";
import {
  isSessionArchivedInDirectory,
  normalizeCanonicalWorkspaceRoot,
} from "./session-discovery.js";

export interface BoardDeliveryContext {
  accountKey?: string;
  scopeId: string;
  member: BoardMemberRecord;
  events: BoardEvent[];
  latestSeq: number;
  doorbellText: string;
  /** Only sessions the user opened side by side wrote here: nobody who leads or owns this member. */
  fromSibling?: boolean;
}

export interface BoardDeliveryResult {
  delivered: boolean;
  error?: string;
}

export interface BoardSessionDeliverer {
  readonly transport: BoardMemberTransport;
  deliver(ctx: BoardDeliveryContext): Promise<BoardDeliveryResult>;
}

export interface BoardWriteFence {
  term: number;
  nodeId: string;
  prevTerm: number;
  leaderHandle?: string;
  leaderMemberId?: string;
}

export interface BoardHandoverTarget {
  accountKey?: string;
  toNodeId: string;
  toHandle?: string;
  toMemberId?: string;
  reason?: string;
  expectedTerm?: number;
  timeoutMs?: number;
}

export interface BoardLeadershipCoordinator {
  readonly nodeId: string;
  readonly clusterMode: boolean;
  start?(): void;
  dispose?(): void;
  assertLeaderWritable(
    scopeId: string,
    expectedTerm?: number,
    accountKey?: string,
  ): BoardWriteFence;
  replicateAndCommit(
    scopeId: string,
    opts?: { accountKey?: string; targetSeq?: number; timeoutMs?: number },
  ): Promise<{ committed: boolean; commitSeq: number; term: number }>;
  getLeadershipState(scopeId: string, accountKey?: string): BoardLeadershipState;
  listPeers(): BoardPeerDescriptor[];
  onMembersChanged?(scopeId: string, accountKey?: string): void;
  handover(scopeId: string, target: BoardHandoverTarget): Promise<BoardHandoverSnapshot>;
  stepDown(
    scopeId: string,
    opts?: { accountKey?: string; expectedTerm?: number; reason?: string },
  ): Promise<{ steppedDown: boolean; state: BoardLeadershipState }>;
  handlePeerRpc(request: BoardPeerRpcRequest): Promise<BoardPeerRpcResponse>;
}

export interface AgentBoardServiceOptions {
  stateDir: string;
  clock?: () => number;
  deliverers?: readonly BoardSessionDeliverer[];
  deliverToPty?: (
    ptyId: string,
    text: string,
    ctx: BoardDeliveryContext,
  ) => Promise<{ ok: boolean; error?: string }>;
  coordinator?: BoardLeadershipCoordinator;
  stallCheckIntervalMs?: number;
  stallThresholdMs?: number;
  nudgeSettleMs?: number;
  initialDeliverySettleMs?: number;
  maxResponseBytes?: number;
  /** Extra check before one top-level session may instruct another; `false` refuses. */
  canInstruct?: (authorPtyId: string | undefined, targetPtyId: string | undefined) => boolean;
}

interface ActiveWaiter {
  readonly scopeKey: string;
  readonly scopeId: string;
  readonly since: number;
  readonly handle: string;
  readonly mentionsOnly: boolean;
  readonly clientId?: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
  resolve: (result: BoardWaitResult) => void;
  reject: (err: Error) => void;
}

interface HumanInterventionState {
  active: boolean;
  at: number;
  lastPersistedAt?: number;
}

interface PendingNudgeTimer {
  readonly scopeKey: string;
  readonly handle: string;
  readonly deliveredSeq: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_STALL_CHECK_INTERVAL_MS = 30_000;
const DEFAULT_STALL_THRESHOLD_MS = 180_000;
const DEFAULT_NUDGE_SETTLE_MS = 4_000;
const HUMAN_INTERVENTION_PERSIST_THROTTLE_MS = 1_500;

function matchesWaiter(event: BoardEvent, handle: string, mentionsOnly: boolean): boolean {
  if (!mentionsOnly) return true;
  return event.to.includes(handle) || event.to.includes("all");
}

function sanitizeDoorbellText(summary: string): string {
  return summary.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
}

function formatDoorbell(
  scopeId: string,
  latest: BoardEvent,
  fromSeq: number,
  targetSeq: number,
): string {
  const cleanSummary = sanitizeDoorbellText(latest.summary);
  return `[board scope=${scopeId} seq=#${targetSeq} from=${latest.author.handle} kind=${latest.kind}] ${cleanSummary} (read board since #${fromSeq})`;
}

function formatNudgeDoorbell(scopeId: string, deliveredSeq: number): string {
  return `[board nudge scope=${scopeId} seq=#${deliveredSeq}] Turn ended without a board update for #${deliveredSeq}. Post your result or blocker to the board.`;
}

export class AgentBoardService {
  readonly store: BoardStore;

  private readonly clock: () => number;
  private readonly deliverers = new Map<BoardMemberTransport, BoardSessionDeliverer>();
  private readonly waitersByScope = new Map<string, Set<ActiveWaiter>>();
  private readonly humanIntervention = new Map<string, HumanInterventionState>();
  private readonly deliveryLocks = new Map<string, Promise<void>>();
  private readonly pendingNudges = new Map<string, PendingNudgeTimer>();
  private readonly pendingInitialDeliveries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly memberRegisteredAt = new Map<string, { clockMs: number; wallMs: number }>();
  private readonly autoDerivedHandles = new Set<string>();
  private readonly unfinalizedClusterPosts = new Map<string, Map<number, BoardEvent>>();
  private readonly stallCheckIntervalMs: number;
  private readonly stallThresholdMs: number;
  private readonly nudgeSettleMs: number;
  private readonly initialDeliverySettleMs: number;
  private coordinator?: BoardLeadershipCoordinator;
  private stallTimer?: ReturnType<typeof setInterval>;
  private disposed = false;

  private readonly canInstruct: AgentBoardServiceOptions["canInstruct"];

  constructor(options: AgentBoardServiceOptions) {
    this.canInstruct = options.canInstruct;
    this.clock = options.clock ?? (() => Date.now());
    this.store = new BoardStore({
      stateDir: options.stateDir,
      clock: this.clock,
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
    });
    this.coordinator = options.coordinator;
    this.stallCheckIntervalMs =
      options.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS;
    this.stallThresholdMs =
      options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
    this.nudgeSettleMs = options.nudgeSettleMs ?? DEFAULT_NUDGE_SETTLE_MS;
    this.initialDeliverySettleMs = Math.max(0, options.initialDeliverySettleMs ?? 0);

    if (options.deliverToPty) {
      const deliverToPty = options.deliverToPty;
      this.registerDeliverer({
        transport: "managed_pty",
        async deliver(ctx) {
          const ptyId = ctx.member.binding.ptyId;
          if (!ptyId) return { delivered: false, error: "missing_pty_id" };
          const res = await deliverToPty(ptyId, ctx.doorbellText, ctx);
          return {
            delivered: res.ok === true,
            ...(res.error ? { error: res.error } : {}),
          };
        },
      });
    }
    if (options.deliverers) {
      for (const deliverer of options.deliverers) {
        this.registerDeliverer(deliverer);
      }
    }
  }

  registerDeliverer(deliverer: BoardSessionDeliverer): void {
    this.deliverers.set(deliverer.transport, deliverer);
  }

  setCoordinator(coordinator: BoardLeadershipCoordinator | undefined): void {
    this.coordinator = coordinator;
  }

  getCoordinator(): BoardLeadershipCoordinator | undefined {
    return this.coordinator;
  }

  /**
   * Called by the distributed coordinator whenever a follower (or handover)
   * appends new committed/replicated entries, waking parked `board.wait` waiters immediately.
   */
  notifyReplicated(
    scopeId: string,
    events: readonly BoardEvent[],
    accountKey?: string,
  ): void {
    if (this.disposed || events.length === 0) return;
    const scope = this.store.loadScopeSync(accountKey, scopeId);
    const sk = this.scopeKey(accountKey, scopeId);
    for (const ev of events) {
      this.wakeMatchingWaiters(scope, sk, ev);
    }
  }

  start(): void {
    if (this.disposed || this.stallTimer || this.stallCheckIntervalMs <= 0) return;
    this.stallTimer = setInterval(() => {
      void this.detectStallsOnce().catch(() => {
        // Best-effort deterministic stall sweep
      });
    }, this.stallCheckIntervalMs);
    this.stallTimer.unref();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
    for (const pending of this.pendingNudges.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingNudges.clear();
    for (const timer of this.pendingInitialDeliveries.values()) {
      clearTimeout(timer);
    }
    this.pendingInitialDeliveries.clear();
    this.memberRegisteredAt.clear();
    this.unfinalizedClusterPosts.clear();
    for (const waiters of this.waitersByScope.values()) {
      for (const waiter of [...waiters]) {
        this.removeWaiter(waiter);
        waiter.reject(new ManagedPtyError("board_disposed", "Agent board service stopped"));
      }
    }
    this.waitersByScope.clear();
  }

  private scopeKey(accountKey: string | undefined, scopeId: string): string {
    return `${deriveBoardAccountHash(accountKey)}\0${scopeId}`;
  }

  private memberKey(scopeKey: string, handle: string): string {
    return `${scopeKey}\0${handle}`;
  }

  isHumanIntervened(accountKey: string | undefined, scopeId: string, handle: string): boolean {
    const key = this.memberKey(this.scopeKey(accountKey, scopeId), handle);
    return this.humanIntervention.get(key)?.active === true;
  }

  private isRecentlyHumanIntervened(scopeKey: string, handle: string, now: number): boolean {
    const state = this.humanIntervention.get(this.memberKey(scopeKey, handle));
    if (!state) return false;
    if (state.active) return true;
    return now - state.at < this.stallThresholdMs;
  }

  private hasActiveWaiter(scopeKey: string, handle: string): boolean {
    const waiters = this.waitersByScope.get(scopeKey);
    if (!waiters) return false;
    for (const w of waiters) {
      if (w.handle === handle) return true;
    }
    return false;
  }

  activeWaiterCount(scopeId?: string, accountKey?: string): number {
    if (scopeId) {
      return this.waitersByScope.get(this.scopeKey(accountKey, scopeId))?.size ?? 0;
    }
    let total = 0;
    for (const set of this.waitersByScope.values()) total += set.size;
    return total;
  }

  pendingNudgeCount(scopeId?: string, accountKey?: string): number {
    if (scopeId) {
      const sk = this.scopeKey(accountKey, scopeId);
      let total = 0;
      for (const pending of this.pendingNudges.values()) {
        if (pending.scopeKey === sk) total += 1;
      }
      return total;
    }
    return this.pendingNudges.size;
  }

  pendingInitialDeliveryCount(scopeId?: string, accountKey?: string): number {
    if (scopeId) {
      const prefix = `${this.scopeKey(accountKey, scopeId)}\0`;
      let total = 0;
      for (const key of this.pendingInitialDeliveries.keys()) {
        if (key.startsWith(prefix)) total += 1;
      }
      return total;
    }
    return this.pendingInitialDeliveries.size;
  }

  hasMemberForPty(scopeId: string, ptyId: string, accountKey?: string): boolean {
    try {
      const scope = this.store.loadScopeSync(accountKey, scopeId);
      return this.findMembersByPtyId(scope, ptyId).length > 0;
    } catch {
      return false;
    }
  }

  findPreferredHandleForPty(
    scopeId: string,
    ptyId: string,
    accountKey?: string,
  ): { handle: string; autoDerived: boolean } | null {
    try {
      const scope = this.store.loadScopeSync(accountKey, scopeId);
      const sk = this.scopeKey(accountKey, scopeId);
      const members = this.findMembersByPtyId(scope, ptyId);
      if (members.length === 0) return null;
      const logical = members.find((m) => !this.isLikelyAutoDerivedPtyHandle(sk, m, ptyId));
      if (logical) return { handle: logical.handle, autoDerived: false };
      return { handle: members[0]!.handle, autoDerived: true };
    } catch {
      return null;
    }
  }

  async registerMember(
    input: BoardRegisterMemberInput,
    internalOpts?: { autoDerived?: boolean; replacePlaceholderHandle?: string },
  ): Promise<BoardRegisterMemberResult> {
    const validated = validateBoardRegisterMemberInput(input);
    return this.store.withScopeLock(validated.accountKey, validated.scopeId, () => {
      const scopeBefore = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
      const sk = this.scopeKey(validated.accountKey, validated.scopeId);
      const boundPtyId = validated.binding.ptyId;

      // If an auto-derived daemon projection arrives for a PTY that already has an explicit
      // logical handle registered in this scope, update that logical member's binding/metadata
      // without recreating a duplicate placeholder or overwriting its state.
      if (internalOpts?.autoDerived && boundPtyId) {
        const existingLogical = this.findMembersByPtyId(scopeBefore, boundPtyId).find(
          (m) =>
            m.handle !== validated.handle &&
            !this.isLikelyAutoDerivedPtyHandle(sk, m, boundPtyId),
        );
        if (existingLogical) {
          const redirectedInput: BoardRegisterMemberInput = {
            ...validated,
            handle: existingLogical.handle,
            state: undefined,
          };
          const prevState = existingLogical.state;
          const res = this.store.upsertMember(redirectedInput);
          this.coordinator?.onMembersChanged?.(validated.scopeId, validated.accountKey);
          const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
          const liveMember = scope.members.get(res.member.handle);
          if (liveMember?.state === "idle_alive") {
            if (
              liveMember.pendingWakeSeq !== undefined &&
              liveMember.pendingWakeSeq > liveMember.cursors.lastDeliveredSeq &&
              !this.isHumanIntervened(validated.accountKey, validated.scopeId, liveMember.handle)
            ) {
              this.cancelPendingNudge(sk, liveMember.handle);
              void this.flushPendingDelivery(validated.accountKey, validated.scopeId, liveMember.handle);
            } else if (prevState === "working") {
              this.maybeScheduleSilentTurnNudge(scope, liveMember);
            }
          }
          return res;
        }
      }

      // When an explicit logical handle registers with a binding.ptyId, migrate and remove
      // any auto-derived placeholder member(s) sharing that ptyId so lifecycle hooks & counts stay clean.
      let inheritedState: BoardMemberState | undefined;
      let inheritedRegisteredAt: { clockMs: number; wallMs: number } | undefined;
      if (!internalOpts?.autoDerived && boundPtyId) {
        this.autoDerivedHandles.delete(this.memberKey(sk, validated.handle));
        const placeholders = this.findMembersByPtyId(scopeBefore, boundPtyId).filter(
          (m) =>
            m.handle !== validated.handle &&
            (m.handle === internalOpts?.replacePlaceholderHandle ||
              this.isLikelyAutoDerivedPtyHandle(sk, m, boundPtyId)),
        );
        for (const placeholder of placeholders) {
          if (
            !scopeBefore.members.has(validated.handle) &&
            validated.state === undefined &&
            inheritedState === undefined
          ) {
            inheritedState = placeholder.state;
          }
          const oldMk = this.memberKey(sk, placeholder.handle);
          const newMk = this.memberKey(sk, validated.handle);
          const oldRegAt = this.memberRegisteredAt.get(oldMk);
          if (oldRegAt && !inheritedRegisteredAt) {
            inheritedRegisteredAt = oldRegAt;
          }
          this.memberRegisteredAt.delete(oldMk);
          const oldHi = this.humanIntervention.get(oldMk);
          if (oldHi) {
            if (!this.humanIntervention.has(newMk)) {
              this.humanIntervention.set(newMk, { ...oldHi });
            }
            this.humanIntervention.delete(oldMk);
          }
          this.cancelPendingNudge(sk, placeholder.handle);
          this.cancelPendingInitialDelivery(sk, placeholder.handle);
          this.autoDerivedHandles.delete(oldMk);
          scopeBefore.stalledHandles.delete(placeholder.handle);
          scopeBefore.members.delete(placeholder.handle);
        }
      } else if (internalOpts?.autoDerived && !scopeBefore.members.has(validated.handle)) {
        this.autoDerivedHandles.add(this.memberKey(sk, validated.handle));
      }

      const prevMember = scopeBefore.members.get(validated.handle);
      const prevState = prevMember?.state;
      const targetMk = this.memberKey(sk, validated.handle);
      if (!prevMember) {
        this.memberRegisteredAt.set(
          targetMk,
          inheritedRegisteredAt ?? { clockMs: this.clock(), wallMs: Date.now() },
        );
      } else if (
        boundPtyId &&
        prevMember.binding.ptyId &&
        prevMember.binding.ptyId !== boundPtyId
      ) {
        this.memberRegisteredAt.set(targetMk, { clockMs: this.clock(), wallMs: Date.now() });
      }
      const effectiveInput: BoardRegisterMemberInput =
        validated.state === undefined && inheritedState !== undefined
          ? { ...validated, state: inheritedState }
          : validated;
      const res = this.store.upsertMember(effectiveInput);
      this.coordinator?.onMembersChanged?.(validated.scopeId, validated.accountKey);
      const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
      const liveMember = scope.members.get(res.member.handle);

      if (liveMember?.state === "idle_alive") {
        // If a member transitions back to idle_alive with a queued pendingWakeSeq, flush it.
        if (
          liveMember.pendingWakeSeq !== undefined &&
          liveMember.pendingWakeSeq > liveMember.cursors.lastDeliveredSeq &&
          !this.isHumanIntervened(validated.accountKey, validated.scopeId, liveMember.handle)
        ) {
          this.cancelPendingNudge(sk, liveMember.handle);
          void this.flushPendingDelivery(validated.accountKey, validated.scopeId, liveMember.handle);
        } else if (prevState === "working") {
          this.maybeScheduleSilentTurnNudge(scope, liveMember);
        }
      } else if (liveMember) {
        this.cancelPendingNudge(sk, liveMember.handle);
        this.cancelPendingInitialDelivery(sk, liveMember.handle);
      }
      return res;
    });
  }

  // A timed-out post may still commit in a later heartbeat or another post's round.
  // Consume the exact staged event once. A replacement at the same seq must never
  // trigger delivery of the abandoned entry.
  notifyCommitted(scopeId: string, events: readonly BoardEvent[], accountKey?: string): void {
    if (this.disposed || !events.length) return;
    const scope = this.store.loadScopeSync(accountKey, scopeId);
    const sk = this.scopeKey(accountKey, scopeId);
    const pending = this.unfinalizedClusterPosts.get(sk);
    const headSeq = this.visibleHead(scope);
    for (const ev of events) {
      if (ev.seq > headSeq) continue;
      const staged = pending?.get(ev.seq);
      pending?.delete(ev.seq);
      if (staged && isDeepStrictEqual(staged, ev)) {
        this.finalizeCommittedPost(scope, accountKey, ev);
      } else {
        this.wakeMatchingWaiters(scope, sk, ev);
      }
    }
    if (!pending?.size) this.unfinalizedClusterPosts.delete(sk);
  }

  private visibleHead(scope: { scopeId: string; headSeq: number; accountKey?: string }): number {
    if (!this.coordinator?.clusterMode) return scope.headSeq;
    const state = this.coordinator.getLeadershipState(scope.scopeId, scope.accountKey);
    return Math.min(scope.headSeq, state.commitSeq);
  }

  private assertCommitted(
    scope: LoadedBoardScope,
    event: BoardEvent,
    result: { committed: boolean; commitSeq: number; term: number },
    term: number,
  ): void {
    if (!result.committed || result.commitSeq < event.seq || this.visibleHead(scope) < event.seq) {
      throw new ManagedPtyError("quorum_unavailable", "Board event has not reached quorum");
    }
    const direct = scope.events[event.seq - 1];
    const live = direct?.seq === event.seq ? direct : scope.events.find((ev) => ev.seq === event.seq);
    if (result.term !== term || !isDeepStrictEqual(live, event)) {
      throw new ManagedPtyError("stale_term", "Board entry changed during replication");
    }
  }

  async post(
    input: BoardPostInput,
    internalOpts?: { advanceAuthorPostCursor?: boolean },
  ): Promise<BoardPostResult> {
    const validated = validateBoardPostInput(input);
    const coordinator = this.coordinator;
    const advanceAuthorPostCursor = internalOpts?.advanceAuthorPostCursor;

    // Standalone fast path (zero overhead when no coordinator & no persisted leader.json/expectedTerm)
    if (!coordinator) {
      return this.store.withScopeLock(validated.accountKey, validated.scopeId, () => {
        const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
        const persistedLeader = this.store.readLeaderState(
          validated.scopeId,
          validated.accountKey,
        );

        let electedLeaderHandle: string | undefined;
        let termFields: { term?: number; originNodeId?: string; prevTerm?: number } = {};

        if (validated.expectedTerm !== undefined || persistedLeader !== null) {
          const effectiveTerm = persistedLeader ? persistedLeader.currentTerm : 1;
          if (validated.expectedTerm !== undefined && validated.expectedTerm !== effectiveTerm) {
            throw new ManagedPtyError(
              "stale_term",
              `Expected term ${validated.expectedTerm} does not match current term ${effectiveTerm} for scope ${validated.scopeId}`,
            );
          }
          electedLeaderHandle = persistedLeader?.leaderHandle;
          if (persistedLeader !== null) {
            const { lastLogTerm } = this.store.getLastLogMeta(
              validated.scopeId,
              validated.accountKey,
            );
            termFields = {
              term: effectiveTerm,
              ...(persistedLeader.leaderNodeId
                ? { originNodeId: persistedLeader.leaderNodeId }
                : {}),
              prevTerm: lastLogTerm,
            };
          }
        }

        // Enforce structured `to` routing policy (NEVER regex-scan free text for `@`!).
        this.assertRoutingPolicy(scope, validated.author.handle, validated.to, electedLeaderHandle);

        const appended = this.store.appendEvent({
          accountKey: validated.accountKey,
          scopeId: validated.scopeId,
          author: validated.author,
          to: validated.to,
          kind: validated.kind,
          summary: validated.summary,
          body: validated.body,
          refs: validated.refs,
          idempotencyKey: validated.idempotencyKey,
          ...(advanceAuthorPostCursor !== undefined ? { advanceAuthorPostCursor } : {}),
          ...termFields,
        });

        if (appended.deduplicated) {
          return {
            event: appended.event,
            deduplicated: true,
            headSeq: appended.headSeq,
          };
        }

        if (persistedLeader !== null && appended.event.seq > persistedLeader.commitSeq) {
          this.store.writeLeaderState(
            validated.scopeId,
            {
              ...persistedLeader,
              commitSeq: appended.event.seq,
              updatedAt: this.clock(),
            },
            validated.accountKey,
          );
        }

        this.finalizeCommittedPost(scope, validated.accountKey, appended.event);

        return {
          event: appended.event,
          deduplicated: false,
          headSeq: appended.headSeq,
        };
      });
    }

    // Coordinated path: enforce leadership & term/lease fencing BEFORE appending.
    const staged = await this.store.withScopeLock(validated.accountKey, validated.scopeId, () => {
      const fence = coordinator.assertLeaderWritable(
        validated.scopeId,
        validated.expectedTerm,
        validated.accountKey,
      );
      const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
      const sk = this.scopeKey(validated.accountKey, validated.scopeId);

      this.assertRoutingPolicy(
        scope,
        validated.author.handle,
        validated.to,
        fence.leaderHandle,
      );

      const appended = this.store.appendEvent({
        accountKey: validated.accountKey,
        scopeId: validated.scopeId,
        author: validated.author,
        to: validated.to,
        kind: validated.kind,
        summary: validated.summary,
        body: validated.body,
        refs: validated.refs,
        idempotencyKey: validated.idempotencyKey,
        ...(advanceAuthorPostCursor !== undefined ? { advanceAuthorPostCursor } : {}),
        term: fence.term,
        originNodeId: fence.nodeId,
        prevTerm: fence.prevTerm,
      });

      const event = appended.event;
      const deduplicated = appended.deduplicated;
      if (!coordinator.clusterMode) {
        if (!deduplicated) this.finalizeCommittedPost(scope, validated.accountKey, event);
        return { event, deduplicated, headSeq: appended.headSeq, term: fence.term, replicate: !deduplicated };
      }

      const headSeq = this.visibleHead(scope);
      if (deduplicated && event.seq <= headSeq) {
        if (this.unfinalizedClusterPosts.get(sk)?.has(event.seq)) {
          this.notifyCommitted(scope.scopeId, [event], validated.accountKey);
        }
        return { event, deduplicated, headSeq, term: fence.term, replicate: false };
      }
      let pending = this.unfinalizedClusterPosts.get(sk);
      if (!pending) {
        pending = new Map();
        this.unfinalizedClusterPosts.set(sk, pending);
      }
      pending.set(event.seq, event);
      return { event, deduplicated, headSeq, term: fence.term, replicate: true };
    });

    const { event, deduplicated, headSeq } = staged;
    if (!staged.replicate) return { event, deduplicated, headSeq };

    // Never hold the scope lock over peer RPCs.
    const result = await coordinator.replicateAndCommit(validated.scopeId, {
      accountKey: validated.accountKey,
      targetSeq: event.seq,
    });
    if (!coordinator.clusterMode) return { event, deduplicated, headSeq };
    return this.store.withScopeLock(validated.accountKey, validated.scopeId, () => {
      const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
      this.assertCommitted(scope, event, result, staged.term);
      const sk = this.scopeKey(validated.accountKey, validated.scopeId);
      if (this.unfinalizedClusterPosts.get(sk)?.has(event.seq)) {
        coordinator.assertLeaderWritable(scope.scopeId, staged.term, validated.accountKey);
        this.notifyCommitted(scope.scopeId, [event], validated.accountKey);
      }
      return { event, deduplicated, headSeq: this.visibleHead(scope) };
    });
  }

  private finalizeCommittedPost(
    scope: LoadedBoardScope,
    accountKey: string | undefined,
    ev: BoardEvent,
  ): void {
    const sk = this.scopeKey(accountKey, scope.scopeId);

    // Author posted an event on the board -> cancel any pending silent-turn nudge for author.
    this.cancelPendingNudge(sk, ev.author.handle);

    // Track human intervention ONLY for the intervened subject (NEVER notification recipients `ev.to`!).
    if (ev.kind === "human_intervened") {
      const affectedHandles = new Set<string>();
      if (ev.author.ptyId) {
        for (const m of scope.members.values()) {
          if (m.binding.ptyId === ev.author.ptyId) affectedHandles.add(m.handle);
        }
      }
      if (ev.refs) {
        for (const ref of ev.refs) {
          if (ref.startsWith("member:")) {
            const refHandle = ref.slice("member:".length).trim();
            if (refHandle && scope.members.has(refHandle)) {
              affectedHandles.add(refHandle);
            }
          }
        }
      }
      if (
        ev.author.handle !== "user" &&
        ev.author.handle !== "system" &&
        scope.members.has(ev.author.handle)
      ) {
        affectedHandles.add(ev.author.handle);
      }
      for (const h of affectedHandles) {
        this.humanIntervention.set(this.memberKey(sk, h), {
          active: true,
          at: ev.ts,
          lastPersistedAt: ev.ts,
        });
        this.cancelPendingNudge(sk, h);
        scope.stalledHandles.delete(h);
      }
      if (affectedHandles.size > 0) {
        this.store.persistScopeState(scope, true);
      }
    }

    // 1. Immediately wake matching parked `board.wait` waiters (zero-token, zero PTY injection).
    const wokenHandles = this.wakeMatchingWaiters(scope, sk, ev);

    // 2. Schedule pluggable delivery for remaining explicit targets.
    this.routeDeliveryForEvent(scope, sk, ev, wokenHandles);
  }

  read(input: BoardReadInput): BoardReadResult {
    const validated = validateBoardReadInput(input);
    if (!this.coordinator?.clusterMode) return this.store.readEvents(validated);
    const { commitSeq } = this.coordinator.getLeadershipState(validated.scopeId, validated.accountKey);
    return this.store.readEvents({ ...validated, throughSeq: commitSeq });
  }

  /**
   * Race-free atomic wait: synchronously inspects `(since, headSeq]` BEFORE
   * parking an in-memory waiter so no concurrent event can slip between check and park.
   */
  wait(
    input: BoardWaitInput,
    opts?: { clientId?: string; signal?: AbortSignal },
  ): Promise<BoardWaitResult> {
    const validated = validateBoardWaitInput(input);
    const scope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
    const sk = this.scopeKey(validated.accountKey, validated.scopeId);

    // Synchronous check of (since, headSeq] BEFORE parking — zero race window!
    const headSeq = this.visibleHead(scope);
    const eventsAfter = scope.events.filter((ev) => ev.seq > validated.since && ev.seq <= headSeq);
    const matchedImmediately = eventsAfter.some((ev) =>
      matchesWaiter(ev, validated.handle, validated.mentionsOnly),
    );
    if (matchedImmediately) {
      const packed = packBoardEventsWithinBudget(eventsAfter, {
        maxCount: AGENT_BOARD_LIMITS.maxReadLimit,
        maxBytes: this.store.maxResponseBytes,
      });
      const maxReturnedSeq =
        packed.events.length > 0 ? packed.events[packed.events.length - 1]!.seq : validated.since;
      if (maxReturnedSeq > validated.since) {
        this.advanceMemberReadCursor(scope, validated.handle, maxReturnedSeq);
      }
      return Promise.resolve({
        scopeId: scope.scopeId,
        headSeq,
        woke: true,
        timedOut: false,
        events: packed.events,
        ...(packed.truncated ? { truncated: true } : {}),
      });
    }

    if (validated.timeoutMs === 0) {
      return Promise.resolve({
        scopeId: scope.scopeId,
        headSeq,
        woke: false,
        timedOut: true,
        events: [],
      });
    }

    if (opts?.signal?.aborted) {
      return Promise.reject(new ManagedPtyError("wait_aborted", "Board wait aborted"));
    }

    return new Promise<BoardWaitResult>((resolve, reject) => {
      let waiter!: ActiveWaiter;

      const timer = setTimeout(() => {
        this.removeWaiter(waiter);
        const latestScope = this.store.loadScopeSync(validated.accountKey, validated.scopeId);
        resolve({
          scopeId: latestScope.scopeId,
          headSeq: this.visibleHead(latestScope),
          woke: false,
          timedOut: true,
          events: [],
        });
      }, validated.timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (opts?.signal) {
        const onAbort = () => {
          this.removeWaiter(waiter);
          reject(new ManagedPtyError("wait_aborted", "Board wait aborted"));
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => opts.signal?.removeEventListener("abort", onAbort);
      }

      waiter = {
        scopeKey: sk,
        scopeId: scope.scopeId,
        since: validated.since,
        handle: validated.handle,
        mentionsOnly: validated.mentionsOnly,
        ...(opts?.clientId ? { clientId: opts.clientId } : {}),
        timer,
        cleanupAbort,
        resolve,
        reject,
      };

      let set = this.waitersByScope.get(sk);
      if (!set) {
        set = new Set();
        this.waitersByScope.set(sk, set);
      }
      set.add(waiter);
      // Member explicitly parked via board.wait -> suppress any pending silent-turn nudge or deferred initial delivery.
      this.cancelPendingNudge(sk, validated.handle);
      this.cancelPendingInitialDelivery(sk, validated.handle);
    });
  }

  cancelWaitersForClient(clientId: string): number {
    let cancelled = 0;
    for (const waiters of this.waitersByScope.values()) {
      for (const waiter of [...waiters]) {
        if (waiter.clientId === clientId) {
          this.removeWaiter(waiter);
          waiter.reject(new ManagedPtyError("wait_aborted", "Client disconnected"));
          cancelled += 1;
        }
      }
    }
    return cancelled;
  }

  status(input: BoardStatusInput): BoardStatusResult {
    const validated = validateBoardStatusInput(input);
    const result = this.store.getStatus(validated.accountKey, validated.scopeId);
    result.scope.headSeq = this.visibleHead({ ...result.scope, accountKey: validated.accountKey });
    return result;
  }

  async syncSessionDirectory(
    input: BoardSyncSessionDirectoryInput,
  ): Promise<BoardSyncSessionDirectoryResult> {
    const validated = validateBoardSyncSessionDirectoryInput(input);
    return this.store.withScopeLock(validated.accountKey, validated.scopeId, () =>
      this.store.syncSessionDirectory(validated),
    );
  }

  reconcileGhostManagedPtyMembers(
    accountKey: string | undefined,
    scopeId: string,
    isPtyRunning: (ptyId: string) => boolean,
  ): number {
    return this.store.reconcileGhostManagedPtyMembers(accountKey, scopeId, isPtyRunning);
  }

  reconcileGhostManagedPtyMembersAllAccounts(
    isPtyRunning: (ptyId: string) => boolean,
  ): number {
    return this.store.reconcileGhostManagedPtyMembersAllAccounts(isPtyRunning);
  }

  /** Returns recent board events authored by or targeting `handle` up to visible commit head. */
  getRecentEventsForMember(
    scopeId: string,
    handle: string,
    accountKey?: string,
  ): BoardEvent[] {
    const scope = this.store.loadScopeSync(accountKey, scopeId);
    const headSeq = this.visibleHead(scope);
    return scope.events.filter(
      (ev) =>
        ev.seq <= headSeq &&
        (ev.author.handle === handle || ev.to.includes(handle)),
    );
  }

  listScopes(input?: BoardListScopesInput): BoardListScopesResult {
    const validated = validateBoardListScopesInput(input);
    const index = this.store.listScopes(validated.accountKey);
    if (this.coordinator?.clusterMode) {
      for (const scope of index.scopes) {
        scope.headSeq = this.visibleHead({ ...scope, accountKey: validated.accountKey });
      }
    }
    return { index };
  }

  /**
   * Lifecycle hook invoked when a bound Managed PTY changes OSC state.
   * Transitions to `idle` / `done` clear human-intervention pause and flush any queued `pendingWakeSeq`.
   */
  async onPtyStateChanged(opts: {
    accountKey?: string;
    scopeId: string;
    ptyId: string;
    oscState: AgentOscState;
  }): Promise<void> {
    const handlesToFlush: string[] = [];

    await this.store.withScopeLock(opts.accountKey, opts.scopeId, () => {
      const scope = this.store.loadScopeSync(opts.accountKey, opts.scopeId);
      const members = this.findMembersByPtyId(scope, opts.ptyId);
      if (members.length === 0) return;

      const sk = this.scopeKey(opts.accountKey, opts.scopeId);
      const now = this.clock();

      for (const member of members) {
        const mk = this.memberKey(sk, member.handle);
        const prevState = member.state;
        const hiBefore = this.humanIntervention.get(mk);
        const wasHumanIntervened = hiBefore?.active === true;

        let nextState: BoardMemberState | undefined;
        if (opts.oscState === "working") {
          nextState = "working";
        } else if (opts.oscState === "idle" || opts.oscState === "done") {
          nextState = "idle_alive";
          if (hiBefore && hiBefore.active) {
            this.humanIntervention.set(mk, {
              active: false,
              at: hiBefore.at,
              lastPersistedAt: hiBefore.lastPersistedAt,
            });
          }
        } else if (opts.oscState === "blocked") {
          nextState = "blocked";
          scope.stalledHandles.delete(member.handle);
        }

        if (nextState) {
          member.state = nextState;
        }
        member.cursors.lastActivityAt = now;
        member.updatedAt = now;

        if (member.state === "idle_alive") {
          if (
            member.pendingWakeSeq !== undefined &&
            member.pendingWakeSeq > member.cursors.lastDeliveredSeq &&
            !this.isHumanIntervened(opts.accountKey, opts.scopeId, member.handle)
          ) {
            this.cancelPendingNudge(sk, member.handle);
            handlesToFlush.push(member.handle);
          } else if (prevState === "working" || prevState === "blocked") {
            this.maybeScheduleSilentTurnNudge(scope, member, { wasHumanIntervened });
          }
        } else if (nextState !== undefined) {
          this.cancelPendingNudge(sk, member.handle);
          this.cancelPendingInitialDelivery(sk, member.handle);
        }
      }

      scope.lastActivityAt = Math.max(scope.lastActivityAt, now);
      this.store.persistScopeState(scope, true);
    });

    for (const handle of handlesToFlush) {
      await this.flushPendingDelivery(opts.accountKey, opts.scopeId, handle);
    }
  }

  /**
   * Records direct human input/prompt on a member PTY: pauses auto-delivery
   * until next `idle`, suppresses stall alerts, and emits at most one
   * `human_intervened` event per active intervention window.
   */
  async recordHumanIntervened(opts: {
    accountKey?: string;
    scopeId: string;
    ptyId?: string;
    handle?: string;
    summary?: string;
    emitEvent?: boolean;
  }): Promise<boolean> {
    let shouldEmitForHandles: Array<{ handle: string; ptyId?: string }> = [];

    await this.store.withScopeLock(opts.accountKey, opts.scopeId, () => {
      const scope = this.store.loadScopeSync(opts.accountKey, opts.scopeId);
      const members = opts.handle
        ? (() => {
            const m = scope.members.get(opts.handle);
            return m ? [m] : [];
          })()
        : opts.ptyId
          ? this.findMembersByPtyId(scope, opts.ptyId)
          : [];
      if (members.length === 0) return;

      const sk = this.scopeKey(opts.accountKey, opts.scopeId);
      const now = this.clock();
      let shouldPersist = false;
      let shouldUpdateIndex = false;

      for (const member of members) {
        const mk = this.memberKey(sk, member.handle);
        const prev = this.humanIntervention.get(mk);
        const wasActive = prev?.active === true;
        const stalledRemoved = scope.stalledHandles.delete(member.handle);
        const throttleElapsed =
          !wasActive ||
          prev?.lastPersistedAt === undefined ||
          now - prev.lastPersistedAt >= HUMAN_INTERVENTION_PERSIST_THROTTLE_MS;

        this.cancelPendingNudge(sk, member.handle);
        this.cancelPendingInitialDelivery(sk, member.handle);
        member.cursors.lastActivityAt = now;
        member.updatedAt = now;

        if (!wasActive || stalledRemoved || throttleElapsed) {
          shouldPersist = true;
          if (!wasActive || stalledRemoved) {
            shouldUpdateIndex = true;
          }
          this.humanIntervention.set(mk, {
            active: true,
            at: now,
            lastPersistedAt: now,
          });
        } else {
          this.humanIntervention.set(mk, {
            active: true,
            at: now,
            lastPersistedAt: prev.lastPersistedAt,
          });
        }

        if (!wasActive && opts.emitEvent !== false) {
          shouldEmitForHandles.push({
            handle: member.handle,
            ...(member.binding.ptyId ? { ptyId: member.binding.ptyId } : {}),
          });
        }
      }

      if (shouldPersist) {
        this.store.persistScopeState(scope, shouldUpdateIndex);
      }
    });

    if (shouldEmitForHandles.length > 0) {
      const primary = shouldEmitForHandles[0]!;
      const allHandles = shouldEmitForHandles.map((m) => m.handle);
      await this.post({
        ...(opts.accountKey ? { accountKey: opts.accountKey } : {}),
        scopeId: opts.scopeId,
        author: {
          handle: "user",
          ...(primary.ptyId ? { ptyId: primary.ptyId } : {}),
        },
        to: ["next"],
        kind: "human_intervened",
        summary: opts.summary ?? `User intervened directly on ${allHandles.join(", ")}`,
        refs: allHandles.map((h) => `member:${h}`),
      });
      return true;
    }
    return false;
  }

  /** Lifecycle hook when a bound Managed PTY exits. Preserves `pendingWakeSeq` on retirement. */
  async onPtyExited(opts: {
    accountKey?: string;
    scopeId: string;
    ptyId: string;
    killed?: boolean;
    exitCode?: number | null;
    signal?: string | null;
    emitSystemFact?: boolean;
    /** Supplied by the daemon from its live parent record, never inferred from a handle. */
    directLeadPtyId?: string;
  }): Promise<void> {
    let exitedHandles: string[] = [];
    let notifyLead = false;

    await this.store.withScopeLock(opts.accountKey, opts.scopeId, () => {
      const scope = this.store.loadScopeSync(opts.accountKey, opts.scopeId);
      const members = this.findMembersByPtyId(scope, opts.ptyId);
      if (members.length === 0) return;

      const failure = Boolean(opts.signal) || (opts.exitCode != null && opts.exitCode !== 0);
      notifyLead = !opts.killed && failure && Boolean(opts.directLeadPtyId) &&
        scope.members.get("next")?.binding.ptyId === opts.directLeadPtyId;

      const sk = this.scopeKey(opts.accountKey, opts.scopeId);
      const now = this.clock();

      for (const member of members) {
        const mk = this.memberKey(sk, member.handle);
        const hi = this.humanIntervention.get(mk);
        if (hi && hi.active) {
          this.humanIntervention.set(mk, {
            active: false,
            at: hi.at,
            lastPersistedAt: hi.lastPersistedAt,
          });
        }
        member.state = opts.killed ? "killed" : "parked_retired";
        member.updatedAt = now;
        this.cancelPendingNudge(sk, member.handle);
        this.cancelPendingInitialDelivery(sk, member.handle);
        this.memberRegisteredAt.delete(mk);
        scope.stalledHandles.delete(member.handle);
        exitedHandles.push(member.handle);
      }

      scope.lastActivityAt = Math.max(scope.lastActivityAt, now);
      this.store.persistScopeState(scope, true);
    });

    if (exitedHandles.length > 0 && opts.emitSystemFact !== false) {
      const codeStr =
        opts.exitCode !== undefined && opts.exitCode !== null
          ? `exitCode=${opts.exitCode}`
          : opts.signal
            ? `signal=${opts.signal}`
            : "exited";
      await this.post({
        ...(opts.accountKey ? { accountKey: opts.accountKey } : {}),
        scopeId: opts.scopeId,
        author: { handle: "system", ptyId: opts.ptyId },
        to: notifyLead ? ["next"] : [],
        kind: "system_fact",
        summary: (notifyLead ? "Unexpected exit (expectation break): " : "") +
          `Managed PTY ${exitedHandles.join(", ")} exited (${codeStr})`,
      });
    }
  }

  /**
   * Zero-token deterministic stall detector.
   * Emits at most ONE deduplicated stall event per `(handle, lastDeliveredSeq)`
   * and updates `stalledHandles` in `scope-index.json`.
   */
  async detectStallsOnce(): Promise<BoardEvent[]> {
    const emitted: BoardEvent[] = [];
    const now = this.clock();

    for (const scope of this.store.getLoadedScopes()) {
      const sk = `${scope.accountHash}\0${scope.scopeId}`;
      const candidates: Array<{ handle: string; deliveredSeq: number }> = [];

      for (const member of scope.members.values()) {
        if (member.cursors.lastDeliveredSeq <= member.cursors.lastPostSeq) continue;
        if (member.state === "blocked" || member.state === "killed") continue;
        if (this.isRecentlyHumanIntervened(sk, member.handle, now)) continue;
        if (now - member.cursors.lastActivityAt < this.stallThresholdMs) continue;
        candidates.push({
          handle: member.handle,
          deliveredSeq: member.cursors.lastDeliveredSeq,
        });
      }

      for (const candidate of candidates) {
        const idempotencyKey = `stall:${candidate.handle}:${candidate.deliveredSeq}`;
        const res = await this.post({
          ...(scope.accountKey ? { accountKey: scope.accountKey } : {}),
          scopeId: scope.scopeId,
          author: { handle: "system" },
          to: ["next"],
          kind: "stall",
          summary: `Member ${candidate.handle} stalled after #${candidate.deliveredSeq}`,
          refs: [`#${candidate.deliveredSeq}`],
          idempotencyKey,
        });

        await this.store.withScopeLock(scope.accountKey, scope.scopeId, () => {
          const latest = this.store.loadScopeSync(scope.accountKey, scope.scopeId);
          const currentMember = latest.members.get(candidate.handle);
          if (
            currentMember &&
            currentMember.cursors.lastDeliveredSeq > currentMember.cursors.lastPostSeq &&
            currentMember.state !== "blocked" &&
            currentMember.state !== "killed" &&
            !latest.stalledHandles.has(candidate.handle)
          ) {
            latest.stalledHandles.add(candidate.handle);
            this.store.persistScopeState(latest, true);
          }
        });

        if (!res.deduplicated) {
          emitted.push(res.event);
        }
      }
    }

    return emitted;
  }

  /** Flushes queued `pendingWakeSeq` for a specific member if idle and not human-intervened. */
  async flushPendingDelivery(
    accountKey: string | undefined,
    scopeId: string,
    handle: string,
  ): Promise<boolean> {
    const sk = this.scopeKey(accountKey, scopeId);
    const lockKey = this.memberKey(sk, handle);

    while (this.deliveryLocks.has(lockKey)) {
      await this.deliveryLocks.get(lockKey);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deliveryLocks.set(lockKey, gate);

    let deliveredAny = false;
    try {
      while (!this.disposed) {
        const scope = this.store.loadScopeSync(accountKey, scopeId);
        const member = scope.members.get(handle);
        if (!member) break;
        if (member.state !== "idle_alive") break;
        if (this.isHumanIntervened(accountKey, scopeId, handle)) break;
        if (this.hasActiveWaiter(sk, handle)) break;

        const targetSeq = member.pendingWakeSeq ?? 0;
        if (targetSeq > this.visibleHead(scope)) break;
        if (targetSeq <= member.cursors.lastDeliveredSeq) {
          if (member.pendingWakeSeq !== undefined) {
            await this.store.withScopeLock(accountKey, scopeId, () => {
              const cur = this.store.loadScopeSync(accountKey, scopeId).members.get(handle);
              if (cur && (cur.pendingWakeSeq ?? 0) <= cur.cursors.lastDeliveredSeq) {
                cur.pendingWakeSeq = undefined;
                this.store.persistScopeState(scope, false);
              }
            });
          }
          break;
        }

        const deliverer = this.deliverers.get(member.binding.transport);
        if (!deliverer) break;
        if (member.binding.transport === "managed_pty" && !member.binding.ptyId) break;

        const fromSeq = member.cursors.lastDeliveredSeq;
        if (
          fromSeq === 0 &&
          member.binding.transport === "managed_pty" &&
          this.initialDeliverySettleMs > 0
        ) {
          const reg = this.memberRegisteredAt.get(lockKey);
          const elapsed = reg
            ? Math.max(this.clock() - reg.clockMs, Date.now() - reg.wallMs)
            : this.clock() - member.updatedAt;
          const remaining = this.initialDeliverySettleMs - elapsed;
          if (remaining > 0) {
            this.schedulePendingInitialDelivery(accountKey, scopeId, handle, remaining);
            break;
          }
        }

        const events = scope.events.filter(
          (ev) => ev.seq > fromSeq && ev.seq <= targetSeq,
        );
        const latestEvent =
          events.findLast((ev) => ev.seq === targetSeq) ??
          events[events.length - 1];
        if (!latestEvent) break;

        const doorbellText = formatDoorbell(scope.scopeId, latestEvent, fromSeq, targetSeq);
        let result: BoardDeliveryResult;
        try {
          result = await deliverer.deliver({
            ...(accountKey ? { accountKey } : {}),
            scopeId: scope.scopeId,
            member: {
              ...member,
              binding: { ...member.binding },
              cursors: { ...member.cursors },
            },
            events,
            latestSeq: targetSeq,
            doorbellText,
            fromSibling: events
              .filter((ev) => ev.kind !== "nudge" && matchesWaiter(ev, member.handle, true))
              .every((ev) => this.isSiblingRoute(scope, ev.author.handle, member.handle)),
          });
        } catch {
          result = { delivered: false, error: "delivery_threw" };
        }

        if (!result.delivered) {
          break;
        }

        deliveredAny = true;
        // Advance lastDeliveredSeq ONLY after confirmed submit ACK!
        await this.store.withScopeLock(accountKey, scopeId, () => {
          const latestScope = this.store.loadScopeSync(accountKey, scopeId);
          const cur = latestScope.members.get(handle);
          if (!cur) return;
          const now = this.clock();
          this.cancelPendingInitialDelivery(sk, handle);
          if (targetSeq > cur.cursors.lastDeliveredSeq) {
            this.cancelPendingNudge(sk, handle);
          }
          cur.cursors.lastDeliveredSeq = Math.max(cur.cursors.lastDeliveredSeq, targetSeq);
          cur.cursors.lastActivityAt = now;
          cur.updatedAt = now;
          if (cur.pendingWakeSeq !== undefined && cur.pendingWakeSeq <= targetSeq) {
            cur.pendingWakeSeq = undefined;
          }
          this.store.persistScopeState(latestScope, false);
          // Safety net for Managed PTY TUIs that swallow an initial/idle doorbell
          // without ever transitioning to `working`. Cancelled immediately if the
          // agent enters `working`, posts, blocks, waits, or receives human input.
          if (cur.binding.transport === "managed_pty") {
            this.maybeScheduleSilentTurnNudge(latestScope, cur);
          }
        });
      }
    } finally {
      if (this.deliveryLocks.get(lockKey) === gate) {
        this.deliveryLocks.delete(lockKey);
      }
      release();
    }

    return deliveredAny;
  }

  private isOwnedDescendantHandle(
    scope: LoadedBoardScope,
    targetHandle: string,
    ownerHandle: string,
  ): boolean {
    const visited = new Set<string>([targetHandle]);
    let current = scope.members.get(targetHandle)?.ownerHandle;
    while (current) {
      if (current === ownerHandle) return true;
      if (visited.has(current)) return false;
      visited.add(current);
      current = scope.members.get(current)?.ownerHandle;
    }
    return false;
  }

  private isHierarchyRoute(
    scope: LoadedBoardScope,
    authorHandle: string,
    target: string,
    electedLeaderHandle?: string,
  ): boolean {
    if (isBoardCoordinatorHandle(authorHandle) || isBoardHubTargetHandle(target)) return true;
    if (
      electedLeaderHandle !== undefined &&
      (authorHandle === electedLeaderHandle || target === electedLeaderHandle)
    ) {
      return true;
    }
    return (
      scope.members.get(authorHandle)?.ownerHandle === target ||
      this.isOwnedDescendantHandle(scope, target, authorHandle)
    );
  }

  /** Neither side leads or owns the other: two sessions the user opened side by side. */
  isSiblingRoute(scope: LoadedBoardScope, authorHandle: string, target: string): boolean {
    if (authorHandle === target) return false;
    const leader = this.coordinator
      ? this.coordinator.getLeadershipState(scope.scopeId, scope.accountKey)
      : this.store.readLeaderState(scope.scopeId, scope.accountKey);
    return !this.isHierarchyRoute(scope, authorHandle, target, leader?.leaderHandle);
  }

  private isTopLevelSameWorkspaceSibling(
    scope: LoadedBoardScope,
    authorHandle: string,
    targetHandle: string,
  ): boolean {
    if (targetHandle === "all" || targetHandle === authorHandle) return false;
    const authorMember = scope.members.get(authorHandle);
    const targetMember = scope.members.get(targetHandle);
    if (!authorMember || !targetMember) return false;
    if (targetMember.state === "killed") return false;
    // Only non-read_only top_level_user members may route directly to top_level_user siblings.
    if (
      authorMember.ownerHandle ||
      authorMember.sessionKind === "subagent" ||
      authorMember.accessProfile === "read_only"
    ) {
      return false;
    }
    if (targetMember.ownerHandle || targetMember.sessionKind === "subagent") {
      return false;
    }
    const authorProfile = authorMember.accessProfile ?? "workspace_write";
    const targetProfile = targetMember.accessProfile ?? "workspace_write";
    if (!canGrantAccessProfile(authorProfile, targetProfile)) {
      return false;
    }
    if (this.canInstruct?.(authorMember.binding.ptyId, targetMember.binding.ptyId) === false) {
      return false;
    }
    const authorWs = normalizeCanonicalWorkspaceRoot(authorMember.workspaceRoot);
    const targetWs = normalizeCanonicalWorkspaceRoot(targetMember.workspaceRoot);
    if (!authorWs || !targetWs || authorWs !== targetWs) {
      return false;
    }
    if (
      isSessionArchivedInDirectory(scope.sessionDirectory, {
        handle: targetMember.handle,
        ptyId: targetMember.binding.ptyId,
        conversationId: targetMember.conversationId,
        engine: targetMember.binding.engine,
        nativeSessionId: targetMember.binding.nativeSessionId,
        workspaceRoot: targetWs,
        isSubagent: false,
      })
    ) {
      return false;
    }
    return true;
  }

  private assertRoutingPolicy(
    scope: LoadedBoardScope,
    authorHandle: string,
    to: readonly string[],
    electedLeaderHandle?: string,
  ): void {
    if (scope.routingPolicy === "peer_mesh") return;
    for (const target of to) {
      const allowed =
        this.isHierarchyRoute(scope, authorHandle, target, electedLeaderHandle) ||
        this.isTopLevelSameWorkspaceSibling(scope, authorHandle, target);
      if (!allowed) {
        throw new ManagedPtyError(
          "board_routing_policy_denied",
          `Routing policy "${scope.routingPolicy}" denies "${authorHandle}" posting to "${target}"`,
        );
      }
    }
  }

  private wakeMatchingWaiters(
    scope: LoadedBoardScope,
    scopeKey: string,
    event: BoardEvent,
  ): Map<string, number> {
    const wokenHandles = new Map<string, number>();
    const waiters = this.waitersByScope.get(scopeKey);
    if (!waiters || waiters.size === 0) return wokenHandles;
    const headSeq = this.visibleHead(scope);
    if (event.seq > headSeq) return wokenHandles;

    for (const waiter of [...waiters]) {
      if (event.seq <= waiter.since) continue;
      if (!matchesWaiter(event, waiter.handle, waiter.mentionsOnly)) continue;

      this.removeWaiter(waiter);

      const rawEventsAfter = scope.events.filter((ev) => ev.seq > waiter.since && ev.seq <= headSeq);
      const packed = packBoardEventsWithinBudget(rawEventsAfter, {
        maxCount: AGENT_BOARD_LIMITS.maxReadLimit,
        maxBytes: this.store.maxResponseBytes,
      });
      const maxReturnedSeq =
        packed.events.length > 0 ? packed.events[packed.events.length - 1]!.seq : waiter.since;
      if (maxReturnedSeq > waiter.since) {
        this.advanceMemberReadCursor(scope, waiter.handle, maxReturnedSeq);
      }
      wokenHandles.set(
        waiter.handle,
        Math.max(wokenHandles.get(waiter.handle) ?? 0, maxReturnedSeq),
      );

      waiter.resolve({
        scopeId: scope.scopeId,
        headSeq,
        woke: true,
        timedOut: false,
        events: packed.events,
        ...(packed.truncated ? { truncated: true } : {}),
      });
    }

    return wokenHandles;
  }

  private routeDeliveryForEvent(
    scope: LoadedBoardScope,
    scopeKey: string,
    event: BoardEvent,
    wokenHandles: ReadonlyMap<string, number>,
  ): void {
    if (event.to.length === 0) return;
    // Nudge events are delivered directly once by fireSilentTurnNudge and MUST NOT
    // advance lastDeliveredSeq, reset lastActivityAt, or re-enter normal wake routing.
    if (event.kind === "nudge") return;

    const isMetaKind =
      event.kind === "system_fact" ||
      event.kind === "human_intervened" ||
      event.kind === "stall";

    const targets: BoardMemberRecord[] = [];
    if (!isMetaKind && event.to.includes("all")) {
      for (const member of scope.members.values()) {
        if (member.handle === event.author.handle || member.state === "killed") continue;
        targets.push(member);
      }
    } else {
      for (const targetHandle of event.to) {
        if (targetHandle === "all" || targetHandle === event.author.handle) continue;
        const member = scope.members.get(targetHandle);
        if (!member || member.state === "killed") continue;
        if (isMetaKind && !this.deliverers.has(member.binding.transport)) continue;
        // Never queue a self-echo doorbell onto a member for its own human_intervened event.
        if (
          event.kind === "human_intervened" &&
          (Boolean(event.author.ptyId && member.binding.ptyId === event.author.ptyId) ||
            this.isHumanIntervened(scope.accountKey, scope.scopeId, member.handle))
        ) {
          continue;
        }
        targets.push(member);
      }
    }

    if (targets.length === 0) return;

    let mutated = false;
    const handlesToFlush: string[] = [];

    for (const member of targets) {
      const wokenMaxSeq = wokenHandles.get(member.handle);
      if (wokenMaxSeq !== undefined) {
        // Already woken via active `board.wait`: mark delivered up to max returned seq, skip PTY injection!
        const deliveredUpTo = Math.min(event.seq, wokenMaxSeq);
        if (member.cursors.lastDeliveredSeq < deliveredUpTo) {
          this.cancelPendingNudge(scopeKey, member.handle);
          member.cursors.lastDeliveredSeq = deliveredUpTo;
          member.cursors.lastActivityAt = this.clock();
          member.updatedAt = member.cursors.lastActivityAt;
          mutated = true;
        }
        continue;
      }

      if (!this.deliverers.has(member.binding.transport)) continue;
      if (member.binding.transport === "managed_pty" && !member.binding.ptyId) continue;

      if (event.seq > member.cursors.lastDeliveredSeq) {
        this.cancelPendingNudge(scopeKey, member.handle);
      }
      member.pendingWakeSeq = Math.max(member.pendingWakeSeq ?? 0, event.seq);
      member.updatedAt = this.clock();
      mutated = true;

      if (
        member.state === "idle_alive" &&
        !this.isHumanIntervened(scope.accountKey, scope.scopeId, member.handle)
      ) {
        handlesToFlush.push(member.handle);
      }
    }

    if (mutated) {
      this.store.persistScopeState(scope, false);
    }

    for (const handle of handlesToFlush) {
      void this.flushPendingDelivery(scope.accountKey, scope.scopeId, handle);
    }
  }

  private advanceMemberReadCursor(
    scope: LoadedBoardScope,
    handle: string,
    headSeq: number,
  ): void {
    const member = scope.members.get(handle);
    if (!member) return;
    const now = this.clock();
    if (member.cursors.lastReadSeq < headSeq) {
      member.cursors.lastReadSeq = headSeq;
      member.cursors.lastActivityAt = now;
      member.updatedAt = now;
      this.store.persistScopeState(scope, false);
    }
  }

  private findMembersByPtyId(scope: LoadedBoardScope, ptyId: string): BoardMemberRecord[] {
    const matched: BoardMemberRecord[] = [];
    for (const member of scope.members.values()) {
      if (member.binding.ptyId === ptyId) matched.push(member);
    }
    return matched;
  }

  private isLikelyAutoDerivedPtyHandle(
    scopeKey: string,
    member: BoardMemberRecord,
    ptyId: string,
  ): boolean {
    if (this.autoDerivedHandles.has(this.memberKey(scopeKey, member.handle))) {
      return true;
    }
    const suffix = ptyId.replace(/^pty_/, "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 16);
    if (suffix.length >= 8) {
      const rawPrefix = (member.binding.engine ?? "pty").replace(/[^a-zA-Z0-9._-]/g, "");
      const prefix = rawPrefix && /^[a-zA-Z0-9]/.test(rawPrefix) ? rawPrefix.slice(0, 24) : "pty";
      if (member.handle === `${prefix}-${suffix}` || member.handle === `pty-${suffix}`) {
        return true;
      }
    }
    return false;
  }

  private hasDelivererForMember(member: BoardMemberRecord): boolean {
    if (!this.deliverers.has(member.binding.transport)) return false;
    if (member.binding.transport === "managed_pty" && !member.binding.ptyId) return false;
    return true;
  }

  private cancelPendingInitialDelivery(scopeKey: string, handle: string): void {
    const mk = this.memberKey(scopeKey, handle);
    const existing = this.pendingInitialDeliveries.get(mk);
    if (!existing) return;
    clearTimeout(existing);
    this.pendingInitialDeliveries.delete(mk);
  }

  private schedulePendingInitialDelivery(
    accountKey: string | undefined,
    scopeId: string,
    handle: string,
    delayMs: number,
  ): void {
    if (this.disposed) return;
    const sk = this.scopeKey(accountKey, scopeId);
    const mk = this.memberKey(sk, handle);
    if (this.pendingInitialDeliveries.has(mk)) return;
    const waitMs = Math.max(1, Math.ceil(delayMs));
    const timer = setTimeout(() => {
      if (this.pendingInitialDeliveries.get(mk) === timer) {
        this.pendingInitialDeliveries.delete(mk);
      }
      if (this.disposed) return;
      void this.flushPendingDelivery(accountKey, scopeId, handle).catch(() => {
        // Best-effort deferred initial delivery
      });
    }, waitMs);
    timer.unref?.();
    this.pendingInitialDeliveries.set(mk, timer);
  }

  private cancelPendingNudge(scopeKey: string, handle: string): void {
    const mk = this.memberKey(scopeKey, handle);
    const existing = this.pendingNudges.get(mk);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.pendingNudges.delete(mk);
  }

  private maybeScheduleSilentTurnNudge(
    scope: LoadedBoardScope,
    member: BoardMemberRecord,
    opts?: { wasHumanIntervened?: boolean },
  ): void {
    const sk = `${scope.accountHash}\0${scope.scopeId}`;
    if (this.disposed || this.nudgeSettleMs <= 0) {
      this.cancelPendingNudge(sk, member.handle);
      return;
    }

    const deliveredSeq = member.cursors.lastDeliveredSeq;
    if (
      member.state !== "idle_alive" ||
      deliveredSeq <= member.cursors.lastPostSeq ||
      member.cursors.lastNudgedSeq === deliveredSeq ||
      (member.pendingWakeSeq ?? 0) > deliveredSeq ||
      opts?.wasHumanIntervened === true ||
      !this.hasDelivererForMember(member) ||
      this.isHumanIntervened(scope.accountKey, scope.scopeId, member.handle) ||
      this.hasActiveWaiter(sk, member.handle)
    ) {
      this.cancelPendingNudge(sk, member.handle);
      return;
    }

    const mk = this.memberKey(sk, member.handle);
    this.cancelPendingNudge(sk, member.handle);

    const accountKey = scope.accountKey;
    const scopeId = scope.scopeId;
    const handle = member.handle;

    let entry!: PendingNudgeTimer;
    const timer = setTimeout(() => {
      if (this.pendingNudges.get(mk) === entry) {
        this.pendingNudges.delete(mk);
      }
      void this.fireSilentTurnNudge(accountKey, scopeId, handle, deliveredSeq).catch(() => {
        // Best-effort silent-turn nudge
      });
    }, this.nudgeSettleMs);
    timer.unref?.();

    entry = {
      scopeKey: sk,
      handle,
      deliveredSeq,
      timer,
    };
    this.pendingNudges.set(mk, entry);
  }

  private async fireSilentTurnNudge(
    accountKey: string | undefined,
    scopeId: string,
    handle: string,
    expectedDeliveredSeq: number,
  ): Promise<boolean> {
    if (this.disposed || this.nudgeSettleMs <= 0) return false;

    const sk = this.scopeKey(accountKey, scopeId);
    const lockKey = this.memberKey(sk, handle);

    while (this.deliveryLocks.has(lockKey)) {
      await this.deliveryLocks.get(lockKey);
    }
    if (this.disposed) return false;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deliveryLocks.set(lockKey, gate);

    try {
      const coordinator = this.coordinator;
      let toDeliver:
        | {
            member: BoardMemberRecord;
            nudgeEvent: BoardEvent;
            doorbellText: string;
          }
        | undefined;
      let pendingClusterNudge:
        | {
            event: BoardEvent;
            term: number;
            memberId: string;
            binding: BoardMemberRecord["binding"];
          }
        | undefined;
      let standaloneCoordCommitSeq: number | undefined;

      await this.store.withScopeLock(accountKey, scopeId, () => {
        if (this.disposed) return;

        // Enforce leadership & term/lease fence BEFORE writing any nudge to board.jsonl!
        let fence: BoardWriteFence | undefined;
        if (coordinator) {
          try {
            fence = coordinator.assertLeaderWritable(scopeId, undefined, accountKey);
          } catch {
            // Non-leader, expired lease, or handover-in-flight: skip nudge cleanly.
            return;
          }
        }

        const scope = this.store.loadScopeSync(accountKey, scopeId);
        const member = scope.members.get(handle);
        if (!member) return;
        if (member.state !== "idle_alive") return;
        if (member.cursors.lastDeliveredSeq !== expectedDeliveredSeq) return;
        if (member.cursors.lastDeliveredSeq <= member.cursors.lastPostSeq) return;
        if (member.cursors.lastNudgedSeq === expectedDeliveredSeq) return;
        if ((member.pendingWakeSeq ?? 0) > expectedDeliveredSeq) return;
        if (!this.hasDelivererForMember(member)) return;
        if (this.isHumanIntervened(accountKey, scopeId, handle)) return;
        if (this.hasActiveWaiter(sk, handle)) return;

        let termFields: { term?: number; originNodeId?: string; prevTerm?: number } = {};
        let persistedStandaloneLeader: ReturnType<BoardStore["readLeaderState"]> = null;
        if (fence) {
          termFields = {
            term: fence.term,
            originNodeId: fence.nodeId,
            prevTerm: fence.prevTerm,
          };
        } else {
          persistedStandaloneLeader = this.store.readLeaderState(scopeId, accountKey);
          if (persistedStandaloneLeader !== null) {
            const { lastLogTerm } = this.store.getLastLogMeta(scopeId, accountKey);
            termFields = {
              term: persistedStandaloneLeader.currentTerm,
              ...(persistedStandaloneLeader.leaderNodeId
                ? { originNodeId: persistedStandaloneLeader.leaderNodeId }
                : {}),
              prevTerm: lastLogTerm,
            };
          }
        }

        const idempotencyKey = `nudge:${handle}:${expectedDeliveredSeq}`;
        const appended = this.store.appendEvent({
          ...(accountKey ? { accountKey } : {}),
          scopeId: scope.scopeId,
          author: { handle: "system" },
          to: [handle],
          kind: "nudge",
          summary: `Turn ended without a board update for #${expectedDeliveredSeq}; nudged ${handle}`,
          refs: [`#${expectedDeliveredSeq}`],
          idempotencyKey,
          ...termFields,
        });

        if (coordinator?.clusterMode) {
          if (appended.deduplicated) {
            const leadership = coordinator.getLeadershipState(scopeId, accountKey);
            if (leadership.commitSeq >= appended.event.seq) {
              member.cursors.lastNudgedSeq = expectedDeliveredSeq;
              this.store.persistScopeState(scope, false);
              return;
            }
          }
          // Defer lastNudgedSeq, waiter wakeup, and doorbell until Quorum commit succeeds!
          pendingClusterNudge = {
            event: appended.event,
            term: fence!.term,
            memberId: member.memberId,
            binding: { ...member.binding },
          };
          return;
        }

        // Strictly cap at 1x per deliveredSeq without incrementing lastDeliveredSeq
        // or resetting lastActivityAt (so zero-token stall escalation stays intact).
        member.cursors.lastNudgedSeq = expectedDeliveredSeq;
        this.store.persistScopeState(scope, false);

        if (
          !appended.deduplicated &&
          persistedStandaloneLeader !== null &&
          appended.event.seq > persistedStandaloneLeader.commitSeq
        ) {
          this.store.writeLeaderState(
            scopeId,
            {
              ...persistedStandaloneLeader,
              commitSeq: appended.event.seq,
              updatedAt: this.clock(),
            },
            accountKey,
          );
        }

        if (appended.deduplicated) {
          return;
        }

        if (coordinator && !coordinator.clusterMode) {
          standaloneCoordCommitSeq = appended.event.seq;
        }

        this.wakeMatchingWaiters(scope, sk, appended.event);

        toDeliver = {
          member: {
            ...member,
            binding: { ...member.binding },
            cursors: { ...member.cursors },
          },
          nudgeEvent: appended.event,
          doorbellText: formatNudgeDoorbell(scope.scopeId, expectedDeliveredSeq),
        };
      });

      if (standaloneCoordCommitSeq !== undefined && coordinator && !coordinator.clusterMode) {
        await coordinator
          .replicateAndCommit(scopeId, {
            accountKey,
            targetSeq: standaloneCoordCommitSeq,
          })
          .catch(() => undefined);
      }

      if (pendingClusterNudge && coordinator?.clusterMode) {
        const pending = pendingClusterNudge;
        const result = await coordinator.replicateAndCommit(scopeId, {
          accountKey,
          targetSeq: pending.event.seq,
        });
        await this.store.withScopeLock(accountKey, scopeId, () => {
          if (this.disposed) return;
          const scope = this.store.loadScopeSync(accountKey, scopeId);
          coordinator.assertLeaderWritable(scopeId, pending.term, accountKey);
          this.assertCommitted(scope, pending.event, result, pending.term);
          const member = scope.members.get(handle);
          if (!member || member.memberId !== pending.memberId ||
              !isDeepStrictEqual(member.binding, pending.binding) ||
              member.state !== "idle_alive" || !this.hasDelivererForMember(member) ||
              member.cursors.lastDeliveredSeq !== expectedDeliveredSeq ||
              member.cursors.lastPostSeq >= expectedDeliveredSeq ||
              (member.pendingWakeSeq ?? 0) > expectedDeliveredSeq ||
              this.isHumanIntervened(accountKey, scopeId, handle) ||
              this.hasActiveWaiter(sk, handle) ||
              member.cursors.lastNudgedSeq === expectedDeliveredSeq) return;

          member.cursors.lastNudgedSeq = expectedDeliveredSeq;
          this.store.persistScopeState(scope, false);

          this.wakeMatchingWaiters(scope, sk, pending.event);

          toDeliver = {
            member: {
              ...member,
              binding: { ...member.binding },
              cursors: { ...member.cursors },
            },
            nudgeEvent: pending.event,
            doorbellText: formatNudgeDoorbell(scope.scopeId, expectedDeliveredSeq),
          };
        });
      }

      if (!toDeliver || this.disposed) {
        return false;
      }

      const deliverer = this.deliverers.get(toDeliver.member.binding.transport);
      if (
        deliverer &&
        (toDeliver.member.binding.transport !== "managed_pty" ||
          Boolean(toDeliver.member.binding.ptyId))
      ) {
        try {
          const scope = this.store.loadScopeSync(accountKey, scopeId);
          const reminded = scope.events.find((ev) => ev.seq === expectedDeliveredSeq);
          await deliverer.deliver({
            ...(accountKey ? { accountKey } : {}),
            scopeId,
            member: toDeliver.member,
            events: [toDeliver.nudgeEvent],
            latestSeq: toDeliver.nudgeEvent.seq,
            doorbellText: toDeliver.doorbellText,
            fromSibling:
              reminded !== undefined && this.isSiblingRoute(scope, reminded.author.handle, handle),
          });
        } catch {
          // Best-effort doorbell delivery; board nudge event and 1x cap are already committed.
        }
      }

      return true;
    } finally {
      if (this.deliveryLocks.get(lockKey) === gate) {
        this.deliveryLocks.delete(lockKey);
      }
      release();
    }
  }

  private removeWaiter(waiter: ActiveWaiter): void {
    clearTimeout(waiter.timer);
    waiter.cleanupAbort?.();
    const set = this.waitersByScope.get(waiter.scopeKey);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) {
      this.waitersByScope.delete(waiter.scopeKey);
    }
  }
}
