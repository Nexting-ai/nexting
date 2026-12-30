import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ManagedPtyError,
  type BoardPeerDescriptor,
  type BoardPeerRpcRequest,
  type BoardPeerRpcResponse,
  type BoardPeerTransport,
} from "@nexting/managed-pty";
import type { PtySpawner } from "@nexting/managed-pty/host";
import {
  AgentBoardService,
  BoardPeerNode,
  BoardStore,
  deriveBoardAccountHash,
  deriveBoardScopeDirName,
  DistributedBoardCoordinator,
  HttpBoardPeerTransport,
  isValidRpcResponse,
  parseBoardPeerArg,
  validateBoardPeerPort,
  type BoardDeliveryContext,
  type BoardPeerRpcHandler,
} from "../src/agent-board/index.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

function makeTempDir(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `dist-board-${label}-`));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  pred: () => T | Promise<T | null | false | undefined>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(15);
  }
  throw new Error("Timed out waiting for distributed board condition");
}

function boardJsonlPath(stateDir: string, scopeId: string, accountKey?: string): string {
  return path.join(
    stateDir,
    "boards",
    deriveBoardAccountHash(accountKey),
    deriveBoardScopeDirName(scopeId),
    "board.jsonl",
  );
}

function scopeDirPath(stateDir: string, scopeId: string, accountKey?: string): string {
  return path.join(
    stateDir,
    "boards",
    deriveBoardAccountHash(accountKey),
    deriveBoardScopeDirName(scopeId),
  );
}

interface RecordedRpc {
  from: string;
  to: string;
  request: BoardPeerRpcRequest;
  response?: BoardPeerRpcResponse;
  error?: string;
}

type RpcInterceptor = (
  from: string,
  to: string,
  request: BoardPeerRpcRequest,
  proceed: (req: BoardPeerRpcRequest) => Promise<BoardPeerRpcResponse>,
) => Promise<BoardPeerRpcResponse>;

/**
 * Programmable chaos network mesh implementing `BoardPeerTransport` per node.
 * Supports kill/revive, symmetric & asymmetric partitions, per-link delay, drop,
 * interceptors, and JSON round-trip wire cloning.
 */
class MemoryPeerNetwork {
  readonly rpcLog: RecordedRpc[] = [];
  private readonly handlers = new Map<string, BoardPeerRpcHandler>();
  private readonly killed = new Set<string>();
  private readonly blockedLinks = new Set<string>();
  private readonly linkDelays = new Map<string, number>();
  private interceptor?: RpcInterceptor;

  register(nodeId: string, handler: BoardPeerRpcHandler): void {
    this.handlers.set(nodeId, handler);
  }

  kill(nodeId: string): void {
    this.killed.add(nodeId);
  }

  revive(nodeId: string): void {
    this.killed.delete(nodeId);
  }

  blockLink(from: string, to: string): void {
    this.blockedLinks.add(`${from}->${to}`);
  }

  unblockLink(from: string, to: string): void {
    this.blockedLinks.delete(`${from}->${to}`);
  }

  isolate(nodeId: string): void {
    for (const peer of this.handlers.keys()) {
      if (peer === nodeId) continue;
      this.blockLink(nodeId, peer);
      this.blockLink(peer, nodeId);
    }
  }

  heal(nodeId: string): void {
    for (const peer of this.handlers.keys()) {
      if (peer === nodeId) continue;
      this.unblockLink(nodeId, peer);
      this.unblockLink(peer, nodeId);
    }
  }

  healAll(): void {
    this.blockedLinks.clear();
    this.killed.clear();
  }

  setDelayMs(from: string, to: string, ms: number): void {
    if (ms <= 0) this.linkDelays.delete(`${from}->${to}`);
    else this.linkDelays.set(`${from}->${to}`, ms);
  }

  setInterceptor(fn?: RpcInterceptor): void {
    this.interceptor = fn;
  }

  transportFor(fromNodeId: string): BoardPeerTransport {
    return {
      send: async (
        toNodeId: string,
        request: BoardPeerRpcRequest,
        timeoutMs?: number,
      ): Promise<BoardPeerRpcResponse> => {
        // Clone over JSON to verify pure wire-serializability
        const wireReq = JSON.parse(JSON.stringify(request)) as BoardPeerRpcRequest;

        const failWith = (code: string, msg: string) => {
          this.rpcLog.push({ from: fromNodeId, to: toNodeId, request: wireReq, error: code });
          throw new ManagedPtyError(code, msg);
        };

        if (this.killed.has(fromNodeId) || this.killed.has(toNodeId)) {
          failWith("peer_unreachable", `Node killed (${fromNodeId} -> ${toNodeId})`);
        }
        if (this.blockedLinks.has(`${fromNodeId}->${toNodeId}`)) {
          failWith("peer_unreachable", `Link partitioned (${fromNodeId} -> ${toNodeId})`);
        }

        const handler = this.handlers.get(toNodeId);
        if (!handler) {
          failWith("peer_unreachable", `Unknown peer ${toNodeId}`);
        }

        const delayMs = this.linkDelays.get(`${fromNodeId}->${toNodeId}`) ?? 0;
        if (delayMs > 0) {
          if (timeoutMs !== undefined && delayMs > timeoutMs) {
            await sleep(timeoutMs);
            failWith("peer_rpc_timeout", `Link delay ${delayMs}ms exceeded timeout ${timeoutMs}ms`);
          }
          await sleep(delayMs);
        }

        if (this.killed.has(toNodeId) || this.blockedLinks.has(`${fromNodeId}->${toNodeId}`)) {
          failWith("peer_unreachable", `Link dropped during transit (${fromNodeId} -> ${toNodeId})`);
        }

        const exec = async (req: BoardPeerRpcRequest) => {
          const rawRes = await handler!(req);
          return JSON.parse(JSON.stringify(rawRes)) as BoardPeerRpcResponse;
        };

        const wireRes = this.interceptor
          ? await this.interceptor(fromNodeId, toNodeId, wireReq, exec)
          : await exec(wireReq);

        // Check return path partition too!
        if (this.killed.has(fromNodeId) || this.blockedLinks.has(`${toNodeId}->${fromNodeId}`)) {
          failWith("peer_unreachable", `Return path partitioned (${toNodeId} -> ${fromNodeId})`);
        }

        this.rpcLog.push({
          from: fromNodeId,
          to: toNodeId,
          request: wireReq,
          response: wireRes,
        });
        return wireRes;
      },
    };
  }
}

interface TestClusterNode {
  nodeId: string;
  role: BoardPeerDescriptor["role"];
  stateDir: string;
  board: AgentBoardService;
  coordinator: DistributedBoardCoordinator;
}

function createMemoryCluster(opts: {
  label: string;
  nodes: Array<{
    nodeId: string;
    role: BoardPeerDescriptor["role"];
    defaultLeaderHandle?: string;
    defaultLeaderMemberId?: string;
  }>;
  autoStartTimers?: boolean;
  heartbeatMs?: number;
  leaseMs?: number;
  electionTimeoutMinMs?: number;
  electionTimeoutMaxMs?: number;
  rpcTimeoutMs?: number;
  replicationCommitTimeoutMs?: number;
  nudgeSettleMs?: number;
  now?: () => number;
}): {
  network: MemoryPeerNetwork;
  nodes: Map<string, TestClusterNode>;
  cleanup: () => void;
} {
  const network = new MemoryPeerNetwork();
  const nodes = new Map<string, TestClusterNode>();
  const allDescriptors: BoardPeerDescriptor[] = opts.nodes.map((n) => ({
    nodeId: n.nodeId,
    role: n.role,
  }));

  for (const spec of opts.nodes) {
    const stateDir = makeTempDir(`${opts.label}-${spec.nodeId}`);
    const board = new AgentBoardService({
      stateDir,
      clock: opts.now,
      stallCheckIntervalMs: 0,
      ...(opts.nudgeSettleMs !== undefined ? { nudgeSettleMs: opts.nudgeSettleMs } : {}),
    });
    const coordinator = new DistributedBoardCoordinator({
      nodeId: spec.nodeId,
      nodeRole: spec.role,
      peers: allDescriptors.filter((p) => p.nodeId !== spec.nodeId),
      transport: network.transportFor(spec.nodeId),
      store: board.store,
      boardService: board,
      defaultLeaderHandle: spec.defaultLeaderHandle ?? "next",
      ...(spec.defaultLeaderMemberId !== undefined
        ? { defaultLeaderMemberId: spec.defaultLeaderMemberId }
        : {}),
      heartbeatMs: opts.heartbeatMs ?? 40,
      leaseMs: opts.leaseMs ?? 200,
      electionTimeoutMinMs: opts.electionTimeoutMinMs ?? 220,
      electionTimeoutMaxMs: opts.electionTimeoutMaxMs ?? 380,
      ...(opts.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: opts.rpcTimeoutMs } : {}),
      replicationCommitTimeoutMs: opts.replicationCommitTimeoutMs ?? 800,
      autoStartTimers: opts.autoStartTimers ?? true,
      now: opts.now,
    });
    board.setCoordinator(coordinator);
    network.register(spec.nodeId, (req) => coordinator.handlePeerRpc(req));
    nodes.set(spec.nodeId, {
      nodeId: spec.nodeId,
      role: spec.role,
      stateDir,
      board,
      coordinator,
    });
  }

  return {
    network,
    nodes,
    cleanup() {
      for (const n of nodes.values()) {
        n.coordinator.dispose();
        n.board.dispose();
        rmSync(n.stateDir, { recursive: true, force: true });
      }
    },
  };
}

test("1. 3-node initial election elects exactly 1 leader, quorum commits, and syncs board.jsonl byte-identically", async () => {
  const cluster = createMemoryCluster({
    label: "elect",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
  });

  try {
    const scopeId = "ws:dist-elect";
    for (const n of cluster.nodes.values()) {
      n.coordinator.start();
      n.coordinator.watchScope(scopeId);
    }

    // Wait for spontaneous randomized election to settle with a single leader
    const leader = await waitFor(() => {
      const leaders = [...cluster.nodes.values()].filter(
        (n) => n.coordinator.getLeadershipState(scopeId).role === "leader",
      );
      if (leaders.length !== 1) return null;
      const leaderId = leaders[0]!.nodeId;
      const allAgree = [...cluster.nodes.values()].every(
        (n) => n.coordinator.getLeadershipState(scopeId).leaderNodeId === leaderId,
      );
      return allAgree ? leaders[0]! : null;
    }, 4000);

    const followers = [...cluster.nodes.values()].filter((n) => n.nodeId !== leader.nodeId);
    assert.equal(followers.length, 2);

    // Direct write to follower MUST fail with not_leader
    await assert.rejects(
      () =>
        followers[0]!.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "brief",
          summary: "Should reject on follower",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "not_leader",
    );

    // Register member & post 3 entries on leader
    await leader.board.registerMember({
      scopeId,
      handle: "worker-1",
      binding: { transport: "dsh_native", engine: "codex" },
    });
    for (let i = 1; i <= 3; i++) {
      const res = await leader.board.post({
        scopeId,
        author: { handle: "next" },
        to: ["worker-1"],
        kind: i === 1 ? "brief" : "msg",
        summary: `Event #${i}`,
        idempotencyKey: `ev-${i}`,
      });
      assert.equal(res.event.seq, i);
      assert.equal(res.event.originNodeId, leader.nodeId);
      assert.ok((res.event.term ?? 0) >= 1);
    }

    // Wait for both followers to catch up to seq 3
    await waitFor(() =>
      followers.every((f) => f.board.read({ scopeId, since: 0 }).headSeq === 3),
    );

    // Verify byte-for-byte identical board.jsonl across ALL 3 nodes!
    const leaderBytes = readFileSync(boardJsonlPath(leader.stateDir, scopeId), "utf8");
    for (const f of followers) {
      const followerBytes = readFileSync(boardJsonlPath(f.stateDir, scopeId), "utf8");
      assert.equal(followerBytes, leaderBytes, `board.jsonl on ${f.nodeId} must match leader byte-for-byte`);
      const st = f.board.status({ scopeId });
      assert.equal(st.members.some((m) => m.handle === "worker-1"), true);
    }
  } finally {
    cluster.cleanup();
  }
});

test("2. >4KB artifact externalization lazily fetches & verifies SHA-256 on follower while witness votes without storing artifact bodies", async () => {
  let fakeNow = 10_000;
  const cluster = createMemoryCluster({
    label: "artifact",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-w", role: "witness" },
    ],
    autoStartTimers: false,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:dist-artifact";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeW = cluster.nodes.get("node-w")!;

    // Isolate node-b during election to prove witness (node-w) casts the decisive quorum vote!
    cluster.network.isolate("node-b");
    const elected = await nodeA.coordinator.startElection(scopeId);
    assert.equal(elected.won, true);
    assert.equal(elected.votesGranted, 2, "node-a + witness node-w must form quorum of 2/3");

    // Heal node-b and post a >4KB UTF-8 payload
    cluster.network.heal("node-b");
    const bigBody = "中".repeat(2000); // 6000 UTF-8 bytes > 4096
    const posted = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "done",
      summary: "Large artifact deliverable",
      body: bigBody,
    });
    assert.equal(posted.event.seq, 1);
    assert.equal(posted.event.payloadRef, "artifacts/1.md");
    assert.equal(posted.event.body, undefined);

    // Ensure both follower and witness synced seq 1, and wait for non-blocking background artifact fetch
    await nodeA.coordinator.replicateOnce(scopeId);
    assert.equal(await nodeB.coordinator.waitForPendingArtifacts(scopeId, { timeoutMs: 2000 }), true);

    // Verify board.jsonl is compact & byte-identical across leader, follower, and witness
    const leaderJsonl = readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8");
    assert.ok(leaderJsonl.length < 1024, "board.jsonl must stay compact");
    assert.equal(readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8"), leaderJsonl);
    assert.equal(readFileSync(boardJsonlPath(nodeW.stateDir, scopeId), "utf8"), leaderJsonl);

    // Follower node-b fetched artifact via fetch_artifact and can hydrate exact UTF-8 body
    const followerFetchRpcs = cluster.network.rpcLog.filter(
      (r) => r.from === "node-b" && r.request.type === "fetch_artifact",
    );
    assert.ok(followerFetchRpcs.length >= 1, "follower must lazily fetch artifact via fetch_artifact");
    const hydrated = nodeB.board.read({ scopeId, since: 0, includeArtifacts: true });
    assert.equal(hydrated.events[0]!.body, bigBody);

    // Witness node-w NEVER fetches or stores artifact payloads on disk!
    const witnessFetchRpcs = cluster.network.rpcLog.filter(
      (r) => r.from === "node-w" && r.request.type === "fetch_artifact",
    );
    assert.equal(witnessFetchRpcs.length, 0, "witness must never invoke fetch_artifact");
    assert.equal(
      existsSync(path.join(scopeDirPath(nodeW.stateDir, scopeId), "artifacts")),
      false,
      "witness must never create artifacts directory",
    );

    // Tampered SHA-256 on fetch_artifact MUST be rejected fail-closed!
    const bigBody2 = "X".repeat(5000);
    // Block node-b auto-fetch during post so we can trigger tampered fetch explicitly
    cluster.network.setInterceptor(async (from, _to, req, proceed) => {
      const res = await proceed(req);
      if (from === "node-b" && req.type === "fetch_artifact" && res.type === "fetch_artifact") {
        return { ...res, sha256: "0".repeat(64) };
      }
      return res;
    });
    const posted2 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "done",
      summary: "Second large artifact",
      body: bigBody2,
    });
    assert.equal(posted2.event.payloadRef, "artifacts/2.md");

    // Explicit fetchArtifact on node-b surfaces board_artifact_integrity_mismatch
    await assert.rejects(
      () => nodeB.coordinator.fetchArtifact(scopeId, "artifacts/2.md"),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "board_artifact_integrity_mismatch",
    );
    assert.equal(nodeB.board.store.hasArtifact(scopeId, "artifacts/2.md"), false);

    // Clear tamper interceptor -> lazy fetch succeeds & verifies SHA-256 cleanly
    cluster.network.setInterceptor(undefined);
    const fetched = await nodeB.coordinator.fetchArtifact(scopeId, "artifacts/2.md");
    assert.equal(fetched.content, bigBody2);
    assert.equal(nodeB.board.read({ scopeId, seqs: [2], includeArtifacts: true }).events[0]!.body, bigBody2);
  } finally {
    cluster.cleanup();
  }
});

test("3. Same-node session handover (next -> codex) bumps term, logs system_fact, keeps continuous seq, rejects stale_term", async () => {
  let fakeNow = 20_000;
  const cluster = createMemoryCluster({
    label: "same-ho",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:same-node-handover";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    const elect = await nodeA.coordinator.startElection(scopeId, { leaderHandle: "next" });
    assert.equal(elect.won, true);
    const term1 = elect.term;
    assert.equal(term1, 1);

    const p1 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Initial plan by next",
      expectedTerm: term1,
    });
    assert.equal(p1.event.seq, 1);
    assert.equal(p1.event.term, term1);

    // Hand over leadership on the SAME node from `next` -> `codex`
    const snapshot = await nodeA.coordinator.handover(scopeId, {
      toNodeId: "node-a",
      toHandle: "codex",
      toMemberId: "mbr_codex",
      expectedTerm: term1,
      reason: "context window rotation",
    });

    assert.equal(snapshot.fromNodeId, "node-a");
    assert.equal(snapshot.toNodeId, "node-a");
    assert.equal(snapshot.toHandle, "codex");
    assert.equal(snapshot.toMemberId, "mbr_codex");
    assert.equal(snapshot.term, term1 + 1);
    assert.equal(snapshot.headSeq, 2);
    assert.equal(snapshot.commitSeq, 2);

    const stateAfter = nodeA.coordinator.getLeadershipState(scopeId);
    assert.equal(stateAfter.currentTerm, term1 + 1);
    assert.equal(stateAfter.leaderHandle, "codex");
    assert.equal(stateAfter.leaderMemberId, "mbr_codex");

    // Seq 2 must be durable system_fact recording the handover
    const read = nodeA.board.read({ scopeId, since: 0 });
    assert.equal(read.events.length, 2);
    assert.equal(read.events[1]!.kind, "system_fact");
    assert.equal(read.events[1]!.term, term1 + 1);
    assert.match(read.events[1]!.summary, /next -> codex/);

    // Old session holding stale expectedTerm MUST be rejected with stale_term!
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "msg",
          summary: "Stale write from old session",
          expectedTerm: term1,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
    );

    // New session with updated term succeeds continuously at seq 3
    const p3 = await nodeA.board.post({
      scopeId,
      author: { handle: "coordinator" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Continued work by codex",
      expectedTerm: term1 + 1,
    });
    assert.equal(p3.event.seq, 3);
    assert.equal(p3.event.term, term1 + 1);

    await nodeA.coordinator.replicateOnce(scopeId);
    const bytesA = readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8"), bytesA);
    assert.equal(readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8"), bytesA);
  } finally {
    cluster.cleanup();
  }
});

test("4. Cross-node hot handover (Node A -> Node B -> Node A) syncs tail first, preserves zero-gap seq, and wakes follower board.wait immediately", async () => {
  let fakeNow = 30_000;
  const cluster = createMemoryCluster({
    label: "cross-ho",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:cross-handover";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
    await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-c"],
      kind: "brief",
      summary: "Seq 1 from A",
    });

    // Make node-b lag behind by blocking node-a -> node-b while committing seq 2 via {A, C}
    cluster.network.blockLink("node-a", "node-b");
    const p2 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-c"],
      kind: "msg",
      summary: "Seq 2 committed while B lagged",
    });
    assert.equal(p2.event.seq, 2);
    assert.equal(nodeB.board.read({ scopeId, since: 0 }).headSeq, 1, "B should lag at seq 1 before handover");

    // Unblock node-b and perform cross-node hot handover A -> B
    cluster.network.unblockLink("node-a", "node-b");
    const snapAB = await nodeA.coordinator.handover(scopeId, {
      toNodeId: "node-b",
      toHandle: "codex",
      toMemberId: "mbr_b_codex",
    });
    assert.equal(snapAB.fromNodeId, "node-a");
    assert.equal(snapAB.toNodeId, "node-b");
    assert.equal(snapAB.toHandle, "codex");
    assert.equal(snapAB.term, 2);
    assert.equal(snapAB.headSeq, 2);

    assert.equal(nodeB.coordinator.getLeadershipState(scopeId).role, "leader");
    assert.equal(nodeB.coordinator.getLeadershipState(scopeId).leaderHandle, "codex");
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).role, "follower");
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).leaderNodeId, "node-b");

    // Park a zero-token board.wait(since=2) on follower node-c BEFORE posting on new leader node-b!
    const waitStartedAt = Date.now();
    const followerWait = nodeC.board.wait({
      scopeId,
      since: 2,
      handle: "worker-c",
      mentionsOnly: true,
      timeoutMs: 4000,
    });

    const p3 = await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-c"],
      kind: "msg",
      summary: "Seq 3 from new leader B wakes follower C",
      expectedTerm: 2,
    });
    assert.equal(p3.event.seq, 3);

    const woke = await followerWait;
    assert.equal(woke.woke, true);
    assert.equal(woke.timedOut, false);
    assert.equal(woke.headSeq, 3);
    assert.equal(woke.events.length, 1);
    assert.equal(woke.events[0]!.seq, 3);
    assert.ok(Date.now() - waitStartedAt < 1000, "follower board.wait must wake immediately on replication");

    // Hand leadership back B -> A
    const snapBA = await nodeB.coordinator.handover(scopeId, {
      toNodeId: "node-a",
      toHandle: "next",
    });
    assert.equal(snapBA.fromNodeId, "node-b");
    assert.equal(snapBA.toNodeId, "node-a");
    assert.equal(snapBA.term, 3);
    assert.equal(snapBA.headSeq, 3);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).role, "leader");
    assert.equal(nodeB.coordinator.getLeadershipState(scopeId).role, "follower");

    // Post seq 4 on A again and verify strict continuous 1..4 across all 3 nodes byte-identically
    const p4 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-c"],
      kind: "done",
      summary: "Seq 4 back on A",
      expectedTerm: 3,
    });
    assert.equal(p4.event.seq, 4);
    await nodeA.coordinator.replicateOnce(scopeId);

    const seqsA = nodeA.board.read({ scopeId, since: 0 }).events.map((e) => e.seq);
    assert.deepEqual(seqsA, [1, 2, 3, 4]);
    const rawA = readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8"), rawA);
    assert.equal(readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8"), rawA);
  } finally {
    cluster.cleanup();
  }
});

test("5. Partition / leader crash fences isolated old leader with lease_expired, elects new leader at term+1, and steps down & heals cleanly", async () => {
  let fakeNow = 50_000;
  const leaseMs = 500;
  const cluster = createMemoryCluster({
    label: "partition",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    leaseMs,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:partition-fence";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
    await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Committed before partition",
      expectedTerm: 1,
    });
    await nodeA.coordinator.replicateOnce(scopeId);

    // Partition old leader node-a away from majority {node-b, node-c}
    cluster.network.isolate("node-a");

    // While follower leases are still active, non-forced election is rejected to prevent disruption
    const premature = await nodeB.coordinator.startElection(scopeId);
    assert.equal(premature.won, false, "non-forced election must respect active leader lease");

    // Advance clock past leaseMs
    fakeNow += leaseMs + 100;

    // Isolated old leader MUST reject writes immediately with lease_expired!
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "msg",
          summary: "Split-brain write on partitioned old leader",
          expectedTerm: 1,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "lease_expired",
    );

    // Majority {node-b, node-c} elects node-b cleanly at a higher term
    const failover = await nodeB.coordinator.startElection(scopeId);
    assert.equal(failover.won, true);
    assert.ok(failover.term > 1);
    const newTerm = failover.term;

    // Stale expectedTerm=1 write on new leader MUST fail with stale_term!
    await assert.rejects(
      () =>
        nodeB.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "msg",
          summary: "Stale term write on new leader",
          expectedTerm: 1,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
    );

    // New leader commits seq 2 & seq 3 while node-a is isolated
    await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Seq 2 during partition",
      expectedTerm: newTerm,
    });
    await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "done",
      summary: "Seq 3 during partition",
      expectedTerm: newTerm,
    });

    // Heal partition -> node-a receives higher term, steps down, catches up cleanly!
    cluster.network.heal("node-a");
    await nodeB.coordinator.replicateOnce(scopeId);

    const healedState = nodeA.coordinator.getLeadershipState(scopeId);
    assert.equal(healedState.role, "follower");
    assert.equal(healedState.currentTerm, newTerm);
    assert.equal(healedState.leaderNodeId, "node-b");

    // Healed old leader rejects writes with not_leader
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "msg",
          summary: "Write on healed old leader",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "not_leader",
    );

    // Byte-identical log across all 3 nodes
    const bytesB = readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8"), bytesB);
    assert.equal(readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8"), bytesB);
  } finally {
    cluster.cleanup();
  }
});

test("6. Uncommitted divergent tail on isolated old leader is atomically truncated and recovered on heal", async () => {
  let fakeNow = 70_000;
  const leaseMs = 500;
  const cluster = createMemoryCluster({
    label: "truncate",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    leaseMs,
    replicationCommitTimeoutMs: 120,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:divergent-tail";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
    await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Committed seq 1",
    });
    await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Committed seq 2",
    });
    await nodeA.coordinator.replicateOnce(scopeId);

    // Partition node-a BEFORE lease expires so it appends an uncommitted local seq 3 (term 1),
    // then fails quorum replication!
    cluster.network.isolate("node-a");
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "msg",
          summary: "UNCOMMITTED_DIVERGENT_TERM1",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );

    // Confirm uncommitted divergent seq 3 (term 1) is on node-a's disk, while commitSeq stayed 2
    assert.equal(nodeA.board.store.loadScopeSync(undefined, scopeId).headSeq, 3);
    assert.equal(nodeA.board.read({ scopeId, since: 0 }).headSeq, 2);
    assert.deepEqual(nodeA.board.read({ scopeId, since: 0 }).events.map((ev) => ev.seq), [1, 2]);
    assert.deepEqual(nodeA.board.read({ scopeId, limit: 1 }).events.map((ev) => ev.seq), [2]);
    assert.deepEqual(nodeA.board.read({ scopeId, seqs: [3] }).events, []);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 2);
    assert.match(readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8"), /UNCOMMITTED_DIVERGENT_TERM1/);

    // Advance clock past lease -> majority {node-b, node-c} elects node-b at term 2
    // and commits DIFFERENT seq 3 and seq 4 at term 2!
    fakeNow += leaseMs + 100;
    const electB = await nodeB.coordinator.startElection(scopeId);
    assert.equal(electB.won, true);
    assert.equal(electB.term, 2);

    const b3 = await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "CANONICAL_TERM2_SEQ3",
    });
    assert.equal(b3.event.seq, 3);
    assert.equal(b3.event.term, 2);

    const b4 = await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "done",
      summary: "CANONICAL_TERM2_SEQ4",
    });
    assert.equal(b4.event.seq, 4);
    assert.equal(b4.event.term, 2);

    // Heal node-a and replicate from node-b -> node-a atomically truncates seq 3 (term 1)
    // and converges byte-identically to canonical term 2 log!
    cluster.network.heal("node-a");
    await nodeB.coordinator.replicateOnce(scopeId);

    const boardPathA = boardJsonlPath(nodeA.stateDir, scopeId);
    const bytesA = readFileSync(boardPathA, "utf8");
    const bytesB = readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8");
    const bytesC = readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8");

    assert.doesNotMatch(bytesA, /UNCOMMITTED_DIVERGENT_TERM1/);
    assert.match(bytesA, /CANONICAL_TERM2_SEQ3/);
    assert.match(bytesA, /CANONICAL_TERM2_SEQ4/);
    assert.equal(bytesA, bytesB, "healed old leader board.jsonl must match new leader byte-for-byte");
    assert.equal(bytesC, bytesB);
    if (process.platform !== "win32") {
      assert.equal(statSync(boardPathA).mode & 0o077, 0, "rewritten board.jsonl must remain 0600");
    }
  } finally {
    cluster.cleanup();
  }
});

test("7. Persistent leader.json survives restart without term regression or double-voting", async () => {
  const stateDir = makeTempDir("persist-leader");
  const scopeId = "ws:restart-safety";
  const dummyTransport: BoardPeerTransport = {
    async send() {
      throw new ManagedPtyError("peer_unreachable", "offline");
    },
  };
  const peers: BoardPeerDescriptor[] = [
    { nodeId: "node-a", role: "voter" },
    { nodeId: "node-c", role: "voter" },
  ];

  try {
    let fakeNow = 90_000;
    const store1 = new BoardStore({ stateDir, clock: () => fakeNow });
    const coord1 = new DistributedBoardCoordinator({
      nodeId: "node-b",
      nodeRole: "voter",
      peers,
      transport: dummyTransport,
      store: store1,
      autoStartTimers: false,
      now: () => fakeNow,
    });

    const voteRes = await coord1.handlePeerRpc({
      type: "request_vote",
      scopeId,
      term: 5,
      candidateNodeId: "node-a",
      lastLogSeq: 0,
      lastLogTerm: 0,
    });
    assert.equal(voteRes.type, "request_vote");
    assert.equal(voteRes.voteGranted, true);
    assert.equal(voteRes.term, 5);

    const leaderPath = path.join(scopeDirPath(stateDir, scopeId), "leader.json");
    assert.ok(existsSync(leaderPath));
    if (process.platform !== "win32") {
      assert.equal(statSync(leaderPath).mode & 0o077, 0, "leader.json must be 0600");
    }
    coord1.dispose();

    // Cold restart with brand-new BoardStore & DistributedBoardCoordinator on same stateDir
    const store2 = new BoardStore({ stateDir, clock: () => fakeNow });
    const coord2 = new DistributedBoardCoordinator({
      nodeId: "node-b",
      nodeRole: "voter",
      peers,
      transport: dummyTransport,
      store: store2,
      autoStartTimers: false,
      now: () => fakeNow,
    });

    const recovered = coord2.getLeadershipState(scopeId);
    assert.equal(recovered.currentTerm, 5);
    assert.equal(recovered.votedFor, "node-a");
    assert.equal(recovered.role, "follower");

    // Must REJECT different candidate in the SAME term 5 (no double-vote!)
    const doubleVote = await coord2.handlePeerRpc({
      type: "request_vote",
      scopeId,
      term: 5,
      candidateNodeId: "node-c",
      lastLogSeq: 0,
      lastLogTerm: 0,
    });
    assert.equal(doubleVote.type, "request_vote");
    assert.equal(doubleVote.voteGranted, false);
    assert.equal(doubleVote.reason, "already_voted");

    // Must REJECT lower term 4
    const staleVote = await coord2.handlePeerRpc({
      type: "request_vote",
      scopeId,
      term: 4,
      candidateNodeId: "node-c",
      lastLogSeq: 0,
      lastLogTerm: 0,
    });
    assert.equal(staleVote.type, "request_vote");
    assert.equal(staleVote.voteGranted, false);
    assert.equal(staleVote.reason, "stale_term");

    // Must idempotently re-grant to the SAME candidate in term 5
    const sameVote = await coord2.handlePeerRpc({
      type: "request_vote",
      scopeId,
      term: 5,
      candidateNodeId: "node-a",
      lastLogSeq: 0,
      lastLogTerm: 0,
    });
    assert.equal(sameVote.type, "request_vote");
    assert.equal(sameVote.voteGranted, true);

    // Storage layer itself rejects any attempt to regress persisted currentTerm
    assert.throws(
      () =>
        store2.writeLeaderState(scopeId, {
          version: 1,
          currentTerm: 4,
          votedFor: null,
          leaderNodeId: null,
          commitSeq: 0,
          leaseExpiresAt: 0,
          updatedAt: fakeNow,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
    );

    coord2.dispose();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("8. Real loopback HTTP 3-node cluster with HttpBoardPeerTransport proves TCP replication, handover, 401 auth rejection, and 413 body limit", async () => {
  const secretToken = "super-secret-cluster-token-12345";
  const dir1 = makeTempDir("http-1");
  const dir2 = makeTempDir("http-2");
  const dir3 = makeTempDir("http-3");

  const descriptors: BoardPeerDescriptor[] = [
    { nodeId: "http-1", role: "voter" },
    { nodeId: "http-2", role: "voter" },
    { nodeId: "http-3", role: "voter" },
  ];

  const node1 = new BoardPeerNode({
    stateDir: dir1,
    nodeId: "http-1",
    nodeRole: "voter",
    authToken: secretToken,
    host: "127.0.0.1",
    port: 0,
    peers: descriptors.filter((p) => p.nodeId !== "http-1"),
    heartbeatMs: 60,
    leaseMs: 400,
    electionTimeoutMinMs: 450,
    electionTimeoutMaxMs: 700,
    autoStartTimers: false,
  });
  const node2 = new BoardPeerNode({
    stateDir: dir2,
    nodeId: "http-2",
    nodeRole: "voter",
    authToken: secretToken,
    host: "127.0.0.1",
    port: 0,
    peers: descriptors.filter((p) => p.nodeId !== "http-2"),
    heartbeatMs: 60,
    leaseMs: 400,
    electionTimeoutMinMs: 450,
    electionTimeoutMaxMs: 700,
    autoStartTimers: false,
  });
  const node3 = new BoardPeerNode({
    stateDir: dir3,
    nodeId: "http-3",
    nodeRole: "voter",
    authToken: secretToken,
    host: "127.0.0.1",
    port: 0,
    peers: descriptors.filter((p) => p.nodeId !== "http-3"),
    heartbeatMs: 60,
    leaseMs: 400,
    electionTimeoutMinMs: 450,
    electionTimeoutMaxMs: 700,
    autoStartTimers: false,
  });

  try {
    const [info1, info2, info3] = await Promise.all([node1.start(), node2.start(), node3.start()]);

    node1.setPeerEndpoint("http-2", info2.url);
    node1.setPeerEndpoint("http-3", info3.url);
    node2.setPeerEndpoint("http-1", info1.url);
    node2.setPeerEndpoint("http-3", info3.url);
    node3.setPeerEndpoint("http-1", info1.url);
    node3.setPeerEndpoint("http-2", info2.url);

    const scopeId = "ws:http-tcp-cluster";

    // 1. Real HTTP election on node1
    const elect = await node1.coordinator.startElection(scopeId, { leaderHandle: "next" });
    assert.equal(elect.won, true);
    assert.equal(elect.term, 1);

    // 2. Post normal event + >4KB artifact over real TCP HTTP
    await node1.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-http"],
      kind: "brief",
      summary: "HTTP event 1",
    });
    const bigPayload = "H".repeat(5200);
    const p2 = await node1.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-http"],
      kind: "done",
      summary: "HTTP large artifact",
      body: bigPayload,
    });
    assert.equal(p2.event.payloadRef, "artifacts/2.md");
    await node1.coordinator.replicateOnce(scopeId);
    await Promise.all([
      node2.coordinator.waitForPendingArtifacts(scopeId, { timeoutMs: 2000 }),
      node3.coordinator.waitForPendingArtifacts(scopeId, { timeoutMs: 2000 }),
    ]);

    // Verify followers hydrated artifact via real HTTP fetch_artifact
    assert.equal(
      node2.board.read({ scopeId, seqs: [2], includeArtifacts: true }).events[0]!.body,
      bigPayload,
    );
    assert.equal(
      node3.board.read({ scopeId, seqs: [2], includeArtifacts: true }).events[0]!.body,
      bigPayload,
    );

    // 3. Real HTTP cross-node hot handover: http-1 -> http-2
    const snap = await node1.coordinator.handover(scopeId, {
      toNodeId: "http-2",
      toHandle: "codex",
    });
    assert.equal(snap.toNodeId, "http-2");
    assert.equal(snap.term, 2);
    assert.equal(node2.coordinator.getLeadershipState(scopeId).role, "leader");
    assert.equal(node1.coordinator.getLeadershipState(scopeId).role, "follower");

    const p3 = await node2.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-http"],
      kind: "msg",
      summary: "HTTP event 3 after handover",
      expectedTerm: 2,
    });
    assert.equal(p3.event.seq, 3);
    await node2.coordinator.replicateOnce(scopeId);

    const bytes1 = readFileSync(boardJsonlPath(dir1, scopeId), "utf8");
    const bytes2 = readFileSync(boardJsonlPath(dir2, scopeId), "utf8");
    const bytes3 = readFileSync(boardJsonlPath(dir3, scopeId), "utf8");
    assert.equal(bytes1, bytes2);
    assert.equal(bytes3, bytes2);

    // 4. Auth token rejection: missing token and wrong token MUST return HTTP 401!
    const missingAuthRes = await fetch(info1.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "fetch_artifact",
        scopeId,
        payloadRef: "artifacts/2.md",
      }),
    });
    assert.equal(missingAuthRes.status, 401);

    const wrongAuthRes = await fetch(info1.rpcUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({
        type: "fetch_artifact",
        scopeId,
        payloadRef: "artifacts/2.md",
      }),
    });
    assert.equal(wrongAuthRes.status, 401);

    const badClient = new HttpBoardPeerTransport({
      authToken: "wrong-token",
      peerEndpoints: { "http-1": info1.url },
    });
    await assert.rejects(
      () =>
        badClient.send("http-1", {
          type: "fetch_artifact",
          scopeId,
          payloadRef: "artifacts/2.md",
        }),
      (err: unknown) =>
        err instanceof ManagedPtyError &&
        err.code === "peer_rpc_unauthorized" &&
        /401/.test(err.message),
    );

    // 5. Oversized >1 MiB body MUST be rejected with HTTP 413
    const oversizedRes = await fetch(info1.rpcUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secretToken}`,
      },
      body: "a".repeat(1024 * 1024 + 64),
    });
    assert.equal(oversizedRes.status, 413);
  } finally {
    await Promise.all([node1.stop(), node2.stop(), node3.stop()]);
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(dir3, { recursive: true, force: true });
  }
});

test("9. Daemon IPC exposes board.leader_status, board.leader_handover, board.leader_step_down, and board.peer_rpc with auth & term fencing", async () => {
  const dir = makeTempDir("daemon-rpc");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    const desc = await daemon.start();
    assert.ok(desc.capabilities?.includes("agent_board_distributed"));
    // Standalone daemon leaves board coordinator unattached until distributed RPCs are used
    assert.equal(daemon.board.getCoordinator(), undefined);

    const rootClient = await ManagedPtyClient.connect({
      dir,
      clientId: "root-leader-test",
      clientKind: "internal",
      principal: { role: "root" },
    });
    const memberClient = await ManagedPtyClient.connect({
      dir,
      clientId: "member-leader-test",
      clientKind: "cli",
      principal: { role: "member", scopeId: "ws:daemon-dist" },
    });

    try {
      const scopeId = "ws:daemon-dist";
      const status1 = await rootClient.boardLeaderStatus({ scopeId });
      assert.equal(status1.clusterMode, false);
      assert.equal(status1.state.role, "leader");
      assert.equal(status1.state.currentTerm, 1);

      // Member can read leader status for its own scope, but CANNOT handover, step down, or send peer_rpc
      const memberStatus = await memberClient.boardLeaderStatus({ scopeId });
      assert.equal(memberStatus.state.currentTerm, 1);

      await assert.rejects(
        () =>
          memberClient.boardLeaderHandover({
            scopeId,
            toNodeId: status1.state.nodeId,
            toHandle: "codex",
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
      await assert.rejects(
        () => memberClient.boardLeaderStepDown({ scopeId }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
      await assert.rejects(
        () =>
          memberClient.boardPeerRpc({
            request: {
              type: "fetch_artifact",
              scopeId,
              payloadRef: "artifacts/1.md",
            },
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );

      // Root executes same-node session handover over IPC -> bumps term 1 -> 2
      const ho = await rootClient.boardLeaderHandover({
        scopeId,
        toNodeId: status1.state.nodeId,
        toHandle: "codex",
        expectedTerm: 1,
        reason: "IPC handover test",
      });
      assert.equal(ho.snapshot.term, 2);
      assert.equal(ho.state.leaderHandle, "codex");

      // Old term write over IPC is rejected with stale_term
      await assert.rejects(
        () =>
          rootClient.boardPost({
            scopeId,
            author: { handle: "next" },
            to: [],
            kind: "msg",
            summary: "Stale IPC write",
            expectedTerm: 1,
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
      );

      // New term write succeeds
      const okPost = await rootClient.boardPost({
        scopeId,
        author: { handle: "next" },
        to: [],
        kind: "msg",
        summary: "Fenced IPC write at term 2",
        expectedTerm: 2,
      });
      assert.equal(okPost.event.term, 2);

      // Root can invoke board.peer_rpc
      const rpcRes = await rootClient.boardPeerRpc({
        request: {
          type: "fetch_artifact",
          scopeId,
          payloadRef: "artifacts/99.md",
        },
      });
      assert.equal(rpcRes.response.type, "fetch_artifact");
      assert.equal(rpcRes.response.found, false);

      // Step down works cleanly
      const stepped = await rootClient.boardLeaderStepDown({ scopeId, expectedTerm: 2 });
      assert.equal(stepped.steppedDown, true);
      assert.equal(stepped.state.role, "follower");
    } finally {
      rootClient.close();
      memberClient.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10. Instant quorum election & commit does not block on a slow/blackholed 3rd peer, and learner replicates without voting", async () => {
  let fakeNow = 120_000;
  const cluster = createMemoryCluster({
    label: "fast-quorum",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
      { nodeId: "node-l", role: "learner" },
    ],
    autoStartTimers: false,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:fast-quorum";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeL = cluster.nodes.get("node-l")!;

    // Learner cannot vote even on a valid request_vote
    const learnerVote = await nodeL.coordinator.handlePeerRpc({
      type: "request_vote",
      scopeId,
      term: 1,
      candidateNodeId: "node-a",
      lastLogSeq: 0,
      lastLogTerm: 0,
    });
    assert.equal(learnerVote.type, "request_vote");
    assert.equal(learnerVote.voteGranted, false);
    assert.equal(learnerVote.reason, "learner_cannot_vote");

    // Slow down node-c drastically (1500ms); quorum {node-a, node-b} must STILL elect & commit fast!
    cluster.network.setDelayMs("node-a", "node-c", 1500);

    const t0 = Date.now();
    const elect = await nodeA.coordinator.startElection(scopeId);
    assert.equal(elect.won, true);
    assert.ok(Date.now() - t0 < 500, "election must not wait for slow 3rd peer once quorum votes");

    const learnerWait = nodeL.board.wait({
      scopeId,
      since: 0,
      handle: "observer-1",
      mentionsOnly: false,
      timeoutMs: 3000,
    });

    const t1 = Date.now();
    const post = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["observer-1"],
      kind: "brief",
      summary: "Fast quorum commit despite slow node-c",
    });
    assert.equal(post.event.seq, 1);
    assert.ok(Date.now() - t1 < 500, "quorum commit must not stall on slow 3rd peer");

    // Learner still receives replicated entry and wakes board.wait!
    const woke = await learnerWait;
    assert.equal(woke.woke, true);
    assert.equal(woke.events[0]!.seq, 1);

    // A delayed message must never recreate state for a node that has shut down.
    const nodeC = cluster.nodes.get("node-c")!;
    nodeC.coordinator.dispose();
    await assert.rejects(
      () => nodeC.coordinator.handlePeerRpc({
        type: "request_vote", scopeId, term: 1, candidateNodeId: "node-a",
        lastLogSeq: 0, lastLogTerm: 0,
      }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "board_disposed",
    );
  } finally {
    cluster.cleanup();
  }
});

test("11. Legacy single-node board.jsonl without term field seamlessly upgrades and replicates byte-identically", async () => {
  const dirA = makeTempDir("legacy-a");
  const dirB = makeTempDir("legacy-b");
  const scopeId = "ws:legacy-upgrade";

  try {
    // 1. Write legacy standalone events with NO coordinator (no `term` field on disk!)
    const legacyBoard = new AgentBoardService({ stateDir: dirA, stallCheckIntervalMs: 0 });
    await legacyBoard.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Legacy event before clustering",
    });
    const legacyRaw = readFileSync(boardJsonlPath(dirA, scopeId), "utf8");
    assert.doesNotMatch(legacyRaw, /"term":/, "standalone mode must not inject term field");
    assert.equal(legacyBoard.store.getLogTerm(scopeId, 1), 0);
    legacyBoard.dispose();

    // 2. Restart node-a and add follower node-b in cluster mode
    let fakeNow = 200_000;
    const net = new MemoryPeerNetwork();
    const boardA = new AgentBoardService({ stateDir: dirA, clock: () => fakeNow, stallCheckIntervalMs: 0 });
    const boardB = new AgentBoardService({ stateDir: dirB, clock: () => fakeNow, stallCheckIntervalMs: 0 });
    const coordA = new DistributedBoardCoordinator({
      nodeId: "node-a",
      nodeRole: "voter",
      peers: [{ nodeId: "node-b", role: "voter" }],
      transport: net.transportFor("node-a"),
      store: boardA.store,
      boardService: boardA,
      autoStartTimers: false,
      now: () => fakeNow,
    });
    const coordB = new DistributedBoardCoordinator({
      nodeId: "node-b",
      nodeRole: "voter",
      peers: [{ nodeId: "node-a", role: "voter" }],
      transport: net.transportFor("node-b"),
      store: boardB.store,
      boardService: boardB,
      autoStartTimers: false,
      now: () => fakeNow,
    });
    boardA.setCoordinator(coordA);
    boardB.setCoordinator(coordB);
    net.register("node-a", (req) => coordA.handlePeerRpc(req));
    net.register("node-b", (req) => coordB.handlePeerRpc(req));

    try {
      // node-b with empty log cannot beat node-a's seq 1 (term 0)
      const bFail = await coordB.startElection(scopeId);
      assert.equal(bFail.won, false);

      // node-a wins and replicates legacy seq 1 + new term-stamped seq 2
      const aWin = await coordA.startElection(scopeId);
      assert.equal(aWin.won, true);
      const p2 = await boardA.post({
        scopeId,
        author: { handle: "next" },
        to: ["worker-1"],
        kind: "msg",
        summary: "Post after upgrade",
      });
      assert.equal(p2.event.seq, 2);
      assert.equal(p2.event.prevTerm, 0);
      assert.equal(p2.event.term, aWin.term);

      await coordA.replicateOnce(scopeId);
      assert.equal(
        readFileSync(boardJsonlPath(dirB, scopeId), "utf8"),
        readFileSync(boardJsonlPath(dirA, scopeId), "utf8"),
      );
    } finally {
      coordA.dispose();
      coordB.dispose();
      boardA.dispose();
      boardB.dispose();
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("12. Runnable CLI `nexting-pty board-peer-node` boots HTTP peer server, authenticates RPCs, and exits cleanly on SIGTERM", async () => {
  const builtCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
  if (!existsSync(builtCli)) return;

  const dir = makeTempDir("cli-peer");
  const token = "cli-peer-secret-token";
  const child = spawn(
    process.execPath,
    [
      builtCli,
      "board-peer-node",
      "--dir",
      dir,
      "--node-id",
      "cli-node-1",
      "--role",
      "voter",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--token",
      token,
      "--scope",
      "ws:cli-peer",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const readyLine = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Timed out waiting for board-peer-node ready")), 5000);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`board-peer-node exited prematurely with code ${code}`));
      });
    });

    const ready = JSON.parse(readyLine) as {
      event: string;
      nodeId: string;
      url: string;
      rpcUrl: string;
    };
    assert.equal(ready.event, "agent_board.peer_node.ready");
    assert.equal(ready.nodeId, "cli-node-1");

    // Unauthenticated request rejected with 401
    const unauth = await fetch(ready.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "fetch_artifact",
        scopeId: "ws:cli-peer",
        payloadRef: "artifacts/1.md",
      }),
    });
    assert.equal(unauth.status, 401);

    // Authenticated request succeeds with 200
    const authRes = await fetch(ready.rpcUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        type: "fetch_artifact",
        scopeId: "ws:cli-peer",
        payloadRef: "artifacts/1.md",
      }),
    });
    assert.equal(authRes.status, 200);
    const body = (await authRes.json()) as { type: string; found: boolean };
    assert.equal(body.type, "fetch_artifact");
    assert.equal(body.found, false);

    // Graceful shutdown on SIGTERM
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("13. Dynamic elected leaderHandle grants hub_and_spoke routing rights and revokes prior leader handle after handover", async () => {
  const cluster = createMemoryCluster({
    label: "dyn-leader-routing",
    nodes: [
      { nodeId: "node-a", role: "voter" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
  });
  const nodeA = cluster.nodes.get("node-a")!;
  const scopeId = "ws:dynamic-leader-routing";
  try {
    const elect = await nodeA.coordinator.startElection(scopeId, {
      leaderHandle: "codex-lead",
    });
    assert.equal(elect.won, true);

    // Elected non-default leaderHandle can broadcast to "all" and dispatch to arbitrary workers under hub_and_spoke
    const brief = await nodeA.board.post({
      scopeId,
      author: { handle: "codex-lead" },
      to: ["all"],
      kind: "brief",
      summary: "Dynamic elected coordinator broadcast",
      expectedTerm: elect.term,
    });
    assert.equal(brief.event.seq, 1);

    // Workers can reply directly to the dynamically elected leaderHandle under hub_and_spoke
    const reply = await nodeA.board.post({
      scopeId,
      author: { handle: "worker-1" },
      to: ["codex-lead"],
      kind: "done",
      summary: "Worker replying to dynamic elected leader",
      expectedTerm: elect.term,
    });
    assert.equal(reply.event.seq, 2);

    // Hand over leadership to a different session handle ("claude-lead")
    const snap = await nodeA.coordinator.handover(scopeId, {
      toNodeId: "node-a",
      toHandle: "claude-lead",
    });
    assert.equal(snap.term, elect.term + 1);

    // New leaderHandle can broadcast to "all"
    const newLeadPost = await nodeA.board.post({
      scopeId,
      author: { handle: "claude-lead" },
      to: ["all"],
      kind: "msg",
      summary: "New elected leader broadcast",
      expectedTerm: snap.term,
    });
    assert.equal(newLeadPost.event.seq, 4);

    // Former leaderHandle ("codex-lead") MUST immediately lose broadcast rights even at the new term!
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "codex-lead" },
          to: ["all"],
          kind: "msg",
          summary: "Former leader attempting unauthorized broadcast",
          expectedTerm: snap.term,
        }),
      (err: unknown) => (err as ManagedPtyError).code === "board_routing_policy_denied",
    );

    // Failover to another node MUST reset leaderHandle to the new leader's own defaultLeaderHandle
    // rather than inheriting the dead/prior remote leader's handle!
    const nodeB = cluster.nodes.get("node-b")!;
    const failover = await nodeB.coordinator.startElection(scopeId, { force: true });
    assert.equal(failover.won, true);
    assert.equal(nodeB.coordinator.getLeadershipState(scopeId).leaderHandle, "next");
    const postByNewNode = await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["all"],
      kind: "msg",
      summary: "Failover leader broadcasts with its own defaultLeaderHandle",
      expectedTerm: failover.term,
    });
    assert.equal(postByNewNode.event.seq, 5);
  } finally {
    cluster.cleanup();
  }
});

test("14. [P0 #1] Partitioned old leader same-node handover requires Quorum term T+1 (no silent log fork) + content-checked log matching", async () => {
  let fakeNow = 50_000;
  const cluster = createMemoryCluster({
    label: "p0-same-node-fork",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-c", role: "voter", defaultLeaderHandle: "next" },
    ],
    autoStartTimers: false,
    leaseMs: 500,
    rpcTimeoutMs: 150,
    replicationCommitTimeoutMs: 200,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:p0-same-node-handover";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    const elect1 = await nodeA.coordinator.startElection(scopeId, { leaderHandle: "next" });
    assert.equal(elect1.won, true);
    assert.equal(elect1.term, 1);

    const p1 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["all"],
      kind: "brief",
      summary: "Committed seq 1 in term 1",
    });
    assert.equal(p1.event.seq, 1);
    await nodeA.coordinator.replicateOnce(scopeId);

    // Isolate node-a BEFORE its local lease expires; attempt same-node handover on node-a.
    // MUST fail with quorum_unavailable and MUST NOT write a forked local (seq=2, term=2) entry!
    cluster.network.isolate("node-a");
    await assert.rejects(
      () =>
        nodeA.coordinator.handover(scopeId, {
          toNodeId: "node-a",
          toHandle: "codex",
          timeoutMs: 150,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(nodeA.board.read({ scopeId, since: 0 }).headSeq, 1);

    // Majority {B, C} waits past lease expiry, elects B in term 2, and commits seq 2
    fakeNow += 1_000;
    const elect2 = await nodeB.coordinator.startElection(scopeId);
    assert.equal(elect2.won, true);
    assert.equal(elect2.term, 2);

    const p2 = await nodeB.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["all"],
      kind: "msg",
      summary: "Majority committed seq 2 in term 2",
      expectedTerm: 2,
    });
    assert.equal(p2.event.seq, 2);
    assert.equal(p2.event.term, 2);

    // Partition heals -> B replicates seq 2 to A -> ALL 3 nodes are 100% byte-identical!
    cluster.network.heal("node-a");
    await nodeB.coordinator.replicateOnce(scopeId);

    const bytesB = readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8"), bytesB);
    assert.equal(readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8"), bytesB);
    assert.equal(nodeA.board.read({ scopeId, seqs: [2] }).events[0]!.summary, "Majority committed seq 2 in term 2");

    // Defense-in-depth in BoardStore.appendReplicatedEntries: same (seq, term, idempotencyKey=undefined)
    // with differing content MUST NOT silently skip! Uncommitted mismatch truncates; committed refuses.
    const storeDir = makeTempDir("p0-content-match");
    try {
      const store = new BoardStore({ stateDir: storeDir, clock: () => 1000 });
      store.appendEvent({
        scopeId: "ws:match",
        author: { handle: "system" },
        to: ["codex"],
        kind: "system_fact",
        summary: "Forged local entry",
        term: 2,
        originNodeId: "node-a",
        prevTerm: 0,
      });

      const realLeaderEntry = {
        seq: 1,
        ts: 2000,
        scopeId: "ws:match",
        term: 2,
        originNodeId: "node-b",
        prevTerm: 0,
        author: { handle: "next" },
        to: ["all"],
        kind: "msg" as const,
        summary: "Authoritative majority entry",
      };

      // If seq 1 is treated as committed, MUST refuse with log_mismatch!
      assert.throws(
        () =>
          store.appendReplicatedEntries("ws:match", {
            prevLogSeq: 0,
            prevLogTerm: 0,
            entries: [realLeaderEntry],
            commitSeq: 1,
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "log_mismatch",
      );

      // If seq 1 is uncommitted (commitSeq=0), MUST truncate and replace with authoritative entry!
      const res = store.appendReplicatedEntries("ws:match", {
        prevLogSeq: 0,
        prevLogTerm: 0,
        entries: [realLeaderEntry],
        commitSeq: 0,
      });
      assert.equal(res.ok, true);
      assert.equal(res.truncatedFromSeq, 1);
      assert.equal(res.appendedEvents.length, 1);
      // The same displayed summary with different routing metadata is also a conflict.
      assert.throws(
        () => store.appendReplicatedEntries("ws:match", {
          prevLogSeq: 0, prevLogTerm: 0, commitSeq: 1,
          entries: [{ ...realLeaderEntry, refs: ["different-ref"] }],
        }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "log_mismatch",
      );
      assert.equal(
        store.readEvents({ scopeId: "ws:match", limit: 10, includeArtifacts: false }).events[0]!.summary,
        "Authoritative majority entry",
      );
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  } finally {
    cluster.cleanup();
  }
});

test("15. [P0 #2] Uncommitted idempotencyKey retry still fails while isolated and commits + finalizes once on recovery", async () => {
  let fakeNow = 60_000;
  const cluster = createMemoryCluster({
    label: "p0-idemp-uncommitted",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    leaseMs: 5_000,
    rpcTimeoutMs: 120,
    replicationCommitTimeoutMs: 180,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:p0-idemp-retry";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;

    const deliveries: BoardDeliveryContext[] = [];
    nodeA.board.registerDeliverer({
      transport: "dsh_native",
      async deliver(ctx) {
        deliveries.push(ctx);
        return { delivered: true };
      },
    });

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
    await nodeA.board.registerMember({
      scopeId,
      handle: "worker-1",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "idle_alive",
    });

    // Park a waiter for a different handle ("worker-waiter") to verify waiter wakeup gating too
    const waiterPromise = nodeA.board.wait({
      scopeId,
      since: 0,
      handle: "worker-waiter",
      mentionsOnly: true,
      timeoutMs: 3000,
    });

    // Isolate node-a while lease is still valid!
    cluster.network.isolate("node-a");

    // Attempt 1 with idempotencyKey: appends locally as seq 1, fails Quorum -> quorum_unavailable
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1", "worker-waiter"],
          kind: "brief",
          summary: "Critical task with idempotencyKey",
          idempotencyKey: "task-key-1",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 0);
    assert.equal(deliveries.length, 0, "uncommitted write must NOT trigger delivery");

    // Attempt 2 while STILL isolated: MUST STILL FAIL with quorum_unavailable (NEVER return false success!)
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1", "worker-waiter"],
          kind: "brief",
          summary: "Critical task with idempotencyKey",
          idempotencyKey: "task-key-1",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 0);
    assert.equal(deliveries.length, 0, "failed retry must NOT trigger delivery");

    // Heal partition -> Attempt 3 retries same idempotencyKey -> commits to Quorum & finalizes ONCE!
    cluster.network.heal("node-a");
    const retryOk = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1", "worker-waiter"],
      kind: "brief",
      summary: "Critical task with idempotencyKey",
      idempotencyKey: "task-key-1",
    });
    assert.equal(retryOk.event.seq, 1);
    assert.equal(retryOk.deduplicated, true);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 1);

    // Waiter woke and worker-1 received doorbell exactly ONCE!
    const woke = await waiterPromise;
    assert.equal(woke.woke, true);
    assert.equal(woke.events[0]!.seq, 1);
    await waitFor(() => deliveries.length === 1, 2000);
    assert.equal(deliveries.length, 1);

    // Attempt 4 after already committed: idempotent return WITHOUT double-delivery!
    const retryAfterCommit = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-1", "worker-waiter"],
      kind: "brief",
      summary: "Critical task with idempotencyKey",
      idempotencyKey: "task-key-1",
    });
    assert.equal(retryAfterCommit.event.seq, 1);
    assert.equal(retryAfterCommit.deduplicated, true);
    await sleep(40);
    assert.equal(deliveries.length, 1, "already-committed retry must NOT double-deliver");

    await nodeA.coordinator.replicateOnce(scopeId);
    assert.equal(nodeB.board.read({ scopeId, since: 0 }).headSeq, 1);
  } finally {
    cluster.cleanup();
  }
});

test("16. [P0 #3] fireSilentTurnNudge obeys coordinator write fence, stamps term/originNodeId, and replicates to followers", async () => {
  let fakeNow = 70_000;
  const cluster = createMemoryCluster({
    label: "p0-nudge-fence",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    leaseMs: 5_000,
    nudgeSettleMs: 30,
    rpcTimeoutMs: 120,
    replicationCommitTimeoutMs: 200,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:p0-nudge";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    const leaderDeliveries: BoardDeliveryContext[] = [];
    const followerDeliveries: BoardDeliveryContext[] = [];
    nodeA.board.registerDeliverer({
      transport: "dsh_native",
      async deliver(ctx) {
        leaderDeliveries.push(ctx);
        return { delivered: true };
      },
    });
    nodeB.board.registerDeliverer({
      transport: "dsh_native",
      async deliver(ctx) {
        followerDeliveries.push(ctx);
        return { delivered: true };
      },
    });

    const elect = await nodeA.coordinator.startElection(scopeId);
    assert.equal(elect.won, true);
    assert.equal(elect.term, 1);

    await nodeA.board.registerMember({
      scopeId,
      handle: "worker-nudge",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "idle_alive",
    });

    // Post seq 1 -> delivered to worker-nudge on leader (lastDeliveredSeq = 1, lastPostSeq = 0)
    const p1 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["worker-nudge"],
      kind: "brief",
      summary: "Please report status",
    });
    assert.equal(p1.event.seq, 1);
    await waitFor(() => leaderDeliveries.length === 1, 2000);

    // Sync member state (including lastDeliveredSeq = 1) to follower node-b
    await nodeA.coordinator.replicateOnce(scopeId);
    assert.equal(nodeB.board.read({ scopeId, since: 0 }).headSeq, 1);

    // 1. Trigger silent-turn transition (working -> idle_alive) on FOLLOWER node-b:
    //    fireSilentTurnNudge MUST NOT write to follower's board.jsonl or ring any doorbell!
    await nodeB.board.registerMember({
      scopeId,
      handle: "worker-nudge",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "working",
    });
    await nodeB.board.registerMember({
      scopeId,
      handle: "worker-nudge",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "idle_alive",
    });
    await sleep(100);
    assert.equal(nodeB.board.read({ scopeId, since: 0 }).headSeq, 1, "follower must never write nudge");
    assert.equal(followerDeliveries.length, 0, "follower must never ring nudge doorbell");

    // 2. Trigger silent-turn transition on LEADER node-a:
    //    MUST stamp term=1, originNodeId="node-a", prevTerm=1, commit via Quorum, replicate, and ring doorbell!
    await nodeA.board.registerMember({
      scopeId,
      handle: "worker-nudge",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "working",
    });
    await nodeA.board.registerMember({
      scopeId,
      handle: "worker-nudge",
      binding: { transport: "dsh_native", engine: "codex" },
      state: "idle_alive",
    });

    await waitFor(() => leaderDeliveries.length === 2, 2000);
    const eventsA = nodeA.board.read({ scopeId, since: 0 }).events;
    assert.equal(eventsA.length, 2);
    const nudgeEv = eventsA[1]!;
    assert.equal(nudgeEv.kind, "nudge");
    assert.equal(nudgeEv.term, 1, "nudge event MUST have current term (never 0/undefined)");
    assert.equal(nudgeEv.originNodeId, "node-a");
    assert.equal(nudgeEv.prevTerm, 1);
    assert.equal(nodeA.board.store.getLastLogMeta(scopeId).lastLogTerm, 1);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 2);

    // Replicated identically to followers!
    await nodeA.coordinator.replicateOnce(scopeId);
    const bytesA = readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeB.stateDir, scopeId), "utf8"), bytesA);
    assert.equal(readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8"), bytesA);
  } finally {
    cluster.cleanup();
  }
});

test("17. [P1 #4] Cross-node handover in 5-node cluster never forces commitSeq past Quorum and preserves new leaderHandle when toHandle omitted", async () => {
  let fakeNow = 80_000;
  const cluster = createMemoryCluster({
    label: "p1-5node-handover",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "a-coord", defaultLeaderMemberId: "mbr_a" },
      { nodeId: "node-b", role: "voter", defaultLeaderHandle: "b-coord", defaultLeaderMemberId: "mbr_b" },
      { nodeId: "node-c", role: "voter", defaultLeaderHandle: "c-coord" },
      { nodeId: "node-d", role: "voter", defaultLeaderHandle: "d-coord" },
      { nodeId: "node-e", role: "voter", defaultLeaderHandle: "e-coord" },
    ],
    autoStartTimers: false,
    leaseMs: 5_000,
    rpcTimeoutMs: 120,
    replicationCommitTimeoutMs: 180,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:p1-5node-ho";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
    const p1 = await nodeA.board.post({
      scopeId,
      author: { handle: "a-coord" },
      to: ["all"],
      kind: "brief",
      summary: "Committed seq 1 across 5 nodes",
    });
    assert.equal(p1.event.seq, 1);
    await nodeA.coordinator.replicateOnce(scopeId);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 1);

    // Asymmetric partition: A can ONLY reach B (not C, D, E). B can reach everyone.
    for (const remote of ["node-c", "node-d", "node-e"]) {
      cluster.network.blockLink("node-a", remote);
      cluster.network.blockLink(remote, "node-a");
    }

    // A attempts seq 2: only {A, B} (2 < quorum 3) -> fails with quorum_unavailable, leaving uncommitted seq 2!
    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "a-coord" },
          to: ["all"],
          kind: "msg",
          summary: "Uncommitted seq 2 on {A, B} only",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(nodeA.board.store.loadScopeSync(undefined, scopeId).headSeq, 2);
    assert.equal(nodeA.board.read({ scopeId, since: 0 }).headSeq, 1);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 1);

    // Block B -> {C, D, E} append_entries (while allowing request_vote so B wins election at term 2
    // and simulates B crashing right after winning before replicating seq 2 to C/D/E!)
    cluster.network.setInterceptor(async (from, to, req, proceed) => {
      if (
        from === "node-b" &&
        (to === "node-c" || to === "node-d" || to === "node-e") &&
        req.type === "append_entries"
      ) {
        throw new ManagedPtyError("peer_unreachable", "simulated crash before replicating to C/D/E");
      }
      return proceed(req);
    });

    // Cross-node handover A -> B OMITTING toHandle/toMemberId!
    const snap = await nodeA.coordinator.handover(scopeId, {
      toNodeId: "node-b",
      timeoutMs: 800,
    });
    assert.equal(snap.toNodeId, "node-b");
    assert.equal(snap.term, 2);
    assert.equal(snap.headSeq, 2);
    // MUST NOT force commitSeq = 2 without Quorum!
    assert.equal(snap.commitSeq, 1, "handover must NOT force commitSeq past real Quorum");
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 1);
    // MUST preserve/return B's actual leaderHandle/leaderMemberId instead of clobbering to undefined!
    assert.equal(snap.toHandle, "b-coord");
    assert.equal(snap.toMemberId, "mbr_b");
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).leaderHandle, "b-coord");
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).leaderMemberId, "mbr_b");

    // Now B crashes; {C, D, E} elect C at term 3 WITHOUT uncommitted seq 2, and C commits a new seq 2!
    cluster.network.setInterceptor(undefined);
    cluster.network.kill("node-b");
    cluster.network.heal("node-a");
    fakeNow += 10_000;

    const electC = await nodeC.coordinator.startElection(scopeId);
    assert.equal(electC.won, true);
    assert.equal(electC.term, 3);
    const p2c = await nodeC.board.post({
      scopeId,
      author: { handle: "c-coord" },
      to: ["all"],
      kind: "msg",
      summary: "Authoritative seq 2 by C in term 3",
      expectedTerm: 3,
    });
    assert.equal(p2c.event.seq, 2);

    // Because A did NOT wrongly persist commitSeq=2 during handover, A cleanly truncates uncommitted seq 2 and heals!
    await nodeC.coordinator.replicateOnce(scopeId);
    const bytesC = readFileSync(boardJsonlPath(nodeC.stateDir, scopeId), "utf8");
    assert.equal(readFileSync(boardJsonlPath(nodeA.stateDir, scopeId), "utf8"), bytesC);
    assert.equal(nodeA.coordinator.getLeadershipState(scopeId).commitSeq, 2);
  } finally {
    cluster.cleanup();
  }
});

test("18. [P1 #5] handleAppendEntries never blocks on stalled/missing fetchArtifact and prunes orphaned pendingArtifacts on truncation", async () => {
  let fakeNow = 90_000;
  const cluster = createMemoryCluster({
    label: "p1-nonblocking-art",
    nodes: [
      { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
      { nodeId: "node-b", role: "voter" },
      { nodeId: "node-c", role: "voter" },
    ],
    autoStartTimers: false,
    heartbeatMs: 100,
    leaseMs: 400,
    rpcTimeoutMs: 1200,
    replicationCommitTimeoutMs: 500,
    now: () => fakeNow,
  });

  try {
    const scopeId = "ws:p1-art-nonblock";
    const nodeA = cluster.nodes.get("node-a")!;
    const nodeB = cluster.nodes.get("node-b")!;
    const nodeC = cluster.nodes.get("node-c")!;

    assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);

    // Stall EVERY fetch_artifact RPC for 900ms and then fail — far longer than heartbeat/lease budget!
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      if (req.type === "fetch_artifact") {
        await sleep(900);
        throw new ManagedPtyError("peer_rpc_timeout", "simulated stalled artifact peer");
      }
      return proceed(req);
    });

    const bigBody = "Z".repeat(5500);
    const postStart = Date.now();
    const p1 = await nodeA.board.post({
      scopeId,
      author: { handle: "next" },
      to: ["all"],
      kind: "done",
      summary: "Large event whose artifact fetch stalls",
      body: bigBody,
    });
    const postElapsed = Date.now() - postStart;
    assert.equal(p1.event.seq, 1);
    assert.equal(p1.event.payloadRef, "artifacts/1.md");
    assert.ok(
      postElapsed < 400,
      `post/append_entries MUST NOT block on 900ms fetch_artifact (took ${postElapsed}ms)`,
    );

    // Subsequent heartbeat MUST also stay fast (< 250ms) even while artifacts/1.md is pending/in-flight!
    const hbStart = Date.now();
    const hb = await nodeA.coordinator.replicateOnce(scopeId);
    const hbElapsed = Date.now() - hbStart;
    assert.equal(hb.quorumAcked, true);
    assert.ok(
      hbElapsed < 250,
      `heartbeat append_entries MUST stay non-blocking (took ${hbElapsed}ms)`,
    );

    // Now test pruning orphaned pendingArtifacts on log truncation:
    // Switch interceptor to fail fetch_artifact immediately for artifacts/2.md
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      if (req.type === "fetch_artifact" && req.payloadRef === "artifacts/2.md") {
        return {
          type: "fetch_artifact",
          found: false,
          payloadRef: req.payloadRef,
          reason: "not_found",
        };
      }
      return proceed(req);
    });

    // Clear artifacts/1.md by letting normal fetch succeed for seq 1
    assert.equal(await nodeB.coordinator.waitForPendingArtifacts(scopeId, { timeoutMs: 2500 }), true);

    // Partition A+B from C? Actually simulate an uncommitted >4KB seq 2 replicated ONLY to B (not C)
    // by sending append_entries for seq 2 directly to B after isolating A from C:
    cluster.network.blockLink("node-a", "node-c");
    cluster.network.blockLink("node-c", "node-a");
    // Also isolate A from B briefly so post fails Quorum, then manually replicate uncommitted seq 2 to B via B's handlePeerRpc
    cluster.network.blockLink("node-a", "node-b");
    cluster.network.blockLink("node-b", "node-a");

    await assert.rejects(
      () =>
        nodeA.board.post({
          scopeId,
          author: { handle: "next" },
          to: ["all"],
          kind: "done",
          summary: "Uncommitted large seq 2",
          body: "Q".repeat(5200),
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.deepEqual(nodeA.board.read({ scopeId, seqs: [2], includeArtifacts: true }).events, []);
    const uncommittedEv2 = nodeA.board.store.getEventsAfter(scopeId, 1, 1)[0]!;
    assert.equal(uncommittedEv2.payloadRef, "artifacts/2.md");

    // Replicate uncommitted seq 2 to B (commitSeq stays 1); B queues artifacts/2.md in pendingArtifacts
    const appendUncommitted = await nodeB.coordinator.handlePeerRpc({
      type: "append_entries",
      scopeId,
      term: 1,
      leaderNodeId: "node-a",
      leaseMs: 400,
      prevLogSeq: 1,
      prevLogTerm: 1,
      entries: [uncommittedEv2],
      leaderCommitSeq: 1,
    });
    assert.equal(appendUncommitted.type, "append_entries");
    assert.equal(appendUncommitted.success, true);
    assert.ok(
      nodeB.coordinator.getPendingArtifacts(scopeId).includes("artifacts/2.md"),
      "B should track missing artifacts/2.md in pendingArtifacts",
    );

    // Majority {B, C} elects C at term 2 (note: B has uncommitted seq 2 at term 1, so force C to lead at term 2
    // via a fresh term 2 append_entries replacing seq 2 with a compact event without payloadRef)
    const truncRes = await nodeB.coordinator.handlePeerRpc({
      type: "append_entries",
      scopeId,
      term: 2,
      leaderNodeId: "node-c",
      leaseMs: 400,
      prevLogSeq: 1,
      prevLogTerm: 1,
      entries: [
        {
          seq: 2,
          ts: fakeNow + 100,
          scopeId,
          term: 2,
          originNodeId: "node-c",
          prevTerm: 1,
          author: { handle: "next" },
          to: ["all"],
          kind: "msg",
          summary: "Compact replacement seq 2 (no artifact)",
        },
      ],
      leaderCommitSeq: 2,
    });
    assert.equal(truncRes.type, "append_entries");
    assert.equal(truncRes.success, true);
    assert.deepEqual(
      nodeB.coordinator.getPendingArtifacts(scopeId),
      [],
      "orphaned artifacts/2.md MUST be pruned immediately upon log truncation",
    );
  } finally {
    cluster.cleanup();
  }
});

test("19. [P1 #6] Revoked MemberPrincipal calling all 4 board.leader_* / board.peer_rpc RPCs receives auth_token_revoked", async () => {
  const dir = makeTempDir("p1-revoked-member");
  const spawned: Array<{ envOverrides: Record<string, string>; triggerExit: (code?: number) => void }> = [];
  let nextPid = 41000;
  const spawner: PtySpawner = (opts) => {
    let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
    let exited = false;
    const triggerExit = (code = 0) => {
      if (exited) return;
      exited = true;
      exitCb?.({ exitCode: code, signal: null });
    };
    spawned.push({ envOverrides: { ...(opts.envOverrides ?? {}) }, triggerExit });
    return {
      pid: nextPid++,
      onData() {},
      onExit(cb) {
        exitCb = cb;
      },
      write() {},
      resize() {},
      kill() {
        triggerExit(0);
      },
    };
  };

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const rootClient = await ManagedPtyClient.connect({
      dir,
      clientId: "root-revoke-test",
      clientKind: "internal",
      principal: { role: "root" },
    });

    const ptySummary = await rootClient.spawn({
      command: "/bin/sh",
      cwd: dir,
      ownership: { handle: "worker-rev", rootWorkspaceId: "ws-revoke" },
    });
    const scopedToken = spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN!;
    assert.ok(scopedToken, "spawn must mint NEXTING_MEMBER_TOKEN");
    const scopeId = "ws:ws-revoke";

    const memberClient = await ManagedPtyClient.connect({
      dir,
      clientId: "member-revoke-test",
      clientKind: "cli",
      scopedToken,
    });

    try {
      // Stop the member PTY -> revokes MemberPrincipal while IPC socket stays open!
      await rootClient.stop(ptySummary.ptyId);

      // Coordinator has NEVER been instantiated on this standalone daemon!
      assert.equal(daemon.boardCoordinator, undefined);

      // ALL 4 new board.* RPCs MUST deterministically fail with auth_token_revoked
      await assert.rejects(
        () => memberClient.boardLeaderStatus({ scopeId }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
      );
      // Crucially, revoked member call MUST NOT have lazily instantiated boardCoordinator!
      assert.equal(
        daemon.boardCoordinator,
        undefined,
        "revoked member board.leader_status must NOT lazily instantiate boardCoordinator",
      );

      await assert.rejects(
        () =>
          memberClient.boardLeaderHandover({
            scopeId,
            toNodeId: "some-node",
            toHandle: "codex",
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
      );
      await assert.rejects(
        () => memberClient.boardLeaderStepDown({ scopeId }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
      );
      await assert.rejects(
        () =>
          memberClient.boardPeerRpc({
            request: {
              type: "fetch_artifact",
              scopeId,
              payloadRef: "artifacts/1.md",
            },
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
      );
    } finally {
      memberClient.close();
      rootClient.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("20. [P1 #7] Standalone daemon restart honors persisted leader.json (expectedTerm & dynamic leaderHandle) on very first board.post", async () => {
  const dir = makeTempDir("p1-standalone-restart");
  const scopeId = "ws:standalone-restart-fence";

  // 1. Daemon #1 executes same-node handover to term=2, leaderHandle="codex"
  const daemon1 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon1.start();
    const client1 = await ManagedPtyClient.connect({
      dir,
      clientId: "restart-1",
      clientKind: "internal",
      principal: { role: "root" },
    });
    try {
      const st = await client1.boardLeaderStatus({ scopeId });
      const ho = await client1.boardLeaderHandover({
        scopeId,
        toNodeId: st.state.nodeId,
        toHandle: "codex",
        expectedTerm: 1,
      });
      assert.equal(ho.snapshot.term, 2);
      assert.equal(ho.state.leaderHandle, "codex");
    } finally {
      client1.close();
    }
  } finally {
    await daemon1.stop();
  }

  // 2. Daemon #2 restarts fresh WITHOUT calling board.leader_status first:
  //    very first board.post with stale expectedTerm=1 MUST reject with stale_term!
  const daemon2 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon2.start();
    assert.equal(daemon2.boardCoordinator, undefined);
    const client2 = await ManagedPtyClient.connect({
      dir,
      clientId: "restart-2",
      clientKind: "internal",
      principal: { role: "root" },
    });
    try {
      await assert.rejects(
        () =>
          client2.boardPost({
            scopeId,
            author: { handle: "next" },
            to: ["all"],
            kind: "msg",
            summary: "Stale write immediately after restart",
            expectedTerm: 1,
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
      );
    } finally {
      client2.close();
    }
  } finally {
    await daemon2.stop();
  }

  // 3. Daemon #3 restarts fresh WITHOUT calling board.leader_status AND WITHOUT passing expectedTerm:
  //    "codex" MUST immediately be allowed to broadcast to "all" under hub_and_spoke and stamp term=2!
  const daemon3 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon3.start();
    assert.equal(daemon3.boardCoordinator, undefined);
    const client3 = await ManagedPtyClient.connect({
      dir,
      clientId: "restart-3",
      clientKind: "internal",
      principal: { role: "root" },
    });
    try {
      const ok = await client3.boardPost({
        scopeId,
        author: { handle: "codex" },
        to: ["all"],
        kind: "brief",
        summary: "Dynamic leaderHandle broadcast immediately after restart",
      });
      assert.equal(ok.event.term, 2);
      assert.equal(ok.event.seq, 2);
    } finally {
      client3.close();
    }
  } finally {
    await daemon3.stop();
  }

  // 4. Direct AgentBoardService (no daemon/coordinator attached) ALSO enforces persisted leader.json!
  const directBoard = new AgentBoardService({ stateDir: dir, stallCheckIntervalMs: 0 });
  try {
    await assert.rejects(
      () =>
        directBoard.post({
          scopeId,
          author: { handle: "codex" },
          to: ["all"],
          kind: "msg",
          summary: "Direct stale term",
          expectedTerm: 1,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
    );
    const directOk = await directBoard.post({
      scopeId,
      author: { handle: "codex" },
      to: ["all"],
      kind: "msg",
      summary: "Direct codex broadcast honoring persisted leader.json",
      expectedTerm: 2,
    });
    assert.equal(directOk.event.term, 2);
  } finally {
    directBoard.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("21. [P2 #1/#2/#3] Higher-term persistence on log_mismatch, colon nodeId/role/port validation, NaN RPC rejection, 413 connection:close, and authoritative member sync", async () => {
  // --- P2 #1: Higher term persisted BEFORE appendReplicatedEntries throws log_mismatch ---
  const p2Dir = makeTempDir("p2-checks");
  try {
    const store = new BoardStore({ stateDir: p2Dir });
    const coord = new DistributedBoardCoordinator({
      nodeId: "node-p2",
      peers: [{ nodeId: "node-leader", role: "voter" }],
      transport: {
        async send() {
          throw new Error("unused");
        },
      },
      store,
      autoStartTimers: false,
    });

    // Seed seq 1 in term 1 and mark committed
    const seedRes = await coord.handlePeerRpc({
      type: "append_entries",
      scopeId: "ws:p2-term",
      term: 1,
      leaderNodeId: "node-leader",
      leaseMs: 1000,
      prevLogSeq: 0,
      prevLogTerm: 0,
      entries: [
        {
          seq: 1,
          ts: 1000,
          scopeId: "ws:p2-term",
          term: 1,
          originNodeId: "node-leader",
          prevTerm: 0,
          author: { handle: "next" },
          to: [],
          kind: "msg",
          summary: "Committed seq 1",
        },
      ],
      leaderCommitSeq: 1,
    });
    assert.equal(seedRes.type, "append_entries");
    assert.equal(seedRes.success, true);

    // Send term=5 append_entries with malformed non-contiguous entry seq=99 -> throws log_mismatch,
    // yet term=5 MUST already be durably persisted in leader.json!
    await assert.rejects(
      () =>
        coord.handlePeerRpc({
          type: "append_entries",
          scopeId: "ws:p2-term",
          term: 5,
          leaderNodeId: "node-leader",
          leaseMs: 1000,
          prevLogSeq: 1,
          prevLogTerm: 1,
          entries: [
            {
              seq: 99,
              ts: 2000,
              scopeId: "ws:p2-term",
              term: 5,
              originNodeId: "node-leader",
              prevTerm: 1,
              author: { handle: "next" },
              to: [],
              kind: "msg",
              summary: "Bad non-contiguous seq",
            },
          ],
          leaderCommitSeq: 1,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "log_mismatch",
    );
    const persisted = store.readLeaderState("ws:p2-term");
    assert.equal(persisted?.currentTerm, 5, "higher term must be persisted before log_mismatch throw");
    coord.dispose();

    // --- P2 #2: Colon in nodeId, invalid nodeRole, and invalid port ---
    const parsedColonPeer = parseBoardPeerArg("mac:studio:node-1:voter:http://127.0.0.1:9001");
    assert.deepEqual(parsedColonPeer, {
      nodeId: "mac:studio:node-1",
      role: "voter",
      endpoint: "http://127.0.0.1:9001",
    });
    const parsedHttpsPeer = parseBoardPeerArg("us:east:witness:https://peer.example.com:8443/rpc");
    assert.deepEqual(parsedHttpsPeer, {
      nodeId: "us:east",
      role: "witness",
      endpoint: "https://peer.example.com:8443/rpc",
    });
    assert.throws(
      () => parseBoardPeerArg("mac:node-1:bogus:http://127.0.0.1:9001"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_peer",
    );
    assert.throws(
      () =>
        new DistributedBoardCoordinator({
          nodeId: "bad-role-node",
          nodeRole: "observer" as never,
          store,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_node",
    );
    assert.throws(
      () =>
        new BoardPeerNode({
          stateDir: p2Dir,
          nodeId: "bad-peer-node",
          nodeRole: "invalid_role" as never,
          authToken: "secret",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_node",
    );
    for (const badPort of ["-1", "65536", "12.5", "abc", "", true]) {
      assert.throws(
        () => validateBoardPeerPort(badPort),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_peer_port",
      );
    }
    assert.equal(validateBoardPeerPort("0"), 0);
    assert.equal(validateBoardPeerPort("65535"), 65535);

    // --- P2 #3a: Strict numeric RPC response validation (reject NaN / non-integer) ---
    assert.equal(
      isValidRpcResponse(
        { type: "append_entries", term: 1, success: true, matchSeq: NaN, responderNodeId: "n1" },
        "append_entries",
      ),
      false,
    );
    assert.equal(
      isValidRpcResponse(
        { type: "append_entries", term: 1, success: true, matchSeq: "5", responderNodeId: "n1" },
        "append_entries",
      ),
      false,
    );
    assert.equal(
      isValidRpcResponse(
        { type: "request_vote", term: -1, voteGranted: true, voterNodeId: "n1" },
        "request_vote",
      ),
      false,
    );

    // Real HTTP server returning malformed non-numeric matchSeq MUST be rejected by HttpBoardPeerTransport.send()
    const maliciousServer = http.createServer((_req, res) => {
      const payload = JSON.stringify({
        type: "append_entries",
        term: 1,
        success: true,
        matchSeq: "not-a-number",
        responderNodeId: "evil-peer",
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    });
    await new Promise<void>((resolve) => maliciousServer.listen(0, "127.0.0.1", resolve));
    const malPort = (maliciousServer.address() as AddressInfo).port;
    const clientTransport = new HttpBoardPeerTransport({
      authToken: "tok-p2",
      peerEndpoints: { "evil-peer": `http://127.0.0.1:${malPort}` },
    });
    try {
      await assert.rejects(
        () =>
          clientTransport.send("evil-peer", {
            type: "append_entries",
            scopeId: "ws:p2",
            term: 1,
            leaderNodeId: "n1",
            leaseMs: 500,
            prevLogSeq: 0,
            prevLogTerm: 0,
            entries: [],
            leaderCommitSeq: 0,
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_peer_rpc_response",
      );
    } finally {
      await new Promise<void>((resolve) => maliciousServer.close(() => resolve()));
    }

    // --- P2 #3b: HTTP 413 includes `connection: close` header ---
    const srvTransport = new HttpBoardPeerTransport({
      authToken: "tok-413",
      maxBodyBytes: 2048,
      handler: async () => ({
        type: "fetch_artifact",
        found: false,
        payloadRef: "artifacts/1.md",
      }),
    });
    const info = await srvTransport.start();
    try {
      const res413 = await fetch(info.rpcUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok-413",
        },
        body: JSON.stringify({
          type: "fetch_artifact",
          scopeId: "ws:413",
          payloadRef: "artifacts/1.md",
          pad: "X".repeat(4096),
        }),
      });
      assert.equal(res413.status, 413);
      assert.equal(res413.headers.get("connection")?.toLowerCase(), "close");
    } finally {
      await srvTransport.close();
    }

    // --- P2 #3c: registerMember invalidates membersSyncedPeers & leader snapshot wins over skewed updatedAt ---
    const cluster = createMemoryCluster({
      label: "p2-member-sync",
      nodes: [
        { nodeId: "node-a", role: "voter", defaultLeaderHandle: "next" },
        { nodeId: "node-b", role: "voter" },
        { nodeId: "node-c", role: "voter" },
      ],
      autoStartTimers: false,
    });
    try {
      const scopeId = "ws:p2-members";
      const nodeA = cluster.nodes.get("node-a")!;
      const nodeB = cluster.nodes.get("node-b")!;
      assert.equal((await nodeA.coordinator.startElection(scopeId)).won, true);
      // Initial sync marks peers as members-synced
      await nodeA.coordinator.replicateOnce(scopeId);

      // Register new member on leader WITHOUT calling board.post()
      await nodeA.board.registerMember({
        scopeId,
        handle: "late-worker",
        binding: { transport: "dsh_native", engine: "codex" },
        state: "idle_alive",
      });

      // Very next heartbeat (replicateOnce with 0 new log entries!) MUST sync late-worker to follower!
      await nodeA.coordinator.replicateOnce(scopeId);
      const bStatus = nodeB.board.status({ scopeId });
      assert.ok(
        bStatus.members.some((m) => m.handle === "late-worker"),
        "registerMember must invalidate membersSyncedPeers so next heartbeat syncs new member",
      );

      // Simulate clock skew on follower: follower has a far-future updatedAt on late-worker,
      // yet leader's authoritative snapshot MUST still win!
      const bScope = nodeB.board.store.loadScopeSync(undefined, scopeId);
      const skewedMember = bScope.members.get("late-worker")!;
      skewedMember.updatedAt = Date.now() + 999_999_999;
      skewedMember.state = "blocked";
      nodeB.board.store.persistScopeState(bScope, false);

      // Leader updates late-worker back to working -> replicates -> overwrites skewed follower state!
      await nodeA.board.registerMember({
        scopeId,
        handle: "late-worker",
        binding: { transport: "dsh_native", engine: "codex" },
        state: "working",
      });
      await nodeA.coordinator.replicateOnce(scopeId);
      assert.equal(
        nodeB.board.status({ scopeId }).members.find((m) => m.handle === "late-worker")?.state,
        "working",
        "authoritative leader membersSnapshot must win over skewed local updatedAt",
      );
    } finally {
      cluster.cleanup();
    }
  } finally {
    rmSync(p2Dir, { recursive: true, force: true });
  }
});

test("22. A follower waits for a committed prefix, including a commit-only heartbeat", async () => {
  const cluster = createMemoryCluster({
    label: "commit-notify",
    nodes: [{ nodeId: "a", role: "voter" }, { nodeId: "b", role: "voter" }],
    autoStartTimers: false,
  });
  try {
    const scopeId = "ws:commit-notify";
    const { coordinator, board } = cluster.nodes.get("b")!;
    const append = {
      type: "append_entries" as const, scopeId, leaderNodeId: "a", term: 1,
      leaseMs: 1000, prevLogSeq: 0, prevLogTerm: 0, leaderCommitSeq: 0,
      entries: [1, 2].map((seq) => ({
        scopeId, seq, term: 1, ts: seq, author: { handle: "next" },
        to: ["worker"], kind: "msg" as const, summary: "message " + seq,
      })),
    };
    const options = { scopeId, handle: "worker", mentionsOnly: true, since: 0 };
    const wake = board.wait({ ...options, timeoutMs: 1000 });
    await coordinator.handlePeerRpc(append);
    assert.equal(board.store.loadScopeSync(undefined, scopeId).headSeq, 2);
    assert.equal((await board.wait({ ...options, timeoutMs: 0 })).woke, false);
    await coordinator.handlePeerRpc({
      ...append, prevLogSeq: 2, prevLogTerm: 1, entries: [], leaderCommitSeq: 1,
    });
    const first = await wake;
    assert.equal(first.woke, true);
    assert.equal(first.headSeq, 1);
    assert.deepEqual(first.events.map((ev) => ev.seq), [1]);
    const second = board.wait({ ...options, since: 1, timeoutMs: 1000 });
    await coordinator.handlePeerRpc({
      ...append, prevLogSeq: 2, prevLogTerm: 1, entries: [], leaderCommitSeq: 2,
    });
    assert.deepEqual((await second).events.map((ev) => ev.seq), [2]);
  } finally {
    cluster.cleanup();
  }
});

test("23. An in-flight download cannot populate a replacement entry at the same path", async () => {
  const cluster = createMemoryCluster({
    label: "artifact-reuse",
    nodes: ["a", "b", "c"].map((nodeId) => ({ nodeId, role: "voter" as const })),
    autoStartTimers: false,
  });
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  try {
    const scopeId = "ws:artifact-reuse";
    const { coordinator, board } = cluster.nodes.get("b")!;
    const payloadRef = "artifacts/1.md";
    const requests: string[] = [];
    cluster.network.setInterceptor(async (_from, to, req, proceed) => {
      if (req.type !== "fetch_artifact") return proceed(req);
      requests.push(to);
      if (to === "a") await delayed;
      const content = to.repeat(5000);
      return {
        type: "fetch_artifact", found: true, content, payloadRef,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    });
    const append = (leaderNodeId: string, term: number) => coordinator.handlePeerRpc({
      type: "append_entries", scopeId, leaderNodeId, term, leaseMs: 1000,
      prevLogSeq: 0, prevLogTerm: 0, leaderCommitSeq: term === 1 ? 0 : 1,
      entries: [{
        scopeId, seq: 1, term, ts: term, author: { handle: "next" },
        to: ["worker"], kind: "msg", summary: "artifact", payloadRef, payloadBytes: 5000,
      }],
    });
    await append("a", 1);
    await waitFor(() => requests.length === 1);
    await append("c", 2);
    release();
    assert.equal(await coordinator.waitForPendingArtifacts(scopeId, { timeoutMs: 1500 }), true);
    assert.deepEqual(requests, ["a", "c"]);
    assert.equal(board.store.readArtifactContent(scopeId, payloadRef)?.content, "c".repeat(5000));
    const stale = await coordinator.handlePeerRpc({
      type: "fetch_artifact", scopeId, payloadRef, entryTerm: 1,
    });
    assert.equal(stale.type, "fetch_artifact");
    assert.equal(stale.found, false);
  } finally {
    release();
    cluster.cleanup();
  }
});

test("24. A quorum match of a prior-term tail is not a commit until a current-term entry commits", async () => {
  const cluster = createMemoryCluster({
    label: "prior-tail",
    nodes: [{ nodeId: "a", role: "voter" }, { nodeId: "b", role: "voter" }],
    autoStartTimers: false, leaseMs: 2000,
  });
  try {
    const scopeId = "ws:prior-tail";
    const { coordinator, board } = cluster.nodes.get("b")!;
    await coordinator.handlePeerRpc({
      type: "append_entries", scopeId, leaderNodeId: "a", term: 1,
      leaseMs: 1000, prevLogSeq: 0, prevLogTerm: 0, leaderCommitSeq: 0,
      entries: [{
        scopeId, seq: 1, term: 1, ts: 1, author: { handle: "next" },
        to: ["worker"], kind: "msg", summary: "old term",
      }],
    });
    assert.equal((await coordinator.startElection(scopeId, { force: true })).won, true);
    await assert.rejects(
      () => coordinator.replicateAndCommit(scopeId, { targetSeq: 1, timeoutMs: 60 }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(coordinator.getLeadershipState(scopeId).commitSeq, 0);
    assert.deepEqual(board.read({ scopeId, since: 0 }).events, []);
    await board.post({
      scopeId, author: { handle: "next" }, to: ["worker"], kind: "msg", summary: "new term",
    });
    assert.equal(coordinator.getLeadershipState(scopeId).commitSeq, 2);
    assert.deepEqual(board.read({ scopeId, since: 0 }).events.map((ev) => ev.seq), [1, 2]);
  } finally {
    cluster.cleanup();
  }
});

test("25. A delayed membership ACK cannot hide newer registrations, and a bogus voter ACK cannot count", async () => {
  const cluster = createMemoryCluster({
    label: "late-ack",
    nodes: [{ nodeId: "a", role: "voter" }, { nodeId: "b", role: "voter" }],
    autoStartTimers: false, leaseMs: 2000,
  });
  try {
    const scopeId = "ws:late-ack";
    const { coordinator, board } = cluster.nodes.get("a")!;
    const follower = cluster.nodes.get("b")!.board;
    assert.equal((await coordinator.startElection(scopeId)).won, true);
    const register = (handle: string) => board.registerMember({
      scopeId, handle, binding: { transport: "dsh_native", engine: "codex" }, state: "idle_alive",
    });
    await register("first");
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      const res = await proceed(req);
      if (req.type === "append_entries" && req.membersSnapshot) await register("second");
      return res;
    });
    await coordinator.replicateOnce(scopeId);
    cluster.network.setInterceptor(undefined);
    await coordinator.replicateOnce(scopeId);
    assert.deepEqual(follower.status({ scopeId }).members.map((m) => m.handle).sort(), ["first", "second"]);
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      const res = await proceed(req);
      if (res.type === "append_entries") return { ...res, matchSeq: res.matchSeq + 1 };
      return res;
    });
    assert.equal((await coordinator.replicateOnce(scopeId)).quorumAcked, false);
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      const res = await proceed(req);
      return res.type === "request_vote" ? { ...res, voterNodeId: "someone-else" } : res;
    });
    await assert.rejects(
      () => coordinator.handover(scopeId, { toNodeId: "a", toHandle: "new" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "quorum_unavailable",
    );
    assert.equal(board.store.loadScopeSync(undefined, scopeId).headSeq, 0);
  } finally {
    cluster.cleanup();
  }
});

test("26. A delayed transfer result cannot overwrite a later election", async () => {
  const cluster = createMemoryCluster({
    label: "stale-transfer",
    nodes: ["a", "b", "c"].map((nodeId) => ({
      nodeId, role: "voter" as const, defaultLeaderHandle: "leader-" + nodeId,
    })),
    autoStartTimers: false,
    leaseMs: 2000,
  });
  try {
    const scopeId = "ws:stale-transfer";
    const a = cluster.nodes.get("a")!.coordinator;
    const c = cluster.nodes.get("c")!.coordinator;
    assert.equal((await a.startElection(scopeId)).won, true);
    cluster.network.setInterceptor(async (_from, _to, req, proceed) => {
      const res = await proceed(req);
      if (res.type === "transfer_leader" && res.accepted) {
        await c.startElection(scopeId, { force: true });
        await c.replicateOnce(scopeId);
      }
      return res;
    });
    await assert.rejects(
      () => a.handover(scopeId, { toNodeId: "b" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "stale_term",
    );
    const state = a.getLeadershipState(scopeId);
    assert.equal(state.currentTerm, 3);
    assert.equal(state.leaderNodeId, "c");
    assert.equal(state.leaderHandle, "leader-c");
  } finally {
    cluster.cleanup();
  }
});
