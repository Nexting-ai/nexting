import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import { AgentBoardService, DistributedBoardCoordinator } from "../src/agent-board/index.js";

const scopeId = "ws:commit-boundary";
const post = {
  scopeId,
  author: { handle: "next" },
  to: ["worker"],
  kind: "brief" as const,
  summary: "Only after quorum",
  idempotencyKey: "retry-a",
};

function fixture() {
  const stateDir = mkdtempSync(path.join(tmpdir(), "commit-"));
  const board = new AgentBoardService({ stateDir, stallCheckIntervalMs: 0 });
  const coord = new DistributedBoardCoordinator({
    nodeId: "one",
    peers: [{ nodeId: "two", role: "voter" }],
    store: board.store,
    autoStartTimers: false,
    transport: { async send() { throw new Error("unexpected network call"); } },
  });
  coord.attachBoardService(board);
  let commitSeq = 0;
  const initial = coord.getLeadershipState(scopeId);
  coord.getLeadershipState = () => ({ ...initial, commitSeq, currentTerm: 1, role: "leader" });
  coord.assertLeaderWritable = () => ({ term: 1, nodeId: "one", prevTerm: 0 });
  return {
    board, coord,
    commit(seq: number) { commitSeq = seq; },
    close() {
      coord.dispose();
      board.dispose();
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

test("partial acknowledgement keeps staged records out of reads, waits, status and listings", async (t) => {
  const { board, coord, commit, close } = fixture();
  t.after(close);
  coord.replicateAndCommit = async () => ({ committed: true, commitSeq: 0, term: 1 });
  await assert.rejects(board.post(post), (e) => e instanceof ManagedPtyError && e.code === "quorum_unavailable");
  assert.equal(board.store.getLastLogMeta(scopeId).lastLogSeq, 1);
  for (const query of [{ since: 0 }, { seqs: [1], includeArtifacts: true }, { limit: 1 }]) {
    const read = board.read({ scopeId, ...query });
    assert.equal(read.headSeq, 0);
    assert.deepEqual(read.events, []);
  }
  assert.equal(board.status({ scopeId }).scope.headSeq, 0);
  assert.equal(board.listScopes().index.scopes.find((s) => s.scopeId === scopeId)?.headSeq, 0);
  const poll = { scopeId, handle: "worker", since: 0, timeoutMs: 0 };
  const immediate = await board.wait(poll);
  assert.equal(immediate.woke, false);
  assert.equal(immediate.headSeq, 0);
  const waiter = board.wait({ ...poll, timeoutMs: 1000 });
  const events = board.store.loadScopeSync(undefined, scopeId).events;
  board.notifyReplicated(scopeId, events);
  commit(1);
  board.notifyCommitted(scopeId, events);
  const result = await waiter;
  assert.equal(result.woke, true);
  assert.equal(result.events[0]?.summary, post.summary);
  coord.replicateAndCommit = async () => { throw new Error("already committed"); };
  assert.equal((await board.post(post)).deduplicated, true);
});

test("a reply for a replaced log entry cannot confirm the old post", async (t) => {
  const { board, coord, commit, close } = fixture();
  t.after(close);
  coord.replicateAndCommit = async () => {
    const events = board.store.loadScopeSync(undefined, scopeId).events;
    events[0] = { ...events[0]!, summary: "Replacement" };
    commit(1);
    return { committed: true, commitSeq: 1, term: 1 };
  };
  await assert.rejects(board.post(post), (e) => e instanceof ManagedPtyError && e.code === "stale_term");
});
