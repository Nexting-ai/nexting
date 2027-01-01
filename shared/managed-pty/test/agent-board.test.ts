import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_BOARD_LIMITS,
  BOARD_DISTRIBUTED_ERROR_CODES,
  BOARD_EVENT_KINDS,
  BOARD_LEADER_ROLES,
  BOARD_NODE_ROLES,
  isBoardCoordinatorHandle,
  isBoardHubTargetHandle,
  MANAGED_PTY_CAPABILITIES,
  ManagedPtyError,
  resolveAgentLaunchSpec,
  sanitizeBoardDisplayText,
  validateBoardHandle,
  validateBoardLeaderHandoverInput,
  validateBoardLeaderStatusInput,
  validateBoardLeaderStepDownInput,
  validateBoardListScopesInput,
  validateBoardNodeId,
  validateBoardPeerDescriptor,
  validateBoardPeerRpcRequest,
  validateBoardPostInput,
  validateBoardReadInput,
  validateBoardReadSessionInput,
  validateBoardRegisterMemberInput,
  validateBoardResolveInput,
  validateBoardScopeId,
  validateBoardStatusInput,
  validateBoardSyncSessionDirectoryInput,
  validateBoardWaitInput,
  validateBoardWakeSessionInput,
  BOARD_WAKE_SESSION_BLOCKED_REASONS,
  type BoardMemberCursors,
} from "../src/index.js";
import * as clientEntry from "../src/client.js";

test("MANAGED_PTY_CAPABILITIES advertises agent_board and client entrypoint re-exports validators", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("agent_board"));
  assert.equal(typeof clientEntry.validateBoardScopeId, "function");
  assert.equal(typeof clientEntry.validateBoardHandle, "function");
  assert.equal(typeof clientEntry.validateBoardPostInput, "function");
  assert.equal(typeof clientEntry.validateBoardReadInput, "function");
  assert.equal(typeof clientEntry.validateBoardWaitInput, "function");
  assert.equal(isBoardCoordinatorHandle("next"), true);
  assert.equal(isBoardCoordinatorHandle("coordinator"), true);
  assert.equal(isBoardCoordinatorHandle("worker-a"), false);
  assert.equal(isBoardHubTargetHandle("root"), true);
  assert.equal(isBoardHubTargetHandle("system"), false);
});

test("validateBoardScopeId accepts safe scope IDs and rejects traversal/control chars", () => {
  assert.equal(validateBoardScopeId("global-main"), "global-main");
  assert.equal(validateBoardScopeId("ws:bench-0123456789abcdef"), "ws:bench-0123456789abcdef");
  assert.equal(validateBoardScopeId("ws:project_1.alpha"), "ws:project_1.alpha");

  const badScopes: unknown[] = [
    "",
    " ",
    " global-main",
    "global-main ",
    "../escape",
    "ws:../escape",
    "ws:a..b",
    "ws:a/b",
    "ws:a\\b",
    "ws:bad\nline",
    "ws:bad\x00nul",
    "ws:bad\x1besc",
    "ws:",
    "ws:.hidden",
    "ws::double",
    ".leading-dot",
    "trailing-dot.",
    "a".repeat(AGENT_BOARD_LIMITS.maxScopeIdLength + 1),
    123,
    null,
  ];
  for (const bad of badScopes) {
    assert.throws(
      () => validateBoardScopeId(bad),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_scope",
      `expected rejection for scope ${JSON.stringify(bad)}`,
    );
  }
});

test("validateBoardHandle enforces safe syntax and reserves broadcast handle 'all'", () => {
  assert.equal(validateBoardHandle("next"), "next");
  assert.equal(validateBoardHandle("worker_1.alpha-2"), "worker_1.alpha-2");
  assert.equal(validateBoardHandle("all", { allowBroadcast: true }), "all");

  assert.throws(
    () => validateBoardHandle("all"),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_handle",
  );

  const badHandles: unknown[] = [
    "",
    "@next",
    "next ",
    "../root",
    "a/b",
    "a\\b",
    "a..b",
    "a:b",
    "bad\tchar",
    "bad\x00char",
    "h".repeat(AGENT_BOARD_LIMITS.maxHandleLength + 1),
    undefined,
  ];
  for (const bad of badHandles) {
    assert.throws(
      () => validateBoardHandle(bad),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_handle",
      `expected rejection for handle ${JSON.stringify(bad)}`,
    );
  }
});

test("validateBoardPostInput validates structured routing, summary, refs, body, and idempotencyKey", () => {
  const ok = validateBoardPostInput({
    scopeId: "ws:bench-1",
    author: { handle: "next", sessionId: "sess-1" },
    to: ["worker-1", "worker-1", "all"],
    kind: "brief",
    summary: "Run unit tests",
    body: "Detailed instructions\nline 2",
    refs: ["#1", "file:src/index.ts"],
    idempotencyKey: "dispatch:op-1",
  });
  assert.deepEqual(ok.to, ["worker-1", "all"]);
  assert.equal(ok.summary, "Run unit tests");

  // Reject invalid author handle ("all" forbidden as author)
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "all" },
        to: ["worker-1"],
        kind: "msg",
        summary: "hi",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_handle",
  );

  // Reject oversized summary
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "next" },
        to: ["worker-1"],
        kind: "msg",
        summary: "x".repeat(AGENT_BOARD_LIMITS.maxSummaryLength + 1),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );

  // Reject control chars in summary / refs / NUL in body
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "next" },
        to: [],
        kind: "system_fact",
        summary: "bad\x1b[31mcolor",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "next" },
        to: [],
        kind: "msg",
        summary: "ok",
        body: "contains\x00nul",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "next" },
        to: [],
        kind: "msg",
        summary: "ok",
        refs: Array.from({ length: AGENT_BOARD_LIMITS.maxRefs + 1 }, (_, i) => `#${i + 1}`),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:bench-1",
        author: { handle: "next" },
        to: [],
        kind: "unknown_kind",
        summary: "ok",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );
});

test("validateBoardReadInput, validateBoardWaitInput, register_member, status, list_scopes enforce bounds", () => {
  const r = validateBoardReadInput({ scopeId: "global-main", since: 0, seqs: [1, 2], limit: 20 });
  assert.equal(r.limit, 20);
  assert.equal(r.includeArtifacts, false);

  assert.throws(
    () => validateBoardReadInput({ scopeId: "global-main", since: -1 }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_read",
  );
  assert.throws(
    () => validateBoardReadInput({ scopeId: "global-main", seqs: [0] }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_read",
  );
  assert.throws(
    () => validateBoardReadInput({ scopeId: "global-main", limit: 9999 }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_read",
  );

  const w = validateBoardWaitInput({ scopeId: "global-main", since: 10, handle: "worker-a" });
  assert.equal(w.mentionsOnly, false);
  assert.equal(w.timeoutMs, AGENT_BOARD_LIMITS.defaultWaitTimeoutMs);

  assert.throws(
    () => validateBoardWaitInput({ scopeId: "global-main", since: -5, handle: "worker-a" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wait",
  );
  assert.throws(
    () => validateBoardWaitInput({ scopeId: "global-main", since: 1, handle: "worker-a", timeoutMs: 999_999 }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wait",
  );

  const reg = validateBoardRegisterMemberInput({
    scopeId: "ws:demo",
    handle: "claude-1",
    ownerHandle: "next",
    accessProfile: "workspace_write",
    binding: { transport: "managed_pty", engine: "claude", ptyId: "pty_1" },
    scopeMeta: { title: "Demo", routingPolicy: "hub_and_spoke" },
  });
  assert.equal(reg.binding.transport, "managed_pty");
  assert.equal(reg.scopeMeta?.routingPolicy, "hub_and_spoke");

  assert.throws(
    () =>
      validateBoardRegisterMemberInput({
        scopeId: "ws:demo",
        handle: "claude-1",
        binding: { transport: "ssh_tunnel" },
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_member",
  );

  assert.deepEqual(validateBoardStatusInput({ scopeId: "global-main" }), { scopeId: "global-main" });
  assert.deepEqual(validateBoardListScopesInput(undefined), {});
  assert.deepEqual(validateBoardListScopesInput({ accountKey: "acct-1" }), { accountKey: "acct-1" });
});

test("BOARD_EVENT_KINDS includes 'nudge' and BoardMemberCursors supports optional lastNudgedSeq", () => {
  assert.ok(BOARD_EVENT_KINDS.includes("nudge"));

  const nudgePost = validateBoardPostInput({
    scopeId: "ws:nudge-check",
    author: { handle: "system" },
    to: ["worker-1"],
    kind: "nudge",
    summary: "Turn ended without a board update for #3; nudged worker-1",
    refs: ["#3"],
    idempotencyKey: "nudge:worker-1:3",
  });
  assert.equal(nudgePost.kind, "nudge");
  assert.deepEqual(nudgePost.to, ["worker-1"]);
  assert.deepEqual(nudgePost.refs, ["#3"]);

  const cursorsWithoutNudge: BoardMemberCursors = {
    lastDeliveredSeq: 3,
    lastReadSeq: 0,
    lastPostSeq: 0,
    lastActivityAt: 1000,
  };
  const cursorsWithNudge: BoardMemberCursors = {
    ...cursorsWithoutNudge,
    lastNudgedSeq: 3,
  };
  assert.equal(cursorsWithoutNudge.lastNudgedSeq, undefined);
  assert.equal(cursorsWithNudge.lastNudgedSeq, 3);
});

test("distributed consensus types, expectedTerm, error codes, and peer RPC validators enforce strict bounds", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("agent_board_distributed"));
  assert.deepEqual([...BOARD_NODE_ROLES], ["voter", "witness", "learner"]);
  assert.deepEqual([...BOARD_LEADER_ROLES], ["leader", "follower", "candidate"]);
  for (const code of [
    "stale_term",
    "not_leader",
    "lease_expired",
    "log_mismatch",
    "quorum_unavailable",
    "handover_rejected",
  ] as const) {
    assert.ok(BOARD_DISTRIBUTED_ERROR_CODES.includes(code));
  }

  // BoardPostInput optional expectedTerm
  const fencedPost = validateBoardPostInput({
    scopeId: "ws:dist-1",
    author: { handle: "next" },
    to: ["worker-1"],
    kind: "brief",
    summary: "Fenced write",
    expectedTerm: 3,
  });
  assert.equal(fencedPost.expectedTerm, 3);
  assert.throws(
    () =>
      validateBoardPostInput({
        scopeId: "ws:dist-1",
        author: { handle: "next" },
        to: [],
        kind: "msg",
        summary: "bad term",
        expectedTerm: -1,
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_post",
  );

  // Node ID & peer descriptor validation
  assert.equal(validateBoardNodeId("node-mac-1"), "node-mac-1");
  assert.throws(
    () => validateBoardNodeId("../evil"),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_node",
  );
  const peer = validateBoardPeerDescriptor({
    nodeId: "node-vm-2",
    role: "witness",
    label: "Cloud Witness",
    endpoint: "http://127.0.0.1:4102",
  });
  assert.equal(peer.role, "witness");
  assert.throws(
    () => validateBoardPeerDescriptor({ nodeId: "node-vm-2", role: "invalid" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_peer",
  );

  // Leader status / handover / step-down validators
  assert.deepEqual(validateBoardLeaderStatusInput({ scopeId: "ws:dist-1" }), {
    scopeId: "ws:dist-1",
  });
  const ho = validateBoardLeaderHandoverInput({
    scopeId: "ws:dist-1",
    toNodeId: "node-vm-2",
    toHandle: "codex",
    expectedTerm: 2,
    timeoutMs: 2500,
  });
  assert.equal(ho.toNodeId, "node-vm-2");
  assert.equal(ho.toHandle, "codex");
  assert.equal(ho.expectedTerm, 2);

  const sd = validateBoardLeaderStepDownInput({
    scopeId: "ws:dist-1",
    expectedTerm: 2,
    reason: "maintenance",
  });
  assert.equal(sd.expectedTerm, 2);

  // Peer RPC discriminated union validation
  const rv = validateBoardPeerRpcRequest({
    type: "request_vote",
    scopeId: "ws:dist-1",
    term: 2,
    candidateNodeId: "node-b",
    lastLogSeq: 10,
    lastLogTerm: 1,
    force: true,
  });
  assert.equal(rv.type, "request_vote");
  assert.equal(rv.force, true);

  const ae = validateBoardPeerRpcRequest({
    type: "append_entries",
    scopeId: "ws:dist-1",
    term: 2,
    leaderNodeId: "node-b",
    leaseMs: 1000,
    prevLogSeq: 0,
    prevLogTerm: 0,
    leaderCommitSeq: 1,
    entries: [
      {
        seq: 1,
        ts: 12345,
        scopeId: "ws:dist-1",
        term: 2,
        originNodeId: "node-b",
        prevTerm: 0,
        author: { handle: "next" },
        to: ["worker-1"],
        kind: "brief",
        summary: "Replicated",
      },
    ],
  });
  assert.equal(ae.type, "append_entries");
  assert.equal(ae.entries.length, 1);
  assert.equal(ae.entries[0]!.term, 2);

  const tl = validateBoardPeerRpcRequest({
    type: "transfer_leader",
    scopeId: "ws:dist-1",
    term: 2,
    fromNodeId: "node-a",
    toNodeId: "node-b",
    toHandle: "codex",
    headSeq: 1,
    headTerm: 2,
  });
  assert.equal(tl.type, "transfer_leader");

  const fa = validateBoardPeerRpcRequest({
    type: "fetch_artifact",
    scopeId: "ws:dist-1",
    payloadRef: "artifacts/1.md",
  });
  assert.equal(fa.type, "fetch_artifact");

  // Reject path traversal in fetch_artifact
  assert.throws(
    () =>
      validateBoardPeerRpcRequest({
        type: "fetch_artifact",
        scopeId: "ws:dist-1",
        payloadRef: "../leader.json",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_artifact_ref",
  );
});

test("session_title_discovery protocol validators enforce metadata sanitization, bounds, and clamping", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("session_title_discovery"));
  assert.equal(typeof clientEntry.validateBoardSyncSessionDirectoryInput, "function");
  assert.equal(typeof clientEntry.validateBoardResolveInput, "function");
  assert.equal(typeof clientEntry.validateBoardReadSessionInput, "function");

  // sanitizeBoardDisplayText strips control chars and caps length
  assert.equal(sanitizeBoardDisplayText("  hello\x00\x07\n\tworld  "), "hello world");
  assert.equal(sanitizeBoardDisplayText("a".repeat(250), 200)?.length, 200);
  assert.equal(sanitizeBoardDisplayText("   \x00\x07  "), undefined);

  // Extended BoardRegisterMemberInput fields
  const reg = validateBoardRegisterMemberInput({
    scopeId: "ws:bench-1",
    handle: "codex-1",
    binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_1" },
    displayTitle: "  1\t\x07  ",
    conversationId: "nc-1",
    workspaceName: "nexting-e2e-ws",
    workspaceRoot: "/tmp/ws",
    sidebarOrder: 0,
    sessionKind: "top_level_user",
  });
  assert.equal(reg.displayTitle, "1");
  assert.equal(reg.conversationId, "nc-1");
  assert.equal(reg.workspaceName, "nexting-e2e-ws");
  assert.equal(reg.workspaceRoot, "/tmp/ws");
  assert.equal(reg.sidebarOrder, 0);
  assert.equal(reg.sessionKind, "top_level_user");

  assert.throws(
    () =>
      validateBoardRegisterMemberInput({
        scopeId: "ws:bench-1",
        handle: "codex-1",
        binding: { transport: "managed_pty" },
        sidebarOrder: -1,
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_member",
  );
  assert.throws(
    () =>
      validateBoardRegisterMemberInput({
        scopeId: "ws:bench-1",
        handle: "codex-1",
        binding: { transport: "managed_pty" },
        sessionKind: "invalid_kind",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_member",
  );

  // BoardStatusInput includeHistory
  assert.deepEqual(validateBoardStatusInput({ scopeId: "ws:bench-1", includeHistory: true }), {
    scopeId: "ws:bench-1",
    includeHistory: true,
  });
  assert.throws(
    () => validateBoardStatusInput({ scopeId: "ws:bench-1", includeHistory: "yes" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_status",
  );

  // BoardSyncSessionDirectoryInput bounds & sanitization
  const synced = validateBoardSyncSessionDirectoryInput({
    scopeId: "ws:bench-1",
    syncedAt: 1700000000000,
    entries: [
      {
        conversationId: "nc-3",
        engine: "pi",
        nativeSessionId: "01a2c107-d645-7079-a096-69c6d11098f4",
        displayTitle: "3\x00\n",
        sidebarOrder: 0,
        workspaceName: "nexting-e2e-ws",
        workspaceRoot: "/tmp/ws",
        sessionKind: "top_level_user",
        resumable: true,
      },
    ],
  });
  assert.equal(synced.entries.length, 1);
  assert.equal(synced.entries[0]!.displayTitle, "3");

  // Reject empty entry without identifier
  assert.throws(
    () =>
      validateBoardSyncSessionDirectoryInput({
        scopeId: "ws:bench-1",
        entries: [{ displayTitle: "orphan" }],
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_session_directory",
  );

  // Reject > 500 entries
  assert.throws(
    () =>
      validateBoardSyncSessionDirectoryInput({
        scopeId: "ws:bench-1",
        entries: Array.from({ length: AGENT_BOARD_LIMITS.maxSessionDirectoryEntries + 1 }, (_, i) => ({
          conversationId: `nc-${i}`,
        })),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_session_directory",
  );

  // Reject > 512 KiB serialized directory
  assert.throws(
    () =>
      validateBoardSyncSessionDirectoryInput({
        scopeId: "ws:bench-1",
        entries: Array.from({ length: 480 }, (_, i) => ({
          conversationId: `nc-${i}-${"a".repeat(120)}`,
          nativeSessionId: "b".repeat(200),
          displayTitle: "c".repeat(200),
          workspaceName: "d".repeat(200),
          workspaceRoot: `/${"e".repeat(900)}`,
        })),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "session_directory_too_large",
  );

  // BoardResolveInput
  const resInput = validateBoardResolveInput({
    scopeId: "ws:bench-1",
    title: "  3\t ",
    engine: "pi",
    state: "paused",
    includeHistory: false,
  });
  assert.equal(resInput.title, "3");
  assert.equal(resInput.state, "paused");
  assert.throws(
    () => validateBoardResolveInput({ scopeId: "ws:bench-1", title: "   " }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_resolve",
  );
  assert.throws(
    () => validateBoardResolveInput({ scopeId: "ws:bench-1", title: "3", state: "unknown" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_resolve",
  );

  // BoardReadSessionInput clamping & validation
  const readSessDefault = validateBoardReadSessionInput({ scopeId: "ws:bench-1", title: "3" });
  assert.equal(readSessDefault.lines, 80);
  assert.equal(readSessDefault.maxBytes, 16384);
  assert.equal(readSessDefault.state, "all");

  const readSessClamped = validateBoardReadSessionInput({
    scopeId: "ws:bench-1",
    target: "pi-123",
    lines: 999,
    maxBytes: 999999,
  });
  assert.equal(readSessClamped.lines, 200);
  assert.equal(readSessClamped.maxBytes, 16384);

  const readSessMinClamped = validateBoardReadSessionInput({
    scopeId: "ws:bench-1",
    target: "pi-123",
    lines: 0,
    maxBytes: -5,
  });
  assert.equal(readSessMinClamped.lines, 1);
  assert.equal(readSessMinClamped.maxBytes, 1);

  assert.throws(
    () => validateBoardReadSessionInput({ scopeId: "ws:bench-1" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_read_session",
  );

  // resolveAgentLaunchSpec forwards displayTitle / conversationId / workspaceName / workspaceRoot / sidebarOrder
  const spec = resolveAgentLaunchSpec({
    engine: "codex",
    cwd: "/tmp/ws",
    metadata: {
      label: "1",
      displayTitle: "1",
      conversationId: "nc-1",
      workspaceName: "nexting-e2e-ws",
      workspaceRoot: "/tmp/ws",
      sidebarOrder: 0,
      workspaceId: "bench-1",
    },
  });
  assert.equal(spec.metadata.displayTitle, "1");
  assert.equal(spec.metadata.conversationId, "nc-1");
  assert.equal(spec.metadata.workspaceName, "nexting-e2e-ws");
  assert.equal(spec.metadata.workspaceRoot, "/tmp/ws");
  assert.equal(spec.metadata.sidebarOrder, 0);
});

test("session_sibling_wake capability and validateBoardWakeSessionInput enforce bounds and exports", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("session_sibling_wake"));
  assert.equal(typeof clientEntry.validateBoardWakeSessionInput, "function");
  assert.deepEqual([...BOARD_WAKE_SESSION_BLOCKED_REASONS], [
    "external_occupied",
    "dual_conflict",
    "occupancy_probe_failed",
    "not_resumable",
    "unsupported_engine",
    "human_intervened",
  ]);

  const okTitle = validateBoardWakeSessionInput({
    scopeId: "ws:bench-1",
    title: "  3\t ",
    engine: "pi",
    prompt: "  Run tests\nwith details  ",
    kind: "brief",
    refs: ["#1", " #2 "],
    idempotencyKey: "wake-1",
    reuseIfRunning: true,
  });
  assert.equal(okTitle.title, "3");
  assert.equal(okTitle.engine, "pi");
  assert.equal(okTitle.prompt, "Run tests\nwith details");
  assert.equal(okTitle.kind, "brief");
  assert.deepEqual(okTitle.refs, ["#1", "#2"]);
  assert.equal(okTitle.idempotencyKey, "wake-1");
  assert.equal(okTitle.reuseIfRunning, true);

  const okTarget = validateBoardWakeSessionInput({
    scopeId: "ws:bench-1",
    target: "pi-123",
  });
  assert.equal(okTarget.target, "pi-123");
  assert.equal(okTarget.prompt, undefined);

  // Reject missing title and target
  assert.throws(
    () => validateBoardWakeSessionInput({ scopeId: "ws:bench-1" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
  // Reject empty prompt or oversized prompt (> 64 KiB) or NUL in prompt
  assert.throws(
    () => validateBoardWakeSessionInput({ scopeId: "ws:bench-1", title: "3", prompt: "   " }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
  assert.throws(
    () =>
      validateBoardWakeSessionInput({
        scopeId: "ws:bench-1",
        title: "3",
        prompt: "a".repeat(AGENT_BOARD_LIMITS.maxWakePromptBytes + 1),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
  assert.throws(
    () =>
      validateBoardWakeSessionInput({
        scopeId: "ws:bench-1",
        title: "3",
        prompt: "hello\0world",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
  // Reject invalid kind or reuseIfRunning
  assert.throws(
    () =>
      validateBoardWakeSessionInput({
        scopeId: "ws:bench-1",
        title: "3",
        kind: "system_fact",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
  assert.throws(
    () =>
      validateBoardWakeSessionInput({
        scopeId: "ws:bench-1",
        title: "3",
        reuseIfRunning: "yes",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_board_wake_session",
  );
});
