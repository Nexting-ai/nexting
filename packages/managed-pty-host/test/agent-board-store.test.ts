import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  BOARD_MAX_RESPONSE_BYTES,
  BoardStore,
  deriveBoardAccountHash,
  deriveBoardScopeDirName,
} from "../src/agent-board/index.js";

function makeTempStateDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), `board-store-${prefix}-`));
}

test("two-layer physical isolation, monotonic seq, idempotency dedup, and zero body leakage in scope-index.json", async () => {
  const stateDir = makeTempStateDir("iso");
  try {
    let now = 1_700_000_000_000;
    const store = new BoardStore({ stateDir, clock: () => ++now });

    store.upsertMember({
      accountKey: "acct-alpha",
      scopeId: "ws:bench-1",
      handle: "next",
      binding: { transport: "dsh_native" },
      scopeMeta: { title: "Alpha Bench", projectRoot: "/repo/alpha", deviceId: "dev-1" },
    });

    const first = store.appendEvent({
      accountKey: "acct-alpha",
      scopeId: "ws:bench-1",
      author: { handle: "next" },
      to: ["worker-a"],
      kind: "brief",
      summary: "SECRET_SUMMARY_ALPHA",
      body: "SECRET_BODY_ALPHA",
      idempotencyKey: "k-1",
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.event.seq, 1);
    assert.equal(first.headSeq, 1);

    // Duplicate idempotencyKey returns existing seq without incrementing headSeq
    const dup = store.appendEvent({
      accountKey: "acct-alpha",
      scopeId: "ws:bench-1",
      author: { handle: "next" },
      to: ["worker-a"],
      kind: "brief",
      summary: "CHANGED_SUMMARY",
      idempotencyKey: "k-1",
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.event.seq, 1);
    assert.equal(dup.event.summary, "SECRET_SUMMARY_ALPHA");
    assert.equal(dup.headSeq, 1);

    // Separate scope & separate account are physically isolated
    const secondScope = store.appendEvent({
      accountKey: "acct-alpha",
      scopeId: "ws:bench-2",
      author: { handle: "next" },
      to: [],
      kind: "system_fact",
      summary: "Scope 2 event",
    });
    assert.equal(secondScope.event.seq, 1);

    const otherAcct = store.appendEvent({
      accountKey: "acct-beta",
      scopeId: "ws:bench-1",
      author: { handle: "next" },
      to: [],
      kind: "system_fact",
      summary: "Beta account event",
    });
    assert.equal(otherAcct.event.seq, 1);

    // Verify physical layout & permissions
    const alphaHash = deriveBoardAccountHash("acct-alpha");
    const indexPath = path.join(stateDir, "boards", alphaHash, "scope-index.json");
    assert.ok(existsSync(indexPath));
    if (process.platform !== "win32") {
      assert.equal(statSync(indexPath).mode & 0o077, 0, "scope-index.json must be 0600");
    }

    // Zero message body / summary leakage in scope-index.json!
    const rawIndex = readFileSync(indexPath, "utf8");
    assert.doesNotMatch(rawIndex, /SECRET_SUMMARY_ALPHA/);
    assert.doesNotMatch(rawIndex, /SECRET_BODY_ALPHA/);

    const alphaIdx = store.listScopes("acct-alpha");
    assert.equal(alphaIdx.version, 1);
    assert.ok(alphaIdx.indexRevision >= 2);
    assert.equal(alphaIdx.scopes.length, 2);

    const betaIdx = store.listScopes("acct-beta");
    assert.equal(betaIdx.scopes.length, 1);
    assert.equal(betaIdx.scopes[0]!.scopeId, "ws:bench-1");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("torn trailing line crash recovery trims partial bytes and preserves exact headSeq + idempotency", () => {
  const stateDir = makeTempStateDir("torn");
  try {
    let now = 10_000;
    const store1 = new BoardStore({ stateDir, clock: () => ++now });
    store1.appendEvent({
      scopeId: "global-main",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Event 1",
      idempotencyKey: "ev-1",
    });
    store1.appendEvent({
      scopeId: "global-main",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Event 2",
      idempotencyKey: "ev-2",
    });

    const boardPath = path.join(
      stateDir,
      "boards",
      deriveBoardAccountHash(undefined),
      deriveBoardScopeDirName("global-main"),
      "board.jsonl",
    );
    // Simulate mid-write power loss leaving a partial JSON line without newline
    appendFileSync(boardPath, '{"seq":3,"ts":10003,"scopeId":"global-main","summary":"TRUNC', "utf8");

    // Reload in a brand-new BoardStore instance (simulated daemon restart)
    const store2 = new BoardStore({ stateDir, clock: () => ++now });
    const read = store2.readEvents({
      scopeId: "global-main",
      since: 0,
      limit: 50,
      includeArtifacts: false,
    });
    assert.equal(read.headSeq, 2);
    assert.equal(read.events.length, 2);
    assert.equal(read.events[1]!.summary, "Event 2");

    // Torn tail must have been cleanly truncated on disk
    const repairedText = readFileSync(boardPath, "utf8");
    assert.doesNotMatch(repairedText, /TRUNC/);

    // Persisted idempotencyKey survives restart
    const replay = store2.appendEvent({
      scopeId: "global-main",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Duplicate after restart",
      idempotencyKey: "ev-2",
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.event.seq, 2);

    // Next real append cleanly continues at seq 3
    const next = store2.appendEvent({
      scopeId: "global-main",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Event 3 after recovery",
    });
    assert.equal(next.event.seq, 3);
    assert.equal(next.headSeq, 3);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("bodies > 4096 UTF-8 bytes auto-externalize to artifacts/<seq>.md with confinement and on-demand hydration", () => {
  const stateDir = makeTempStateDir("artifact");
  try {
    const store = new BoardStore({ stateDir });
    const bigBody = "中".repeat(2000); // 6000 UTF-8 bytes > 4096
    const res = store.appendEvent({
      scopeId: "ws:big-payload",
      author: { handle: "next" },
      to: ["worker-a"],
      kind: "done",
      summary: "Completed analysis",
      body: bigBody,
    });

    assert.equal(res.event.body, undefined, "compact event must omit externalized body");
    assert.equal(res.event.payloadRef, "artifacts/1.md");
    assert.equal(res.event.payloadBytes, Buffer.byteLength(bigBody, "utf8"));

    const scopeDir = path.join(
      stateDir,
      "boards",
      deriveBoardAccountHash(undefined),
      deriveBoardScopeDirName("ws:big-payload"),
    );
    const jsonlRaw = readFileSync(path.join(scopeDir, "board.jsonl"), "utf8");
    assert.ok(jsonlRaw.length < 1024, "board.jsonl must stay compact");

    const artifactPath = path.join(scopeDir, "artifacts", "1.md");
    assert.ok(existsSync(artifactPath));
    if (process.platform !== "win32") {
      assert.equal(statSync(artifactPath).mode & 0o077, 0);
    }

    // Read without includeArtifacts stays compact
    const compact = store.readEvents({
      scopeId: "ws:big-payload",
      since: 0,
      limit: 10,
      includeArtifacts: false,
    });
    assert.equal(compact.events[0]!.body, undefined);
    assert.equal(compact.events[0]!.payloadRef, "artifacts/1.md");

    // Read with includeArtifacts hydrates exact UTF-8 content
    const hydrated = store.readEvents({
      scopeId: "ws:big-payload",
      since: 0,
      limit: 10,
      includeArtifacts: true,
    });
    assert.equal(hydrated.events[0]!.body, bigBody);

    // Path traversal / symlink artifact tampering is rejected fail-closed
    const scope = store.loadScopeSync(undefined, "ws:big-payload");
    assert.throws(
      () => store.readArtifact(scope, "../members.json"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_artifact_ref",
    );

    const outsideSecret = path.join(stateDir, "outside.txt");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    const symlinkArtifact = path.join(scopeDir, "artifacts", "99.md");
    symlinkSync(outsideSecret, symlinkArtifact);
    assert.throws(
      () => store.readArtifact(scope, "artifacts/99.md"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_board_path",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("members.json persists optional cursors.lastNudgedSeq cleanly and stays backwards-compatible when omitted", () => {
  const stateDir = makeTempStateDir("nudge-cursor");
  try {
    let now = 50_000;
    const store1 = new BoardStore({ stateDir, clock: () => ++now });
    store1.upsertMember({
      scopeId: "ws:nudge-persist",
      handle: "worker-a",
      binding: { transport: "managed_pty", ptyId: "pty_a" },
      state: "idle_alive",
    });

    const scope1 = store1.loadScopeSync(undefined, "ws:nudge-persist");
    const memberA = scope1.members.get("worker-a")!;
    assert.equal(memberA.cursors.lastNudgedSeq, undefined);

    // Backwards-compatible reload when lastNudgedSeq is omitted in members.json
    const storeLegacy = new BoardStore({ stateDir, clock: () => ++now });
    const legacyStatus = storeLegacy.getStatus(undefined, "ws:nudge-persist");
    assert.equal(legacyStatus.members[0]!.cursors.lastNudgedSeq, undefined);

    // Persist lastNudgedSeq and verify it survives restart and upsertMember
    memberA.cursors.lastDeliveredSeq = 4;
    memberA.cursors.lastNudgedSeq = 4;
    store1.persistScopeState(scope1, false);

    const store2 = new BoardStore({ stateDir, clock: () => ++now });
    const statusAfterReload = store2.getStatus(undefined, "ws:nudge-persist");
    assert.equal(statusAfterReload.members[0]!.cursors.lastDeliveredSeq, 4);
    assert.equal(statusAfterReload.members[0]!.cursors.lastNudgedSeq, 4);

    // Upserting metadata/state preserves lastNudgedSeq
    store2.upsertMember({
      scopeId: "ws:nudge-persist",
      handle: "worker-a",
      binding: { transport: "managed_pty", ptyId: "pty_a" },
      state: "working",
    });
    assert.equal(
      store2.getStatus(undefined, "ws:nudge-persist").members[0]!.cursors.lastNudgedSeq,
      4,
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("dangling symlink at board.jsonl pointing outside stateDir is rejected and creates ZERO files outside stateDir", () => {
  const outerDir = makeTempStateDir("dangling-outer");
  const stateDir = path.join(outerDir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const outsideTarget = path.join(outerDir, "escaped-board.jsonl");
  const outsideDirTarget = path.join(outerDir, "escaped-scope-dir");

  try {
    const scopeId = "ws:dangling-test";
    const accountHash = deriveBoardAccountHash(undefined);
    const scopeDir = path.join(stateDir, "boards", accountHash, deriveBoardScopeDirName(scopeId));
    mkdirSync(scopeDir, { recursive: true, mode: 0o700 });

    // Plant a dangling symlink at board.jsonl pointing to a non-existent file OUTSIDE stateDir
    const boardPath = path.join(scopeDir, "board.jsonl");
    symlinkSync(outsideTarget, boardPath);
    assert.equal(existsSync(outsideTarget), false);

    // 1. Fresh BoardStore must reject on load/append without creating outsideTarget
    const freshStore = new BoardStore({ stateDir });
    assert.throws(
      () =>
        freshStore.appendEvent({
          scopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "brief",
          summary: "Must not escape stateDir",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_board_path",
    );
    assert.equal(existsSync(outsideTarget), false, "dangling symlink must never create file outside stateDir");

    // 2. Cached scope where dangling symlink is planted AFTER initial load must STILL reject!
    const cachedScopeId = "ws:dangling-cached";
    const cachedStore = new BoardStore({ stateDir });
    cachedStore.upsertMember({
      scopeId: cachedScopeId,
      handle: "worker-1",
      binding: { transport: "dsh_native" },
    });
    const cachedScopeDir = path.join(
      stateDir,
      "boards",
      accountHash,
      deriveBoardScopeDirName(cachedScopeId),
    );
    const cachedBoardPath = path.join(cachedScopeDir, "board.jsonl");
    symlinkSync(outsideTarget, cachedBoardPath);
    assert.throws(
      () =>
        cachedStore.appendEvent({
          scopeId: cachedScopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "brief",
          summary: "Must not escape via cached scope",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_board_path",
    );
    assert.equal(existsSync(outsideTarget), false, "O_NOFOLLOW + lstatSync must block outside file creation");

    // 3. Dangling symlink at scopeDir itself must also be rejected cleanly
    const dirScopeId = "ws:dangling-dir";
    const danglingScopeDir = path.join(
      stateDir,
      "boards",
      accountHash,
      deriveBoardScopeDirName(dirScopeId),
    );
    symlinkSync(outsideDirTarget, danglingScopeDir);
    assert.throws(
      () =>
        freshStore.appendEvent({
          scopeId: dirScopeId,
          author: { handle: "next" },
          to: ["worker-1"],
          kind: "brief",
          summary: "Must not follow dangling scope dir",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_board_path",
    );
    assert.equal(existsSync(outsideDirTarget), false);
  } finally {
    rmSync(outerDir, { recursive: true, force: true });
  }
});

test("readEvents enforces <= 4 MiB response byte budget across multi-artifact hydration with clean contiguous truncation", () => {
  const stateDir = makeTempStateDir("budget");
  try {
    const store = new BoardStore({ stateDir });
    const bigArtifact = "A".repeat(1_600_000); // ~1.6 MB each; 5 events = ~8 MB > 4 MiB budget

    for (let i = 1; i <= 5; i++) {
      store.appendEvent({
        scopeId: "ws:big-read",
        author: { handle: "next" },
        to: ["worker-a"],
        kind: "done",
        summary: `Artifact result #${i}`,
        body: bigArtifact,
      });
    }

    const page1 = store.readEvents({
      scopeId: "ws:big-read",
      since: 0,
      limit: 100,
      includeArtifacts: true,
    });
    assert.equal(page1.headSeq, 5);
    assert.equal(page1.truncated, true);
    assert.equal(page1.events.length, 2, "2 x 1.6MB fits under 4 MiB; 3rd pushes over budget");
    assert.deepEqual(
      page1.events.map((e) => e.seq),
      [1, 2],
    );
    assert.ok(Buffer.byteLength(JSON.stringify(page1), "utf8") <= BOARD_MAX_RESPONSE_BYTES + 4096);

    // Paginating from the last returned seq retrieves the remaining contiguous batches cleanly
    const page2 = store.readEvents({
      scopeId: "ws:big-read",
      since: 2,
      limit: 100,
      includeArtifacts: true,
    });
    assert.equal(page2.headSeq, 5);
    assert.equal(page2.truncated, true);
    assert.deepEqual(
      page2.events.map((e) => e.seq),
      [3, 4],
    );

    const page3 = store.readEvents({
      scopeId: "ws:big-read",
      since: 4,
      limit: 100,
      includeArtifacts: true,
    });
    assert.equal(page3.headSeq, 5);
    assert.equal(page3.truncated, undefined);
    assert.deepEqual(
      page3.events.map((e) => e.seq),
      [5],
    );
    assert.equal(page3.events[0]!.body, bigArtifact);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("accountKey hashes normalize case-insensitively and isolate anonymous default from literal 'default'", () => {
  assert.equal(deriveBoardAccountHash("Acct-Alpha"), deriveBoardAccountHash("acct-alpha"));
  assert.equal(deriveBoardAccountHash("  ACCT-ALPHA  "), deriveBoardAccountHash("acct-alpha"));
  assert.notEqual(
    deriveBoardAccountHash(undefined),
    deriveBoardAccountHash("default"),
    "anonymous default must not collide with explicit accountKey 'default'",
  );
  assert.notEqual(deriveBoardAccountHash(""), deriveBoardAccountHash("default"));
});
