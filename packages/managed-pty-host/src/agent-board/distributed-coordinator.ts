import {
  ManagedPtyError,
  validateBoardAccountKey,
  validateBoardNodeId,
  validateBoardNodeRole,
  validateBoardPeerDescriptor,
  validateBoardPeerRpcRequest,
  validateBoardScopeId,
  type BoardEvent,
  type BoardHandoverSnapshot,
  type BoardLeaderRole,
  type BoardLeadershipState,
  type BoardNodeRole,
  type BoardPeerAppendEntriesRequest,
  type BoardPeerAppendEntriesResponse,
  type BoardPeerDescriptor,
  type BoardPeerFetchArtifactRequest,
  type BoardPeerFetchArtifactResponse,
  type BoardPeerRequestVoteRequest,
  type BoardPeerRequestVoteResponse,
  type BoardPeerRpcRequest,
  type BoardPeerRpcResponse,
  type BoardPeerTransferLeaderRequest,
  type BoardPeerTransferLeaderResponse,
  type BoardPeerTransport,
} from "@nexting/managed-pty";
import {
  type AgentBoardService,
  type BoardHandoverTarget,
  type BoardLeadershipCoordinator,
  type BoardWriteFence,
} from "./board-service.js";
import {
  deriveBoardAccountHash,
  type ArtifactContentRecord,
  type BoardStore,
  type PersistedBoardLeaderState,
} from "./board-store.js";

export interface DistributedBoardCoordinatorOptions {
  nodeId: string;
  nodeRole?: BoardNodeRole;
  peers?: readonly BoardPeerDescriptor[];
  transport?: BoardPeerTransport;
  store: BoardStore;
  boardService?: AgentBoardService;
  defaultLeaderHandle?: string;
  defaultLeaderMemberId?: string;
  heartbeatMs?: number;
  electionTimeoutMinMs?: number;
  electionTimeoutMaxMs?: number;
  leaseMs?: number;
  rpcTimeoutMs?: number;
  replicationCommitTimeoutMs?: number;
  autoStartTimers?: boolean;
  autoFetchArtifacts?: boolean;
  now?: () => number;
  random?: () => number;
}

export interface ElectionResult {
  won: boolean;
  term: number;
  votesGranted: number;
  quorum: number;
  state: BoardLeadershipState;
}

interface PendingArtifactEntry {
  attempts: number;
  nextRetryAt: number;
  preferredPeerId?: string;
}

interface ScopeConsensusRuntime {
  readonly scopeKey: string;
  readonly scopeId: string;
  readonly accountKey?: string;
  currentTerm: number;
  votedFor: string | null;
  role: BoardLeaderRole;
  leaderNodeId: string | null;
  leaderHandle?: string;
  leaderMemberId?: string;
  leaseExpiresAt: number;
  commitSeq: number;
  updatedAt: number;
  nextSeq: Map<string, number>;
  matchSeq: Map<string, number>;
  membersSyncedPeers: Set<string>;
  membersRevision: number;
  peerSyncLocks: Map<string, Promise<void>>;
  pendingArtifacts: Map<string, PendingArtifactEntry>;
  inFlightArtifacts: Set<string>;
  artifactRetryTimer?: ReturnType<typeof setTimeout>;
  handoverInFlight: boolean;
  electionInFlight: boolean;
  electionTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
}

const DEFAULT_HEARTBEAT_MS = 150;
const DEFAULT_LEASE_MS = 600;
const DEFAULT_ELECTION_MIN_MS = 700;
const DEFAULT_ELECTION_MAX_MS = 1200;
const DEFAULT_RPC_TIMEOUT_MS = 2000;
const DEFAULT_REPLICATION_COMMIT_TIMEOUT_MS = 3000;
const MAX_BACKTRACK_ITERATIONS = 64;
const MAX_REPLICATION_BATCH = 100;
const MAX_ARTIFACT_FETCH_CONCURRENCY = 2;
const ARTIFACT_RETRY_BASE_MS = 100;
const ARTIFACT_RETRY_MAX_MS = 30_000;

function isVotingRole(role: BoardNodeRole): boolean {
  return role === "voter" || role === "witness";
}

function sleep(ms: number): Promise<void> {
  // An awaited commit timeout must settle even when automatic timers are disabled.
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Transport-agnostic Raft-style consensus, split-brain fencing, log replication,
 * and voluntary hot handover kernel for Agent Board (`AOF + seq`).
 *
 * - Standalone mode (`peers = []`): immediately leader with zero background timers.
 * - Cluster mode (`peers.length > 0`): quorum voting, lease-fenced writes, atomic
 *   divergent-tail truncation, lazy `>4KB` artifact hydration (skipped on `witness`),
 *   and zero-gap same-node / cross-node hot handover over `BoardPeerTransport`.
 */
export class DistributedBoardCoordinator implements BoardLeadershipCoordinator {
  readonly nodeId: string;
  readonly nodeRole: BoardNodeRole;
  readonly store: BoardStore;
  readonly clusterMode: boolean;
  readonly quorum: number;

  private readonly peers: BoardPeerDescriptor[];
  private readonly peersById = new Map<string, BoardPeerDescriptor>();
  private readonly voterIds: Set<string>;
  private readonly transport?: BoardPeerTransport;
  private boardService?: AgentBoardService;
  private readonly defaultLeaderHandle?: string;
  private readonly defaultLeaderMemberId?: string;
  private readonly heartbeatMs: number;
  private readonly electionTimeoutMinMs: number;
  private readonly electionTimeoutMaxMs: number;
  private readonly leaseMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly replicationCommitTimeoutMs: number;
  private readonly autoStartTimers: boolean;
  private readonly autoFetchArtifacts: boolean;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly scopes = new Map<string, ScopeConsensusRuntime>();
  private started = false;
  private disposed = false;

  constructor(options: DistributedBoardCoordinatorOptions) {
    this.nodeId = validateBoardNodeId(options.nodeId, "nodeId");
    this.nodeRole = options.nodeRole === undefined
      ? "voter"
      : validateBoardNodeRole(options.nodeRole, "nodeRole");
    this.store = options.store;
    this.boardService = options.boardService;
    this.transport = options.transport;
    this.defaultLeaderHandle = options.defaultLeaderHandle;
    this.defaultLeaderMemberId = options.defaultLeaderMemberId;
    this.heartbeatMs = Math.max(10, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.leaseMs = Math.max(20, options.leaseMs ?? DEFAULT_LEASE_MS);
    this.electionTimeoutMinMs = Math.max(
      20,
      options.electionTimeoutMinMs ?? DEFAULT_ELECTION_MIN_MS,
    );
    this.electionTimeoutMaxMs = Math.max(
      this.electionTimeoutMinMs,
      options.electionTimeoutMaxMs ?? DEFAULT_ELECTION_MAX_MS,
    );
    this.rpcTimeoutMs = Math.max(50, options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    this.replicationCommitTimeoutMs = Math.max(
      50,
      options.replicationCommitTimeoutMs ?? DEFAULT_REPLICATION_COMMIT_TIMEOUT_MS,
    );
    this.autoStartTimers = options.autoStartTimers ?? true;
    this.autoFetchArtifacts = options.autoFetchArtifacts ?? true;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());

    const dedupPeers: BoardPeerDescriptor[] = [];
    for (const rawPeer of options.peers ?? []) {
      const peer = validateBoardPeerDescriptor(rawPeer);
      if (peer.nodeId === this.nodeId) continue;
      if (this.peersById.has(peer.nodeId)) continue;
      this.peersById.set(peer.nodeId, peer);
      dedupPeers.push(peer);
    }
    this.peers = dedupPeers;
    this.clusterMode = this.peers.length > 0;

    if (this.clusterMode && !this.transport) {
      throw new ManagedPtyError(
        "missing_peer_transport",
        "BoardPeerTransport is required when peers are configured",
      );
    }

    this.voterIds = new Set<string>();
    if (isVotingRole(this.nodeRole)) {
      this.voterIds.add(this.nodeId);
    }
    for (const peer of this.peers) {
      if (isVotingRole(peer.role)) {
        this.voterIds.add(peer.nodeId);
      }
    }
    this.quorum = this.voterIds.size > 0 ? Math.floor(this.voterIds.size / 2) + 1 : 1;
  }

  attachBoardService(service: AgentBoardService): void {
    this.boardService = service;
    service.setCoordinator(this);
  }

  listPeers(): BoardPeerDescriptor[] {
    return this.peers.map((p) => ({ ...p }));
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    if (!this.clusterMode || !this.autoStartTimers) return;
    for (const runtime of this.scopes.values()) {
      this.ensureTimersForRole(runtime);
    }
  }

  stop(): void {
    this.started = false;
    for (const runtime of this.scopes.values()) {
      this.clearTimers(runtime);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.scopes.clear();
  }

  /** Ensures the scope is tracked and arms cluster timers when started. */
  watchScope(scopeId: string, accountKey?: string): BoardLeadershipState {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    if (this.started && this.clusterMode && this.autoStartTimers) {
      this.ensureTimersForRole(runtime);
    }
    return this.buildLeadershipState(runtime);
  }

  getLeadershipState(scopeId: string, accountKey?: string): BoardLeadershipState {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    return this.buildLeadershipState(runtime);
  }

  onMembersChanged(scopeId: string, accountKey?: string): void {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    runtime.membersRevision++;
    runtime.membersSyncedPeers.clear();
  }

  getPendingArtifacts(scopeId: string, accountKey?: string): string[] {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    return [...runtime.pendingArtifacts.keys()];
  }

  async waitForPendingArtifacts(
    scopeId: string,
    opts?: { accountKey?: string; timeoutMs?: number },
  ): Promise<boolean> {
    const runtime = this.ensureScopeRuntime(scopeId, opts?.accountKey);
    const deadline = Date.now() + Math.max(50, opts?.timeoutMs ?? this.rpcTimeoutMs);
    while (!this.disposed) {
      if (runtime.pendingArtifacts.size === 0 && runtime.inFlightArtifacts.size === 0) {
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(15, remaining));
    }
    return false;
  }

  assertLeaderWritable(
    scopeId: string,
    expectedTerm?: number,
    accountKey?: string,
  ): BoardWriteFence {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    if (runtime.handoverInFlight) {
      throw new ManagedPtyError(
        "handover_rejected",
        `Leadership handover in flight for scope ${runtime.scopeId}`,
      );
    }
    if (runtime.role !== "leader") {
      throw new ManagedPtyError(
        "not_leader",
        `Node ${this.nodeId} is ${runtime.role} (leader=${runtime.leaderNodeId ?? "none"}) for scope ${runtime.scopeId}`,
      );
    }
    if (expectedTerm !== undefined && expectedTerm !== runtime.currentTerm) {
      throw new ManagedPtyError(
        "stale_term",
        `Expected term ${expectedTerm} does not match current term ${runtime.currentTerm} for scope ${runtime.scopeId}`,
      );
    }
    if (this.clusterMode) {
      const now = this.now();
      if (now >= runtime.leaseExpiresAt) {
        throw new ManagedPtyError(
          "lease_expired",
          `Leader lease expired at ${runtime.leaseExpiresAt} (now=${now}) for scope ${runtime.scopeId}`,
        );
      }
    }
    const { lastLogTerm } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
    return {
      term: runtime.currentTerm,
      nodeId: this.nodeId,
      prevTerm: lastLogTerm,
      ...(runtime.leaderHandle ? { leaderHandle: runtime.leaderHandle } : {}),
      ...(runtime.leaderMemberId ? { leaderMemberId: runtime.leaderMemberId } : {}),
    };
  }

  /**
   * Starts a Raft election for `scopeId`.
   * Pass `{ force: true }` for instant voluntary handover (bypasses follower lease guard).
   */
  async startElection(
    scopeId: string,
    opts?: {
      accountKey?: string;
      force?: boolean;
      expectedTerm?: number;
      leaderHandle?: string;
      leaderMemberId?: string;
      timeoutMs?: number;
    },
  ): Promise<ElectionResult> {
    const runtime = this.ensureScopeRuntime(scopeId, opts?.accountKey);

    if (!this.clusterMode) {
      return {
        won: true,
        term: runtime.currentTerm,
        votesGranted: 1,
        quorum: 1,
        state: this.buildLeadershipState(runtime),
      };
    }

    if (this.nodeRole !== "voter") {
      return {
        won: false,
        term: runtime.currentTerm,
        votesGranted: 0,
        quorum: this.quorum,
        state: this.buildLeadershipState(runtime),
      };
    }

    if (runtime.electionInFlight) {
      return {
        won: !opts?.force && runtime.role === "leader",
        term: runtime.currentTerm,
        votesGranted: 0,
        quorum: this.quorum,
        state: this.buildLeadershipState(runtime),
      };
    }

    runtime.electionInFlight = true;
    try {
      const electionStartTs = this.now();
      let electionTerm = 0;
      let lastLogSeq = 0;
      let lastLogTerm = 0;

      await this.store.withScopeLock(runtime.accountKey, runtime.scopeId, () => {
        if (opts?.expectedTerm !== undefined && runtime.currentTerm !== opts.expectedTerm) {
          throw new ManagedPtyError("stale_term", "Term changed before handover election");
        }
        runtime.currentTerm += 1;
        runtime.role = "candidate";
        runtime.votedFor = this.nodeId;
        runtime.leaderNodeId = null;
        runtime.leaseExpiresAt = 0;
        this.clearHeartbeatTimer(runtime);
        this.persistScopeLeaderState(runtime);
        electionTerm = runtime.currentTerm;
        const meta = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
        lastLogSeq = meta.lastLogSeq;
        lastLogTerm = meta.lastLogTerm;
      });

      this.armElectionTimer(runtime);

      const votes = new Set<string>([this.nodeId]);
      const votingPeers = this.peers.filter((p) => isVotingRole(p.role));

      if (votes.size >= this.quorum) {
        await this.becomeLeader(runtime, electionTerm, electionStartTs, {
          leaderHandle: opts?.leaderHandle,
          leaderMemberId: opts?.leaderMemberId,
        });
        return {
          won: true,
          term: electionTerm,
          votesGranted: votes.size,
          quorum: this.quorum,
          state: this.buildLeadershipState(runtime),
        };
      }

      const candidateHandle = opts?.leaderHandle ?? runtime.leaderHandle ?? this.defaultLeaderHandle;
      const voteReq: BoardPeerRequestVoteRequest = {
        type: "request_vote",
        scopeId: runtime.scopeId,
        ...(runtime.accountKey ? { accountKey: runtime.accountKey } : {}),
        term: electionTerm,
        candidateNodeId: this.nodeId,
        ...(candidateHandle ? { candidateHandle } : {}),
        lastLogSeq,
        lastLogTerm,
        ...(opts?.force ? { force: true } : {}),
      };

      const effectiveRpcTimeout =
        opts?.timeoutMs !== undefined
          ? Math.min(this.rpcTimeoutMs, Math.max(50, opts.timeoutMs))
          : this.rpcTimeoutMs;

      const peerTasks = votingPeers.map((peer) => async () => {
        if (!this.transport) return;
        let rawRes: BoardPeerRpcResponse;
        try {
          rawRes = await this.transport.send(peer.nodeId, voteReq, effectiveRpcTimeout);
        } catch {
          return;
        }
        if (
          this.disposed ||
          rawRes?.type !== "request_vote" ||
          rawRes.voterNodeId !== peer.nodeId ||
          typeof rawRes.voteGranted !== "boolean" ||
          !Number.isSafeInteger(rawRes.term) ||
          rawRes.term < 0
        ) return;
        const res: BoardPeerRequestVoteResponse = rawRes;

        if (res.term > runtime.currentTerm) {
          await this.store.withScopeLock(runtime.accountKey, runtime.scopeId, () => {
            if (res.term > runtime.currentTerm) {
              this.stepDownToFollowerLocked(runtime, res.term, null);
            }
          });
          return;
        }

        if (
          res.voteGranted &&
          res.term === electionTerm &&
          runtime.role === "candidate" &&
          runtime.currentTerm === electionTerm
        ) {
          votes.add(peer.nodeId);
        }
      });

      // Resolve as soon as quorum is achieved, higher term forces step-down, or all peers settle.
      await new Promise<void>((resolve) => {
        if (peerTasks.length === 0) {
          resolve();
          return;
        }
        let settled = false;
        let remaining = peerTasks.length;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        for (const runTask of peerTasks) {
          void runTask()
            .catch(() => undefined)
            .finally(() => {
              remaining -= 1;
              if (
                votes.size >= this.quorum ||
                runtime.role !== "candidate" ||
                runtime.currentTerm !== electionTerm ||
                this.disposed ||
                remaining <= 0
              ) {
                finish();
              }
            });
        }
      });

      if (
        votes.size >= this.quorum &&
        runtime.role === "candidate" &&
        runtime.currentTerm === electionTerm &&
        !this.disposed
      ) {
        const became = await this.becomeLeader(runtime, electionTerm, electionStartTs, {
          leaderHandle: opts?.leaderHandle,
          leaderMemberId: opts?.leaderMemberId,
        });
        if (became) {
          // Push immediate heartbeat so quorum followers record the new leader and refresh leases.
          await this.replicateRound(runtime, { targetSeq: lastLogSeq, waitForAll: false }).catch(
            () => undefined,
          );
        }
        return {
          won: this.isLeaderInTerm(runtime, electionTerm),
          term: runtime.currentTerm,
          votesGranted: votes.size,
          quorum: this.quorum,
          state: this.buildLeadershipState(runtime),
        };
      }

      if (runtime.role === "candidate" && runtime.currentTerm === electionTerm) {
        this.armElectionTimer(runtime);
      }

      return {
        won: false,
        term: runtime.currentTerm,
        votesGranted: votes.size,
        quorum: this.quorum,
        state: this.buildLeadershipState(runtime),
      };
    } finally {
      runtime.electionInFlight = false;
    }
  }

  /**
   * Replicates entries up to `targetSeq` (or current headSeq) and waits for a voter quorum ACK.
   * Advances `commitSeq` and refreshes leader lease upon quorum agreement.
   */
  async replicateAndCommit(
    scopeId: string,
    opts?: { accountKey?: string; targetSeq?: number; timeoutMs?: number },
  ): Promise<{ committed: boolean; commitSeq: number; term: number }> {
    const runtime = this.ensureScopeRuntime(scopeId, opts?.accountKey);

    if (!this.clusterMode) {
      const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
      const target = opts?.targetSeq ?? lastLogSeq;
      if (target > runtime.commitSeq) {
        runtime.commitSeq = target;
        this.persistScopeLeaderState(runtime);
      }
      return {
        committed: true,
        commitSeq: runtime.commitSeq,
        term: runtime.currentTerm,
      };
    }

    if (runtime.role !== "leader") {
      throw new ManagedPtyError(
        "not_leader",
        `Node ${this.nodeId} is not leader for scope ${runtime.scopeId}`,
      );
    }

    const startTerm = runtime.currentTerm;
    const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
    const targetSeq = opts?.targetSeq ?? lastLogSeq;
    const wallTimeoutMs = opts?.timeoutMs ?? this.replicationCommitTimeoutMs;
    const wallDeadline = Date.now() + wallTimeoutMs;

    while (!this.disposed) {
      if (runtime.role !== "leader" || runtime.currentTerm !== startTerm) {
        throw new ManagedPtyError(
          "stale_term",
          `Leadership lost while replicating scope ${runtime.scopeId} (started term=${startTerm}, now=${runtime.currentTerm})`,
        );
      }

      const round = await this.replicateRound(runtime, {
        targetSeq,
        wallDeadline,
      });

      if (runtime.role !== "leader" || runtime.currentTerm !== startTerm) {
        throw new ManagedPtyError(
          "stale_term",
          `Leadership lost while replicating scope ${runtime.scopeId}`,
        );
      }

      if (round.quorumAcked && runtime.commitSeq >= targetSeq) {
        return {
          committed: true,
          commitSeq: runtime.commitSeq,
          term: runtime.currentTerm,
        };
      }

      const remaining = wallDeadline - Date.now();
      if (remaining <= 0) {
        throw new ManagedPtyError(
          "quorum_unavailable",
          `Failed to replicate seq ${targetSeq} to voter quorum (need ${this.quorum}) for scope ${runtime.scopeId}`,
        );
      }
      await sleep(Math.min(35, remaining));
    }

    throw new ManagedPtyError("quorum_unavailable", "Coordinator disposed during replication");
  }

  /** Runs a single replication / heartbeat round to all peers (useful for deterministic tests). */
  async replicateOnce(
    scopeId: string,
    accountKey?: string,
  ): Promise<{ quorumAcked: boolean; quorumMatchSeq: number; commitSeq: number; term: number }> {
    const runtime = this.ensureScopeRuntime(scopeId, accountKey);
    if (!this.clusterMode || runtime.role !== "leader") {
      return {
        quorumAcked: !this.clusterMode,
        quorumMatchSeq: this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey).lastLogSeq,
        commitSeq: runtime.commitSeq,
        term: runtime.currentTerm,
      };
    }
    const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
    const round = await this.replicateRound(runtime, {
      targetSeq: lastLogSeq,
      wallDeadline: Date.now() + this.rpcTimeoutMs,
      waitForAll: true,
    });
    return {
      quorumAcked: round.quorumAcked,
      quorumMatchSeq: round.quorumMatchSeq,
      commitSeq: runtime.commitSeq,
      term: runtime.currentTerm,
    };
  }

  /**
   * Voluntary hot handover:
   * - Same-node session handover (`target.toNodeId === this.nodeId`): bumps `term += 1`,
   *   records durable `system_fact`, updates `leaderHandle`/`leaderMemberId`, replicates to quorum.
   * - Cross-node hot handover (`target.toNodeId !== this.nodeId`): catches target up to `headSeq`,
   *   sends `transfer_leader`, target wins forced election at `term + 1`, old leader steps down.
   */
  async handover(scopeId: string, target: BoardHandoverTarget): Promise<BoardHandoverSnapshot> {
    const validatedScopeId = validateBoardScopeId(scopeId);
    const accountKey = validateBoardAccountKey(target.accountKey);
    const toNodeId = validateBoardNodeId(target.toNodeId, "toNodeId");

    // Pre-check leadership, term fence, and lease validity
    const initialFence = this.assertLeaderWritable(
      validatedScopeId,
      target.expectedTerm,
      accountKey,
    );
    const runtime = this.ensureScopeRuntime(validatedScopeId, accountKey);

    // Case 1: Same-node session handover (e.g., `next` -> `codex`)
    if (toNodeId === this.nodeId) {
      if (this.clusterMode) {
        const startTerm = initialFence.term;
        const fromHandle = runtime.leaderHandle ?? this.defaultLeaderHandle ?? "leader";
        const nextHandle = target.toHandle ?? fromHandle;
        const nextMemberId =
          target.toMemberId !== undefined
            ? target.toMemberId
            : nextHandle === fromHandle
              ? runtime.leaderMemberId
              : undefined;

        runtime.handoverInFlight = true;
        try {
          // Cluster-mode same-node handover MUST win a Quorum-backed term T+1 BEFORE
          // appending the durable system_fact so a partitioned leader can never create
          // an unauthorized local (seq, T+1) entry that forks the log upon heal.
          const election = await this.startElection(validatedScopeId, {
            accountKey,
            force: true,
            expectedTerm: startTerm,
            leaderHandle: nextHandle,
            ...(nextMemberId !== undefined ? { leaderMemberId: nextMemberId } : {}),
            ...(target.timeoutMs !== undefined ? { timeoutMs: target.timeoutMs } : {}),
          });

          if (!election.won || election.term !== startTerm + 1) {
            if (runtime.role === "follower" && runtime.currentTerm > startTerm + 1) {
              throw new ManagedPtyError(
                "stale_term",
                `Leadership superseded during same-node handover on ${this.nodeId} (term=${runtime.currentTerm})`,
              );
            }
            throw new ManagedPtyError(
              "quorum_unavailable",
              `Failed to win voter quorum for same-node handover on ${this.nodeId} (votes=${election.votesGranted}/${election.quorum})`,
            );
          }

          let appendedEvent!: BoardEvent;
          await this.store.withScopeLock(accountKey, validatedScopeId, () => {
            if (runtime.role !== "leader" || runtime.currentTerm !== election.term) {
              throw new ManagedPtyError(
                "stale_term",
                `Leadership lost after same-node handover election on ${this.nodeId}`,
              );
            }
            const { lastLogTerm } = this.store.getLastLogMeta(validatedScopeId, accountKey);
            const summarySuffix = target.reason ? ` (${target.reason})` : "";
            const appended = this.store.appendEvent({
              ...(accountKey ? { accountKey } : {}),
              scopeId: validatedScopeId,
              author: {
                handle: "system",
                ...(target.toMemberId ? { memberId: target.toMemberId } : {}),
              },
              to: nextHandle !== "system" ? [nextHandle] : [],
              kind: "system_fact",
              summary: `Leader handover on ${this.nodeId}: ${fromHandle} -> ${nextHandle} (term ${election.term})${summarySuffix}`,
              refs: [
                `handover:term:${election.term}`,
                `from:${fromHandle}`,
                `to:${nextHandle}`,
              ],
              term: election.term,
              originNodeId: this.nodeId,
              prevTerm: lastLogTerm,
            });
            appendedEvent = appended.event;
          });

          await this.replicateAndCommit(validatedScopeId, {
            accountKey,
            targetSeq: appendedEvent.seq,
            timeoutMs: target.timeoutMs,
          });


          const { lastLogSeq, lastLogTerm } = this.store.getLastLogMeta(
            validatedScopeId,
            accountKey,
          );
          const status = this.store.getStatus(accountKey, validatedScopeId);
          return {
            scopeId: validatedScopeId,
            fromNodeId: this.nodeId,
            toNodeId: this.nodeId,
            ...(runtime.leaderHandle ? { toHandle: runtime.leaderHandle } : {}),
            ...(runtime.leaderMemberId ? { toMemberId: runtime.leaderMemberId } : {}),
            term: runtime.currentTerm,
            headSeq: lastLogSeq,
            headTerm: lastLogTerm,
            commitSeq: runtime.commitSeq,
            members: status.members,
          };
        } finally {
          runtime.handoverInFlight = false;
        }
      }

      // Standalone single-node handover: bump term locally, persist leader.json, append system_fact
      let appendedEvent!: BoardEvent;
      let nextTerm = 0;

      await this.store.withScopeLock(accountKey, validatedScopeId, () => {
        const fence = this.assertLeaderWritable(validatedScopeId, target.expectedTerm, accountKey);
        const fromHandle = runtime.leaderHandle ?? this.defaultLeaderHandle ?? "leader";
        const nextHandle = target.toHandle ?? fromHandle;
        nextTerm = fence.term + 1;

        runtime.currentTerm = nextTerm;
        runtime.votedFor = this.nodeId;
        runtime.leaderNodeId = this.nodeId;
        runtime.leaderHandle = nextHandle;
        if (target.toMemberId !== undefined) {
          runtime.leaderMemberId = target.toMemberId;
        }
        this.persistScopeLeaderState(runtime);

        const summarySuffix = target.reason ? ` (${target.reason})` : "";
        const appended = this.store.appendEvent({
          ...(accountKey ? { accountKey } : {}),
          scopeId: validatedScopeId,
          author: {
            handle: "system",
            ...(target.toMemberId ? { memberId: target.toMemberId } : {}),
          },
          to: nextHandle !== "system" ? [nextHandle] : [],
          kind: "system_fact",
          summary: `Leader handover on ${this.nodeId}: ${fromHandle} -> ${nextHandle} (term ${nextTerm})${summarySuffix}`,
          refs: [
            `handover:term:${nextTerm}`,
            `from:${fromHandle}`,
            `to:${nextHandle}`,
          ],
          term: nextTerm,
          originNodeId: this.nodeId,
          prevTerm: fence.prevTerm,
        });
        appendedEvent = appended.event;
      });

      runtime.commitSeq = Math.max(runtime.commitSeq, appendedEvent.seq);
      this.persistScopeLeaderState(runtime);

      if (this.boardService) {
        this.boardService.notifyReplicated(validatedScopeId, [appendedEvent], accountKey);
      }

      const { lastLogSeq, lastLogTerm } = this.store.getLastLogMeta(validatedScopeId, accountKey);
      const status = this.store.getStatus(accountKey, validatedScopeId);
      return {
        scopeId: validatedScopeId,
        fromNodeId: this.nodeId,
        toNodeId: this.nodeId,
        ...(runtime.leaderHandle ? { toHandle: runtime.leaderHandle } : {}),
        ...(runtime.leaderMemberId ? { toMemberId: runtime.leaderMemberId } : {}),
        term: runtime.currentTerm,
        headSeq: lastLogSeq,
        headTerm: lastLogTerm,
        commitSeq: runtime.commitSeq,
        members: status.members,
      };
    }

    // Case 2: Cross-node hot handover
    if (!this.clusterMode || !this.transport) {
      throw new ManagedPtyError(
        "handover_rejected",
        `Cannot hand over to remote node ${toNodeId} in standalone mode`,
      );
    }
    const targetPeer = this.peersById.get(toNodeId);
    if (!targetPeer) {
      throw new ManagedPtyError(
        "handover_rejected",
        `Unknown handover target peer: ${toNodeId}`,
      );
    }
    if (targetPeer.role !== "voter") {
      throw new ManagedPtyError(
        "handover_rejected",
        `Handover target ${toNodeId} has role "${targetPeer.role}"; only "voter" nodes can lead`,
      );
    }

    const wallDeadline = Date.now() + (target.timeoutMs ?? this.replicationCommitTimeoutMs);
    runtime.handoverInFlight = true;
    try {
      // 1. Ensure target peer is 100% caught up to current headSeq BEFORE transferring leadership
      const startTerm = runtime.currentTerm;
      const { lastLogSeq: headSeq, lastLogTerm: headTerm } = this.store.getLastLogMeta(
        validatedScopeId,
        accountKey,
      );

      // Force members snapshot sync to target during catch-up
      runtime.membersSyncedPeers.delete(toNodeId);
      const syncRes = await this.syncPeer(runtime, toNodeId, startTerm, wallDeadline);
      if (!syncRes.ok || syncRes.matchSeq < headSeq) {
        throw new ManagedPtyError(
          "handover_rejected",
          `Failed to replicate tail up to seq ${headSeq} to target ${toNodeId}`,
        );
      }

      // If headSeq is still ahead of commitSeq, attempt a bounded Quorum replication round
      // rather than forcing commitSeq past Quorum.
      if (headSeq > runtime.commitSeq) {
        const remainingForCommit = Math.max(50, Math.floor((wallDeadline - Date.now()) / 2));
        await this.replicateRound(runtime, {
          targetSeq: headSeq,
          wallDeadline: Date.now() + Math.min(this.rpcTimeoutMs, remainingForCommit),
          waitForAll: false,
        }).catch(() => undefined);
        if (runtime.role !== "leader" || runtime.currentTerm !== startTerm) {
          throw new ManagedPtyError(
            "stale_term",
            `Leadership lost while preparing handover for scope ${validatedScopeId}`,
          );
        }
      }

      if (!this.isLeaderInTerm(runtime, startTerm) || this.now() >= runtime.leaseExpiresAt) {
        throw new ManagedPtyError("stale_term", "Leadership lost before transfer");
      }
      // 2. Send transfer_leader RPC so target immediately runs forced election at term + 1
      const transferReq: BoardPeerTransferLeaderRequest = {
        type: "transfer_leader",
        scopeId: validatedScopeId,
        ...(accountKey ? { accountKey } : {}),
        term: runtime.currentTerm,
        fromNodeId: this.nodeId,
        toNodeId,
        ...(target.toHandle ? { toHandle: target.toHandle } : {}),
        ...(target.toMemberId ? { toMemberId: target.toMemberId } : {}),
        headSeq,
        headTerm,
      };

      const remaining = Math.max(100, wallDeadline - Date.now());
      let rawRes: BoardPeerRpcResponse;
      try {
        rawRes = await this.transport.send(toNodeId, transferReq, remaining);
      } catch (err) {
        throw new ManagedPtyError(
          "handover_rejected",
          `transfer_leader RPC to ${toNodeId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (rawRes?.type === "transfer_leader" && rawRes.accepted === false) {
        throw new ManagedPtyError(
          "handover_rejected",
          `Target ${toNodeId} rejected handover: ${rawRes.reason ?? "rejected"}`,
        );
      }
      if (
        rawRes?.type !== "transfer_leader" ||
        rawRes.accepted !== true ||
        rawRes.newLeaderNodeId !== toNodeId ||
        rawRes.term !== startTerm + 1
      ) {
        throw new ManagedPtyError("handover_rejected", "Invalid transfer_leader reply");
      }
      const res: BoardPeerTransferLeaderResponse = rawRes;

      await this.store.withScopeLock(accountKey, validatedScopeId, () => {
        // A heartbeat may already have installed the new leader and session.
        if (res.term === runtime.currentTerm && runtime.leaderNodeId === toNodeId) return;
        if (res.term < runtime.currentTerm ||
            (res.term === runtime.currentTerm && runtime.leaderNodeId !== null)) {
          throw new ManagedPtyError("stale_term", "Leadership changed during transfer");
        }
        runtime.leaderHandle = res.leaderHandle ?? target.toHandle;
        runtime.leaderMemberId = res.leaderMemberId ?? target.toMemberId;
        this.stepDownToFollowerLocked(runtime, res.term, toNodeId);
      });

      const status = this.store.getStatus(accountKey, validatedScopeId);
      return {
        scopeId: validatedScopeId,
        fromNodeId: this.nodeId,
        toNodeId,
        ...(runtime.leaderHandle ? { toHandle: runtime.leaderHandle } : {}),
        ...(runtime.leaderMemberId ? { toMemberId: runtime.leaderMemberId } : {}),
        term: res.term,
        headSeq,
        headTerm,
        commitSeq: runtime.commitSeq,
        members: status.members,
      };
    } finally {
      runtime.handoverInFlight = false;
    }
  }

  async stepDown(
    scopeId: string,
    opts?: { accountKey?: string; expectedTerm?: number; reason?: string },
  ): Promise<{ steppedDown: boolean; state: BoardLeadershipState }> {
    const validatedScopeId = validateBoardScopeId(scopeId);
    const accountKey = validateBoardAccountKey(opts?.accountKey);
    const runtime = this.ensureScopeRuntime(validatedScopeId, accountKey);

    let steppedDown = false;
    await this.store.withScopeLock(accountKey, validatedScopeId, () => {
      if (opts?.expectedTerm !== undefined && opts.expectedTerm !== runtime.currentTerm) {
        throw new ManagedPtyError(
          "stale_term",
          `Expected term ${opts.expectedTerm} does not match current term ${runtime.currentTerm}`,
        );
      }
      if (runtime.role !== "leader") {
        steppedDown = false;
        return;
      }
      this.stepDownToFollowerLocked(runtime, runtime.currentTerm, null);
      steppedDown = true;
    });

    return {
      steppedDown,
      state: this.buildLeadershipState(runtime),
    };
  }

  /** Lazily fetches a missing `>4KB` artifact from the leader (or peers) and verifies its SHA-256. */
  async fetchArtifact(
    scopeId: string,
    payloadRef: string,
    opts?: { accountKey?: string; peerNodeId?: string },
  ): Promise<ArtifactContentRecord> {
    const validatedScopeId = validateBoardScopeId(scopeId);
    const accountKey = validateBoardAccountKey(opts?.accountKey);

    const local = this.store.readArtifactContent(validatedScopeId, payloadRef, accountKey);
    if (local) return local;

    if (this.nodeRole === "witness") {
      throw new ManagedPtyError(
        "board_artifact_missing",
        `Witness node ${this.nodeId} does not store artifact payloads (${payloadRef})`,
      );
    }

    if (!this.transport) {
      throw new ManagedPtyError("board_artifact_missing", `Artifact missing locally: ${payloadRef}`);
    }

    const runtime = this.ensureScopeRuntime(validatedScopeId, accountKey);
    // A truncated entry can be replaced by another artifact with the exact same
    // path. Bind the download to the original log object, not just its seq.
    const scope = this.store.loadScopeSync(accountKey, validatedScopeId);
    const owner = scope.events.find((ev) => ev.payloadRef === payloadRef);
    if (!owner) {
      throw new ManagedPtyError("board_artifact_missing", "Artifact no longer referenced");
    }
    const candidates: string[] = [];
    if (opts?.peerNodeId && opts.peerNodeId !== this.nodeId) {
      candidates.push(opts.peerNodeId);
    }
    if (runtime.leaderNodeId && runtime.leaderNodeId !== this.nodeId && !candidates.includes(runtime.leaderNodeId)) {
      candidates.push(runtime.leaderNodeId);
    }
    for (const peer of this.peers) {
      if (peer.role !== "witness" && !candidates.includes(peer.nodeId)) {
        candidates.push(peer.nodeId);
      }
    }

    const req: BoardPeerFetchArtifactRequest = {
      type: "fetch_artifact",
      scopeId: validatedScopeId,
      ...(accountKey ? { accountKey } : {}),
      payloadRef,
      entryTerm: owner.term ?? 0,
    };

    let lastErr: Error | undefined;
    for (const peerId of candidates) {
      try {
        const rawRes = await this.transport.send(peerId, req, this.rpcTimeoutMs);
        if (this.disposed) {
          throw new ManagedPtyError("board_disposed", "Coordinator disposed during artifact fetch");
        }
        if (!scope.events.includes(owner)) {
          throw new ManagedPtyError("board_artifact_missing", "Artifact replaced while downloading");
        }
        if (rawRes?.type !== "fetch_artifact" || rawRes.payloadRef !== payloadRef) continue;
        const res: BoardPeerFetchArtifactResponse = rawRes;
        if (res.found !== true || typeof res.content !== "string") continue;
        if (typeof res.sha256 !== "string" ||
            (owner.payloadBytes !== undefined && Buffer.byteLength(res.content) !== owner.payloadBytes)) {
          throw new ManagedPtyError("board_artifact_integrity_mismatch", "Invalid artifact metadata");
        }
        const written = this.store.writeReplicatedArtifact(
          validatedScopeId,
          payloadRef,
          res.content,
          res.sha256,
          accountKey,
        );
        runtime.pendingArtifacts.delete(payloadRef);
        return written;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        // Surface SHA-256 tampering or disposal immediately!
        if (
          err instanceof ManagedPtyError &&
          (err.code === "board_artifact_integrity_mismatch" || err.code === "board_disposed" ||
            !scope.events.includes(owner))
        ) {
          throw err;
        }
      }
    }

    if (lastErr) throw lastErr;
    throw new ManagedPtyError("board_artifact_missing", `Artifact not found on peers: ${payloadRef}`);
  }

  /** Dispatches an inbound transport-agnostic `BoardPeerRpcRequest`. */
  async handlePeerRpc(rawRequest: BoardPeerRpcRequest): Promise<BoardPeerRpcResponse> {
    if (this.disposed) {
      throw new ManagedPtyError("board_disposed", "Cannot apply peer RPC after shutdown");
    }
    const req = validateBoardPeerRpcRequest(rawRequest);
    switch (req.type) {
      case "request_vote":
        return this.handleRequestVote(req);
      case "append_entries":
        return this.handleAppendEntries(req);
      case "transfer_leader":
        return this.handleTransferLeader(req);
      case "fetch_artifact":
        return this.handleFetchArtifact(req);
    }
  }

  private async handleRequestVote(
    req: BoardPeerRequestVoteRequest,
  ): Promise<BoardPeerRequestVoteResponse> {
    const runtime = this.ensureScopeRuntime(req.scopeId, req.accountKey);

    return this.store.withScopeLock(req.accountKey, req.scopeId, () => {
      // Non-voting nodes (learners) never vote, though they track higher terms.
      if (!isVotingRole(this.nodeRole)) {
        if (req.term > runtime.currentTerm) {
          this.stepDownToFollowerLocked(runtime, req.term, null);
        }
        return {
          type: "request_vote",
          term: runtime.currentTerm,
          voteGranted: false,
          voterNodeId: this.nodeId,
          reason: "learner_cannot_vote",
        };
      }

      // Respect active leader lease unless forced (voluntary handover) or lease expired!
      if (
        !req.force &&
        runtime.leaderNodeId !== null &&
        runtime.leaderNodeId !== req.candidateNodeId &&
        this.now() < runtime.leaseExpiresAt
      ) {
        return {
          type: "request_vote",
          term: runtime.currentTerm,
          voteGranted: false,
          voterNodeId: this.nodeId,
          reason: "leader_lease_active",
        };
      }

      if (req.term < runtime.currentTerm) {
        return {
          type: "request_vote",
          term: runtime.currentTerm,
          voteGranted: false,
          voterNodeId: this.nodeId,
          reason: "stale_term",
        };
      }

      if (req.term > runtime.currentTerm) {
        this.stepDownToFollowerLocked(runtime, req.term, null);
      }

      const canVoteForCandidate =
        runtime.votedFor === null || runtime.votedFor === req.candidateNodeId;
      const { lastLogSeq: myLastSeq, lastLogTerm: myLastTerm } = this.store.getLastLogMeta(
        req.scopeId,
        req.accountKey,
      );
      const logUpToDate =
        req.lastLogTerm > myLastTerm ||
        (req.lastLogTerm === myLastTerm && req.lastLogSeq >= myLastSeq);

      if (canVoteForCandidate && logUpToDate) {
        runtime.votedFor = req.candidateNodeId;
        this.persistScopeLeaderState(runtime);
        this.armElectionTimer(runtime);
        return {
          type: "request_vote",
          term: runtime.currentTerm,
          voteGranted: true,
          voterNodeId: this.nodeId,
        };
      }

      return {
        type: "request_vote",
        term: runtime.currentTerm,
        voteGranted: false,
        voterNodeId: this.nodeId,
        reason: !logUpToDate ? "log_not_up_to_date" : "already_voted",
      };
    });
  }

  private async handleAppendEntries(
    req: BoardPeerAppendEntriesRequest,
  ): Promise<BoardPeerAppendEntriesResponse> {
    const runtime = this.ensureScopeRuntime(req.scopeId, req.accountKey);
    let committedEvents: BoardEvent[] = [];

    const response = await this.store.withScopeLock(req.accountKey, req.scopeId, () => {
      if (req.term < runtime.currentTerm) {
        const { lastLogSeq } = this.store.getLastLogMeta(req.scopeId, req.accountKey);
        return {
          type: "append_entries" as const,
          term: runtime.currentTerm,
          success: false,
          matchSeq: lastLogSeq,
          responderNodeId: this.nodeId,
          reason: "stale_term",
        };
      }

      const prevTerm = runtime.currentTerm;
      const prevRole = runtime.role;
      const prevVotedFor = runtime.votedFor;
      const prevLeader = runtime.leaderNodeId;
      const prevCommit = runtime.commitSeq;
      const prevHandle = runtime.leaderHandle;
      const prevMemberId = runtime.leaderMemberId;

      if (req.term > runtime.currentTerm || runtime.role !== "follower") {
        runtime.currentTerm = req.term;
        runtime.role = "follower";
        if (req.term > prevTerm) {
          runtime.votedFor = null;
        }
        this.clearHeartbeatTimer(runtime);
      }

      runtime.leaderNodeId = req.leaderNodeId;
      runtime.leaderHandle = req.leaderHandle;
      runtime.leaderMemberId = req.leaderMemberId;
      runtime.leaseExpiresAt = this.now() + req.leaseMs;
      this.armElectionTimer(runtime);

      // Persist term/role/vote changes BEFORE mutating the log so a log_mismatch throw
      // cannot lose the higher term across a crash/restart.
      const persistedPreAppend =
        runtime.currentTerm !== prevTerm ||
        runtime.votedFor !== prevVotedFor ||
        runtime.role !== prevRole;
      if (persistedPreAppend) {
        this.persistScopeLeaderState(runtime);
      }

      const appendRes = this.store.appendReplicatedEntries(req.scopeId, {
        accountKey: req.accountKey,
        prevLogSeq: req.prevLogSeq,
        prevLogTerm: req.prevLogTerm,
        entries: req.entries,
        membersSnapshot: req.membersSnapshot,
        commitSeq: runtime.commitSeq,
      });

      if (!appendRes.ok) {
        if (
          !persistedPreAppend &&
          (runtime.leaderNodeId !== prevLeader ||
            runtime.leaderHandle !== prevHandle ||
            runtime.leaderMemberId !== prevMemberId)
        ) {
          this.persistScopeLeaderState(runtime);
        }
        return {
          type: "append_entries" as const,
          term: runtime.currentTerm,
          success: false,
          matchSeq: appendRes.matchSeq,
          responderNodeId: this.nodeId,
          ...(appendRes.conflictSeq !== undefined ? { conflictSeq: appendRes.conflictSeq } : {}),
          ...(appendRes.conflictTerm !== undefined ? { conflictTerm: appendRes.conflictTerm } : {}),
          reason: "log_mismatch",
        };
      }

      if (appendRes.truncatedFromSeq !== undefined) {
        this.pruneOrphanedPendingArtifactsLocked(runtime);
        // Even a reused path belongs to a new entry. Discard old backoff and source.
        for (const ev of appendRes.appendedEvents) {
          if (ev.payloadRef) runtime.pendingArtifacts.delete(ev.payloadRef);
        }
      }

      const nextCommit = Math.min(req.leaderCommitSeq, appendRes.matchSeq);
      if (nextCommit > runtime.commitSeq) {
        runtime.commitSeq = nextCommit;
      }

      if (
        runtime.commitSeq !== prevCommit ||
        appendRes.appendedEvents.length > 0 ||
        appendRes.truncatedFromSeq !== undefined ||
        (!persistedPreAppend &&
          (runtime.leaderNodeId !== prevLeader ||
            runtime.leaderHandle !== prevHandle ||
            runtime.leaderMemberId !== prevMemberId))
      ) {
        this.persistScopeLeaderState(runtime);
      }

      // A heartbeat can commit a batch received earlier, even with no new entries.
      if (runtime.commitSeq > prevCommit && this.boardService) {
        committedEvents = this.store.getEventsAfter(
          req.scopeId, prevCommit, runtime.commitSeq - prevCommit, req.accountKey,
        );
      }

      // Enqueue missing >4KB artifacts for non-blocking background fetch (never on witness).
      if (this.nodeRole !== "witness") {
        for (const ev of req.entries) {
          if (ev.payloadRef && !this.store.hasArtifact(req.scopeId, ev.payloadRef, req.accountKey)) {
            const existingPending = runtime.pendingArtifacts.get(ev.payloadRef);
            if (!existingPending) {
              runtime.pendingArtifacts.set(ev.payloadRef, {
                attempts: 0,
                nextRetryAt: 0,
                preferredPeerId: req.leaderNodeId,
              });
            } else {
              existingPending.preferredPeerId = req.leaderNodeId;
            }
          }
        }
      }

      return {
        type: "append_entries" as const,
        term: runtime.currentTerm,
        success: true,
        matchSeq: appendRes.matchSeq,
        responderNodeId: this.nodeId,
      };
    });

    if (committedEvents.length > 0) {
      this.boardService?.notifyReplicated(req.scopeId, committedEvents, req.accountKey);
    }

    // Schedule non-blocking background artifact hydration without EVER stalling append_entries!
    if (
      response.success &&
      this.autoFetchArtifacts &&
      this.nodeRole !== "witness" &&
      this.transport &&
      runtime.pendingArtifacts.size > 0
    ) {
      this.scheduleBackgroundArtifactFetch(runtime);
    }

    return response;
  }

  private async handleTransferLeader(
    req: BoardPeerTransferLeaderRequest,
  ): Promise<BoardPeerTransferLeaderResponse> {
    const runtime = this.ensureScopeRuntime(req.scopeId, req.accountKey);

    if (req.toNodeId !== this.nodeId) {
      return {
        type: "transfer_leader",
        term: runtime.currentTerm,
        accepted: false,
        reason: "target_node_mismatch",
      };
    }

    if (this.nodeRole !== "voter") {
      return {
        type: "transfer_leader",
        term: runtime.currentTerm,
        accepted: false,
        reason: "target_not_voter",
      };
    }

    if (req.term < runtime.currentTerm) {
      return {
        type: "transfer_leader",
        term: runtime.currentTerm,
        accepted: false,
        reason: "stale_term",
      };
    }

    const { lastLogSeq, lastLogTerm } = this.store.getLastLogMeta(req.scopeId, req.accountKey);
    if (
      runtime.currentTerm !== req.term ||
      runtime.leaderNodeId !== req.fromNodeId ||
      this.peersById.get(req.fromNodeId)?.role !== "voter" ||
      lastLogTerm !== req.headTerm ||
      lastLogSeq !== req.headSeq
    ) {
      return {
        type: "transfer_leader",
        term: runtime.currentTerm,
        accepted: false,
        reason: "leader_or_log_mismatch",
      };
    }

    const election = await this.startElection(req.scopeId, {
      accountKey: req.accountKey,
      force: true,
      expectedTerm: req.term,
      leaderHandle: req.toHandle,
      leaderMemberId: req.toMemberId,
    });

    if (!election.won || election.term !== req.term + 1) {
      return {
        type: "transfer_leader",
        term: election.term,
        accepted: false,
        reason: "election_failed",
      };
    }

    return {
      type: "transfer_leader",
      term: election.term,
      accepted: true,
      newLeaderNodeId: this.nodeId,
      ...(election.state.leaderHandle ? { leaderHandle: election.state.leaderHandle } : {}),
      ...(election.state.leaderMemberId ? { leaderMemberId: election.state.leaderMemberId } : {}),
    };
  }

  private handleFetchArtifact(
    req: BoardPeerFetchArtifactRequest,
  ): BoardPeerFetchArtifactResponse {
    if (req.entryTerm !== undefined) {
      const scope = this.store.loadScopeSync(req.accountKey, req.scopeId);
      const entry = scope.events.find((ev) => ev.payloadRef === req.payloadRef);
      if (!entry || (entry.term ?? 0) !== req.entryTerm) {
        return { type: "fetch_artifact", found: false, payloadRef: req.payloadRef, reason: "log_mismatch" };
      }
    }
    const record = this.store.readArtifactContent(req.scopeId, req.payloadRef, req.accountKey);
    if (!record) {
      return {
        type: "fetch_artifact",
        found: false,
        payloadRef: req.payloadRef,
        reason: "not_found",
      };
    }
    return {
      type: "fetch_artifact",
      found: true,
      payloadRef: record.payloadRef,
      content: record.content,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
    };
  }

  private isLeaderInTerm(runtime: ScopeConsensusRuntime, term: number): boolean {
    return runtime.role === "leader" && runtime.currentTerm === term;
  }

  private async becomeLeader(
    runtime: ScopeConsensusRuntime,
    term: number,
    electionStartTs: number,
    opts?: { leaderHandle?: string; leaderMemberId?: string },
  ): Promise<boolean> {
    let became = false;
    await this.store.withScopeLock(runtime.accountKey, runtime.scopeId, () => {
      if (runtime.currentTerm !== term || runtime.role !== "candidate") return;
      const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
      runtime.role = "leader";
      runtime.leaderNodeId = this.nodeId;
      runtime.leaderHandle = opts?.leaderHandle ?? this.defaultLeaderHandle;
      runtime.leaderMemberId = opts?.leaderMemberId ?? this.defaultLeaderMemberId;
      runtime.leaseExpiresAt = electionStartTs + this.leaseMs;
      runtime.nextSeq.clear();
      runtime.matchSeq.clear();
      runtime.membersSyncedPeers.clear();
      for (const peer of this.peers) {
        runtime.nextSeq.set(peer.nodeId, lastLogSeq + 1);
        runtime.matchSeq.set(peer.nodeId, 0);
      }
      this.clearElectionTimer(runtime);
      this.persistScopeLeaderState(runtime);
      if (this.started && this.autoStartTimers) {
        this.armHeartbeatTimer(runtime);
      }
      became = true;
    });
    return became;
  }

  private stepDownToFollowerLocked(
    runtime: ScopeConsensusRuntime,
    newTerm: number,
    leaderNodeId: string | null,
  ): void {
    const termChanged = newTerm > runtime.currentTerm;
    runtime.currentTerm = Math.max(runtime.currentTerm, newTerm);
    runtime.role = "follower";
    if (termChanged) {
      runtime.votedFor = null;
    }
    runtime.leaderNodeId = leaderNodeId;
    if (leaderNodeId === null) {
      runtime.leaseExpiresAt = 0;
    }
    this.clearHeartbeatTimer(runtime);
    this.persistScopeLeaderState(runtime);
    if (this.started && this.clusterMode && this.autoStartTimers) {
      this.armElectionTimer(runtime);
    }
  }

  private async replicateRound(
    runtime: ScopeConsensusRuntime,
    opts: { targetSeq?: number; wallDeadline?: number; waitForAll?: boolean },
  ): Promise<{ quorumAcked: boolean; quorumMatchSeq: number }> {
    const roundStartTs = this.now();
    const term = runtime.currentTerm;
    const wallDeadline = opts.wallDeadline ?? Date.now() + this.rpcTimeoutMs;
    const targetSeq = opts.targetSeq ?? 0;
    const waitForAll = opts.waitForAll === true;

    const ackedVoters = new Set<string>();
    if (isVotingRole(this.nodeRole)) {
      ackedVoters.add(this.nodeId);
    }

    const computeQuorumMatchSeq = (): number => {
      const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
      const voterSeqs: number[] = [];
      if (isVotingRole(this.nodeRole)) {
        voterSeqs.push(lastLogSeq);
      }
      for (const peer of this.peers) {
        if (isVotingRole(peer.role)) {
          voterSeqs.push(runtime.matchSeq.get(peer.nodeId) ?? 0);
        }
      }
      voterSeqs.sort((a, b) => b - a);
      return voterSeqs[this.quorum - 1] ?? 0;
    };

    const runPeerSync = async (peer: BoardPeerDescriptor): Promise<void> => {
      const res = await this.syncPeer(runtime, peer.nodeId, term, wallDeadline);
      if (res.ok && isVotingRole(peer.role)) {
        ackedVoters.add(peer.nodeId);
      }
    };

    if (waitForAll) {
      await Promise.allSettled(this.peers.map((peer) => runPeerSync(peer)));
    } else {
      await new Promise<void>((resolve) => {
        if (this.peers.length === 0) {
          resolve();
          return;
        }
        let settled = false;
        let remaining = this.peers.length;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        for (const peer of this.peers) {
          void runPeerSync(peer)
            .catch(() => undefined)
            .finally(() => {
              remaining -= 1;
              const steppedDown = runtime.role !== "leader" || runtime.currentTerm !== term;
              const reachedQuorum =
                ackedVoters.size >= this.quorum &&
                (targetSeq === 0 || computeQuorumMatchSeq() >= targetSeq);
              if (reachedQuorum || steppedDown || this.disposed || remaining <= 0) {
                finish();
              }
            });
        }
      });
    }

    if (runtime.role !== "leader" || runtime.currentTerm !== term || this.disposed) {
      return { quorumAcked: false, quorumMatchSeq: runtime.commitSeq };
    }

    const quorumAcked = ackedVoters.size >= this.quorum;
    const quorumMatchSeq = computeQuorumMatchSeq();

    if (quorumAcked) {
      const newLeaseExpiry = roundStartTs + this.leaseMs;
      if (newLeaseExpiry > runtime.leaseExpiresAt) {
        runtime.leaseExpiresAt = newLeaseExpiry;
      }

      if (quorumMatchSeq > runtime.commitSeq) {
        const events = await this.store.withScopeLock(runtime.accountKey, runtime.scopeId, () => {
          if (!this.isLeaderInTerm(runtime, term) || quorumMatchSeq <= runtime.commitSeq ||
              this.store.getLogTerm(runtime.scopeId, quorumMatchSeq, runtime.accountKey) !== term) {
            return [];
          }
          const prevCommit = runtime.commitSeq;
          runtime.commitSeq = quorumMatchSeq;
          this.persistScopeLeaderState(runtime);
          return this.store.getEventsAfter(
            runtime.scopeId, prevCommit, quorumMatchSeq - prevCommit, runtime.accountKey,
          );
        });
        if (events.length > 0) {
          this.boardService?.notifyCommitted(runtime.scopeId, events, runtime.accountKey);
          // Propagate the durable boundary immediately, independently of the heartbeat
          // timer. Never hold up the quorum response on a lagging peer.
          const deadline = Date.now() + this.rpcTimeoutMs;
          void Promise.allSettled(
            this.peers.map((peer) => this.syncPeer(runtime, peer.nodeId, term, deadline)),
          );
        }
      }
    }

    return { quorumAcked, quorumMatchSeq };
  }

  private async syncPeer(
    runtime: ScopeConsensusRuntime,
    peerNodeId: string,
    expectedTerm: number,
    wallDeadline: number,
  ): Promise<{ ok: boolean; matchSeq: number; steppedDown?: boolean }> {
    while (runtime.peerSyncLocks.has(peerNodeId)) {
      await runtime.peerSyncLocks.get(peerNodeId);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.peerSyncLocks.set(peerNodeId, gate);

    try {
      if (!this.transport) {
        return { ok: false, matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0 };
      }

      for (let iter = 0; iter < MAX_BACKTRACK_ITERATIONS; iter++) {
        if (this.disposed || runtime.role !== "leader" || runtime.currentTerm !== expectedTerm) {
          return {
            ok: false,
            matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0,
            steppedDown: true,
          };
        }

        const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
        const currentNext = Math.max(1, runtime.nextSeq.get(peerNodeId) ?? lastLogSeq + 1);
        const prevLogSeq = Math.min(currentNext - 1, lastLogSeq);
        const prevLogTerm = this.store.getLogTerm(runtime.scopeId, prevLogSeq, runtime.accountKey) ?? 0;
        const entries = this.store.getEventsAfter(
          runtime.scopeId,
          prevLogSeq,
          MAX_REPLICATION_BATCH,
          runtime.accountKey,
        );

        const membersRevision = runtime.membersRevision;
        const includeMembers = entries.length > 0 || !runtime.membersSyncedPeers.has(peerNodeId);
        const membersSnapshot = includeMembers
          ? this.store.getStatus(runtime.accountKey, runtime.scopeId).members
          : undefined;

        const req: BoardPeerAppendEntriesRequest = {
          type: "append_entries",
          scopeId: runtime.scopeId,
          ...(runtime.accountKey ? { accountKey: runtime.accountKey } : {}),
          term: expectedTerm,
          leaderNodeId: this.nodeId,
          ...(runtime.leaderHandle ? { leaderHandle: runtime.leaderHandle } : {}),
          ...(runtime.leaderMemberId ? { leaderMemberId: runtime.leaderMemberId } : {}),
          leaseMs: this.leaseMs,
          prevLogSeq,
          prevLogTerm,
          entries,
          leaderCommitSeq: runtime.commitSeq,
          ...(membersSnapshot && membersSnapshot.length > 0 ? { membersSnapshot } : {}),
        };

        const remaining = wallDeadline - Date.now();
        if (remaining <= 0) {
          return { ok: false, matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0 };
        }

        let rawRes: BoardPeerRpcResponse;
        try {
          rawRes = await this.transport.send(
            peerNodeId,
            req,
            Math.min(this.rpcTimeoutMs, Math.max(50, remaining)),
          );
        } catch {
          return { ok: false, matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0 };
        }

        // Even a well-formed ACK cannot acknowledge another voter, term or batch.
        if (
          rawRes?.type !== "append_entries" ||
          rawRes.responderNodeId !== peerNodeId ||
          typeof rawRes.success !== "boolean" ||
          !Number.isSafeInteger(rawRes.term) ||
          rawRes.term < expectedTerm ||
          !Number.isSafeInteger(rawRes.matchSeq) ||
          rawRes.matchSeq < 0 ||
          (rawRes.success && rawRes.matchSeq !== prevLogSeq + entries.length) ||
          (rawRes.conflictSeq !== undefined && !Number.isSafeInteger(rawRes.conflictSeq)) ||
          (rawRes.conflictTerm !== undefined && !Number.isSafeInteger(rawRes.conflictTerm))
        ) {
          return { ok: false, matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0 };
        }
        const res: BoardPeerAppendEntriesResponse = rawRes;

        if (res.term > runtime.currentTerm) {
          await this.store.withScopeLock(runtime.accountKey, runtime.scopeId, () => {
            if (res.term > runtime.currentTerm) {
              this.stepDownToFollowerLocked(runtime, res.term, null);
            }
          });
          return {
            ok: false,
            matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0,
            steppedDown: true,
          };
        }

        if (runtime.role !== "leader" || runtime.currentTerm !== expectedTerm) {
          return {
            ok: false,
            matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0,
            steppedDown: true,
          };
        }

        if (res.success) {
          runtime.matchSeq.set(peerNodeId, Math.max(runtime.matchSeq.get(peerNodeId) ?? 0, res.matchSeq));
          runtime.nextSeq.set(peerNodeId, res.matchSeq + 1);
          if (includeMembers && membersRevision === runtime.membersRevision) {
            runtime.membersSyncedPeers.add(peerNodeId);
          }
          const latestHead = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey).lastLogSeq;
          if (res.matchSeq >= latestHead || entries.length === 0) {
            return { ok: true, matchSeq: res.matchSeq };
          }
          // Continue catching up remaining batches
          continue;
        }

        // Fast conflict backtracking using (conflictTerm, conflictSeq)
        let nextRetry = Math.max(1, prevLogSeq);
        if (res.conflictTerm !== undefined && res.conflictTerm > 0) {
          const lastInTerm = this.findLastSeqWithTerm(
            runtime.scopeId,
            res.conflictTerm,
            runtime.accountKey,
          );
          nextRetry = lastInTerm !== null ? lastInTerm + 1 : Math.max(1, res.conflictSeq ?? 1);
        } else if (res.conflictSeq !== undefined) {
          nextRetry = Math.max(1, res.conflictSeq);
        }
        // Always ensure forward progress when backtracking
        if (nextRetry >= currentNext && currentNext > 1) {
          nextRetry = currentNext - 1;
        }
        runtime.nextSeq.set(peerNodeId, nextRetry);
      }

      return { ok: false, matchSeq: runtime.matchSeq.get(peerNodeId) ?? 0 };
    } finally {
      if (runtime.peerSyncLocks.get(peerNodeId) === gate) {
        runtime.peerSyncLocks.delete(peerNodeId);
      }
      release();
    }
  }

  private findLastSeqWithTerm(
    scopeId: string,
    targetTerm: number,
    accountKey?: string,
  ): number | null {
    const scope = this.store.loadScopeSync(accountKey, scopeId);
    for (let i = scope.events.length - 1; i >= 0; i--) {
      const ev = scope.events[i]!;
      const evTerm = ev.term ?? 0;
      if (evTerm === targetTerm) return ev.seq;
      if (evTerm < targetTerm) return null;
    }
    return null;
  }

  private ensureScopeRuntime(scopeId: string, accountKey?: string): ScopeConsensusRuntime {
    const validatedScopeId = validateBoardScopeId(scopeId);
    const validatedAccountKey = validateBoardAccountKey(accountKey);
    const scopeKey = `${deriveBoardAccountHash(validatedAccountKey)}\0${validatedScopeId}`;

    const existing = this.scopes.get(scopeKey);
    if (existing) return existing;

    const persisted = this.store.readLeaderState(validatedScopeId, validatedAccountKey);
    const { lastLogSeq } = this.store.getLastLogMeta(validatedScopeId, validatedAccountKey);
    const now = this.now();

    const runtime: ScopeConsensusRuntime = {
      scopeKey,
      scopeId: validatedScopeId,
      ...(validatedAccountKey ? { accountKey: validatedAccountKey } : {}),
      currentTerm: persisted ? persisted.currentTerm : this.clusterMode ? 0 : 1,
      votedFor: persisted ? persisted.votedFor : this.clusterMode ? null : this.nodeId,
      role: this.clusterMode ? "follower" : "leader",
      leaderNodeId: this.clusterMode ? (persisted?.leaderNodeId ?? null) : this.nodeId,
      leaderHandle: persisted?.leaderHandle ?? (!this.clusterMode ? this.defaultLeaderHandle : undefined),
      leaderMemberId:
        persisted?.leaderMemberId ?? (!this.clusterMode ? this.defaultLeaderMemberId : undefined),
      leaseExpiresAt: this.clusterMode ? (persisted?.leaseExpiresAt ?? 0) : now + this.leaseMs,
      commitSeq: this.clusterMode
        ? Math.min(persisted?.commitSeq ?? 0, lastLogSeq)
        : Math.max(persisted?.commitSeq ?? 0, lastLogSeq),
      updatedAt: persisted?.updatedAt ?? now,
      nextSeq: new Map(),
      matchSeq: new Map(),
      membersSyncedPeers: new Set(),
      membersRevision: 0,
      peerSyncLocks: new Map(),
      pendingArtifacts: new Map(),
      inFlightArtifacts: new Set(),
      handoverInFlight: false,
      electionInFlight: false,
    };

    this.scopes.set(scopeKey, runtime);

    if (this.started && this.clusterMode && this.autoStartTimers) {
      this.ensureTimersForRole(runtime);
    }

    return runtime;
  }

  private persistScopeLeaderState(runtime: ScopeConsensusRuntime): void {
    const now = this.now();
    runtime.updatedAt = now;
    const state: PersistedBoardLeaderState = {
      version: 1,
      currentTerm: runtime.currentTerm,
      votedFor: runtime.votedFor,
      leaderNodeId: runtime.leaderNodeId,
      ...(runtime.leaderHandle ? { leaderHandle: runtime.leaderHandle } : {}),
      ...(runtime.leaderMemberId ? { leaderMemberId: runtime.leaderMemberId } : {}),
      commitSeq: runtime.commitSeq,
      leaseExpiresAt: runtime.leaseExpiresAt,
      updatedAt: now,
    };
    this.store.writeLeaderState(runtime.scopeId, state, runtime.accountKey);
  }

  private buildLeadershipState(runtime: ScopeConsensusRuntime): BoardLeadershipState {
    const { lastLogSeq, lastLogTerm } = this.store.getLastLogMeta(
      runtime.scopeId,
      runtime.accountKey,
    );
    return {
      version: 1,
      scopeId: runtime.scopeId,
      nodeId: this.nodeId,
      currentTerm: runtime.currentTerm,
      votedFor: runtime.votedFor,
      role: runtime.role,
      leaderNodeId: runtime.leaderNodeId,
      ...(runtime.leaderHandle ? { leaderHandle: runtime.leaderHandle } : {}),
      ...(runtime.leaderMemberId ? { leaderMemberId: runtime.leaderMemberId } : {}),
      leaseExpiresAt: this.clusterMode ? runtime.leaseExpiresAt : this.now() + this.leaseMs,
      commitSeq: runtime.commitSeq,
      lastLogSeq,
      lastLogTerm,
      updatedAt: runtime.updatedAt,
    };
  }

  private ensureTimersForRole(runtime: ScopeConsensusRuntime): void {
    if (this.disposed || !this.started || !this.clusterMode || !this.autoStartTimers) return;
    if (runtime.role === "leader") {
      this.clearElectionTimer(runtime);
      this.armHeartbeatTimer(runtime);
    } else if (this.nodeRole === "voter") {
      this.clearHeartbeatTimer(runtime);
      this.armElectionTimer(runtime);
    }
  }

  private nextElectionDelayMs(): number {
    const span = this.electionTimeoutMaxMs - this.electionTimeoutMinMs;
    if (span <= 0) return this.electionTimeoutMinMs;
    return this.electionTimeoutMinMs + Math.floor(this.random() * (span + 1));
  }

  private armElectionTimer(runtime: ScopeConsensusRuntime): void {
    this.clearElectionTimer(runtime);
    if (
      this.disposed ||
      !this.started ||
      !this.clusterMode ||
      !this.autoStartTimers ||
      this.nodeRole !== "voter" ||
      runtime.role === "leader"
    ) {
      return;
    }
    const delayMs = this.nextElectionDelayMs();
    runtime.electionTimer = setTimeout(() => {
      runtime.electionTimer = undefined;
      if (this.disposed || !this.started || runtime.role === "leader") return;
      if (this.now() < runtime.leaseExpiresAt) {
        this.armElectionTimer(runtime);
        return;
      }
      void this.startElection(runtime.scopeId, { accountKey: runtime.accountKey }).catch(() => {
        // Best-effort election retry on next timeout
      });
    }, delayMs);
    runtime.electionTimer.unref?.();
  }

  private armHeartbeatTimer(runtime: ScopeConsensusRuntime): void {
    this.clearHeartbeatTimer(runtime);
    if (
      this.disposed ||
      !this.started ||
      !this.clusterMode ||
      !this.autoStartTimers ||
      runtime.role !== "leader"
    ) {
      return;
    }
    runtime.heartbeatTimer = setInterval(() => {
      if (this.disposed || !this.started || runtime.role !== "leader") {
        this.clearHeartbeatTimer(runtime);
        return;
      }
      const { lastLogSeq } = this.store.getLastLogMeta(runtime.scopeId, runtime.accountKey);
      void this.replicateRound(runtime, {
        targetSeq: lastLogSeq,
        wallDeadline: Date.now() + Math.min(this.rpcTimeoutMs, this.heartbeatMs * 3),
      }).catch(() => {
        // Heartbeat failure lets lease naturally expire if quorum is lost
      });
    }, this.heartbeatMs);
    runtime.heartbeatTimer.unref?.();
  }

  private clearElectionTimer(runtime: ScopeConsensusRuntime): void {
    if (runtime.electionTimer) {
      clearTimeout(runtime.electionTimer);
      runtime.electionTimer = undefined;
    }
  }

  private clearHeartbeatTimer(runtime: ScopeConsensusRuntime): void {
    if (runtime.heartbeatTimer) {
      clearInterval(runtime.heartbeatTimer);
      runtime.heartbeatTimer = undefined;
    }
  }

  private pruneOrphanedPendingArtifactsLocked(runtime: ScopeConsensusRuntime): void {
    if (runtime.pendingArtifacts.size === 0) return;
    const referenced = this.store.getReferencedArtifactRefs(runtime.scopeId, runtime.accountKey);
    for (const ref of [...runtime.pendingArtifacts.keys()]) {
      if (!referenced.has(ref) || this.store.hasArtifact(runtime.scopeId, ref, runtime.accountKey)) {
        runtime.pendingArtifacts.delete(ref);
      }
    }
  }

  private scheduleBackgroundArtifactFetch(runtime: ScopeConsensusRuntime): void {
    if (
      this.disposed ||
      !this.autoFetchArtifacts ||
      this.nodeRole === "witness" ||
      !this.transport
    ) {
      return;
    }

    // Prune any refs that were truncated or already materialized locally before scheduling
    this.pruneOrphanedPendingArtifactsLocked(runtime);
    if (runtime.pendingArtifacts.size === 0) {
      this.clearArtifactRetryTimer(runtime);
      return;
    }

    const wallNow = Date.now();
    let earliestFutureRetry = Infinity;

    for (const [payloadRef, entry] of [...runtime.pendingArtifacts.entries()]) {
      if (runtime.inFlightArtifacts.has(payloadRef)) continue;
      if (entry.nextRetryAt > wallNow) {
        earliestFutureRetry = Math.min(earliestFutureRetry, entry.nextRetryAt);
        continue;
      }
      if (runtime.inFlightArtifacts.size >= MAX_ARTIFACT_FETCH_CONCURRENCY) {
        break;
      }

      runtime.inFlightArtifacts.add(payloadRef);
      const preferredPeerId = entry.preferredPeerId;
      void (async () => {
        try {
          if (this.disposed) return;
          const referenced = this.store.getReferencedArtifactRefs(
            runtime.scopeId,
            runtime.accountKey,
          );
          if (!referenced.has(payloadRef)) {
            runtime.pendingArtifacts.delete(payloadRef);
            return;
          }
          await this.fetchArtifact(runtime.scopeId, payloadRef, {
            accountKey: runtime.accountKey,
            peerNodeId: preferredPeerId,
          });
          if (runtime.pendingArtifacts.get(payloadRef) === entry) {
            runtime.pendingArtifacts.delete(payloadRef);
          }
        } catch {
          if (this.disposed) return;
          const current = runtime.pendingArtifacts.get(payloadRef);
          if (current === entry) {
            const referenced = this.store.getReferencedArtifactRefs(
              runtime.scopeId,
              runtime.accountKey,
            );
            if (!referenced.has(payloadRef)) {
              runtime.pendingArtifacts.delete(payloadRef);
            } else {
              current.attempts += 1;
              const backoffMs = Math.min(
                ARTIFACT_RETRY_MAX_MS,
                ARTIFACT_RETRY_BASE_MS * Math.pow(2, Math.min(current.attempts - 1, 10)),
              );
              current.nextRetryAt = Date.now() + backoffMs;
            }
          }
        } finally {
          runtime.inFlightArtifacts.delete(payloadRef);
          if (!this.disposed && runtime.pendingArtifacts.size > 0) {
            this.scheduleBackgroundArtifactFetch(runtime);
          }
        }
      })();
    }

    if (earliestFutureRetry < Infinity && !runtime.artifactRetryTimer) {
      const delayMs = Math.max(10, earliestFutureRetry - Date.now());
      runtime.artifactRetryTimer = setTimeout(() => {
        runtime.artifactRetryTimer = undefined;
        if (!this.disposed) {
          this.scheduleBackgroundArtifactFetch(runtime);
        }
      }, delayMs);
      runtime.artifactRetryTimer.unref?.();
    }
  }

  private clearArtifactRetryTimer(runtime: ScopeConsensusRuntime): void {
    if (runtime.artifactRetryTimer) {
      clearTimeout(runtime.artifactRetryTimer);
      runtime.artifactRetryTimer = undefined;
    }
  }

  private clearTimers(runtime: ScopeConsensusRuntime): void {
    this.clearElectionTimer(runtime);
    this.clearHeartbeatTimer(runtime);
    this.clearArtifactRetryTimer(runtime);
  }
}
