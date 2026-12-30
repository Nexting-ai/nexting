import assert from "node:assert/strict";
import test from "node:test";
import {
  isWorkspaceIsolationMode,
  MANAGED_PTY_CAPABILITIES,
  ManagedPtyError,
  validateWorkspaceGitRef,
  validateWorkspaceIsolationId,
  validateWorkspaceIsolationRequest,
  validateWorkspaceLabel,
  WORKSPACE_ISOLATION_MODES,
  type ServerMessage,
  type WorkspaceIsolationState,
} from "../src/index.js";
import {
  ManagedPtyManager,
  type PtyProcessExit,
  type PtyProcessHandle,
} from "../src/host.js";

test("MANAGED_PTY_CAPABILITIES advertises workspace_isolation and mode guards are strict", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("workspace_isolation"));
  assert.deepEqual(WORKSPACE_ISOLATION_MODES, ["inherit", "share", "branch"]);
  assert.equal(isWorkspaceIsolationMode("inherit"), true);
  assert.equal(isWorkspaceIsolationMode("share"), true);
  assert.equal(isWorkspaceIsolationMode("branch"), true);
  assert.equal(isWorkspaceIsolationMode("clone"), false);
  assert.equal(isWorkspaceIsolationMode(""), false);
  assert.equal(isWorkspaceIsolationMode(null), false);
});

test("validateWorkspaceGitRef accepts valid refs/branches and rejects injection & malformed payloads", () => {
  for (const valid of [
    "HEAD",
    "main",
    "origin/main",
    "feat/ws-1_2.3",
    "v1.2.3-rc1",
    "ac1219af9",
    "refs/heads/main",
  ]) {
    assert.equal(validateWorkspaceGitRef(valid, "baseRef"), valid);
    assert.equal(validateWorkspaceGitRef(valid, "branchName"), valid);
  }

  for (const invalid of [
    "",
    " ",
    "-f",
    "--upload-pack=evil",
    "HEAD..main",
    "../escape",
    "feat/..hidden",
    "a//b",
    "a/.b",
    "/leading",
    "trailing/",
    "trailing.",
    "branch.lock",
    "dir.lock/sub",
    "HEAD@{0}",
    "feat\x00null",
    "feat\r\ninject",
    "feat\ninject",
    "feat name",
    "feat;rm -rf",
    "HEAD~1",
    "HEAD^",
    "a:b",
    "a*b",
    "a?b",
    "a\\b",
    "x".repeat(201),
  ]) {
    assert.throws(
      () => validateWorkspaceGitRef(invalid, "baseRef"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_ref",
      `Expected baseRef rejection for ${JSON.stringify(invalid)}`,
    );
    assert.throws(
      () => validateWorkspaceGitRef(invalid, "branchName"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_branch",
      `Expected branchName rejection for ${JSON.stringify(invalid)}`,
    );
  }
});

test("validateWorkspaceLabel, validateWorkspaceIsolationId, and validateWorkspaceIsolationRequest fail closed", () => {
  assert.equal(validateWorkspaceLabel("  worker-1  "), "worker-1");
  for (const badLabel of ["", "   ", "a\0b", "a\nb", "a\rb", "a..b", "x".repeat(81)]) {
    assert.throws(
      () => validateWorkspaceLabel(badLabel),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_isolation",
    );
  }

  assert.equal(validateWorkspaceIsolationId("ws_abcdef123456"), "ws_abcdef123456");
  assert.equal(validateWorkspaceIsolationId("inherit:pty_abcdef123456"), "inherit:pty_abcdef123456");
  for (const badId of ["", "../etc", "ws_a/b", "ws_a..b", "evil_123", "ws_a\0b"]) {
    assert.throws(
      () => validateWorkspaceIsolationId(badId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_isolation",
    );
  }

  assert.deepEqual(
    validateWorkspaceIsolationRequest({
      mode: "share",
      baseRef: "origin/main",
      branchName: "nexting/ws-test",
      label: " worker ",
    }),
    {
      mode: "share",
      baseRef: "origin/main",
      branchName: "nexting/ws-test",
      label: "worker",
    },
  );

  for (const badReq of [null, undefined, "share", [], {}, { mode: "unknown" }]) {
    assert.throws(
      () => validateWorkspaceIsolationRequest(badReq),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_isolation",
    );
  }
});

test("ManagedPtyManager preserves, clones, and updates metadata.workspaceIsolation via setWorkspaceIsolation", async () => {
  const handles: Array<{
    exitCb?: (exit: PtyProcessExit) => void;
    handle: PtyProcessHandle;
  }> = [];

  const manager = new ManagedPtyManager({
    spawnPty: () => {
      const box: { exitCb?: (exit: PtyProcessExit) => void; handle: PtyProcessHandle } = {
        handle: {
          pid: 4242,
          onData() {},
          onExit(cb) {
            box.exitCb = cb;
          },
          write() {},
          resize() {},
          kill() {
            box.exitCb?.({ exitCode: 0, signal: null });
          },
        },
      };
      handles.push(box);
      return box.handle;
    },
  });

  try {
    const initialIso: WorkspaceIsolationState = {
      workspaceIsolationId: "ws_1122334455667788",
      mode: "share",
      requestedCwd: "/repo",
      resolvedCwd: "/state/workspaces/ws_1122334455667788",
      repoRoot: "/repo",
      baseRef: "HEAD",
      branchName: "nexting/ws-112233445566",
      isolatedPath: "/state/workspaces/ws_1122334455667788",
      provisionedAt: 1000,
      status: "active",
    };

    const spawned = await manager.spawn({
      command: "/bin/sh",
      cwd: initialIso.resolvedCwd,
      metadata: {
        engine: "shell",
        workspaceIsolation: initialIso,
      },
    });

    assert.deepEqual(spawned.metadata.workspaceIsolation, initialIso);
    // Mutating original input object must not mutate manager state.
    initialIso.status = "cleaned";
    assert.equal(manager.inspect(spawned.ptyId).metadata.workspaceIsolation?.status, "active");

    const received: ServerMessage[] = [];
    await manager.attach({
      requestId: "req-1",
      clientId: "client-1",
      ptyId: spawned.ptyId,
      mode: "observe",
      sink: (msg) => {
        received.push(msg);
      },
    });

    const updatedIso: WorkspaceIsolationState = {
      ...spawned.metadata.workspaceIsolation!,
      ownerPtyId: spawned.ptyId,
      status: "retained",
    };
    const updated = manager.setWorkspaceIsolation(spawned.ptyId, updatedIso);
    assert.equal(updated.metadata.workspaceIsolation?.ownerPtyId, spawned.ptyId);
    assert.equal(updated.metadata.workspaceIsolation?.status, "retained");

    const metaEvent = received.find((m) => m.type === "pty.meta_updated");
    assert.ok(metaEvent && metaEvent.type === "pty.meta_updated");
    assert.equal(metaEvent.metadata.workspaceIsolation?.status, "retained");
    assert.equal(metaEvent.metadata.workspaceIsolation?.ownerPtyId, spawned.ptyId);
  } finally {
    await manager.dispose();
  }
});
