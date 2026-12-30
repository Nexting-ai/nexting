import assert from "node:assert/strict";
import test from "node:test";
import * as clientEntry from "../src/client.js";
import {
  accessProfileRank,
  canGrantAccessProfile,
  compareAccessProfile,
  isManagedAccessProfile,
  isReservedOwnershipHandle,
  MANAGED_ACCESS_PROFILES,
  MANAGED_AGENT_ENGINES,
  MANAGED_PTY_CAPABILITIES,
  ManagedPtyError,
  OWNERSHIP_HANDLE_RE,
  RESERVED_OWNERSHIP_HANDLE_PREFIXES,
  RESERVED_OWNERSHIP_HANDLES,
  resolveAgentLaunchSpec,
  validateOwnershipHandle,
} from "../src/index.js";
import { ManagedPtyManager } from "../src/host.js";

function assertManagedError(fn: () => unknown, expectedCode: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof ManagedPtyError && err.code === expectedCode,
    `Expected ManagedPtyError(${expectedCode})`,
  );
}

test("ownership_auth capability and ownership helpers are exported from both index and client entries", () => {
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("ownership_auth"));
  assert.deepEqual(MANAGED_ACCESS_PROFILES, ["read_only", "workspace_write", "full"]);
  assert.deepEqual(RESERVED_OWNERSHIP_HANDLES, [
    "all",
    "coordinator",
    "next",
    "system",
    "root",
  ]);
  assert.deepEqual(RESERVED_OWNERSHIP_HANDLE_PREFIXES, ["coordinator-"]);

  assert.equal(clientEntry.RESERVED_OWNERSHIP_HANDLES, RESERVED_OWNERSHIP_HANDLES);
  assert.equal(clientEntry.OWNERSHIP_HANDLE_RE, OWNERSHIP_HANDLE_RE);
  assert.equal(clientEntry.validateOwnershipHandle, validateOwnershipHandle);
  assert.equal(clientEntry.isReservedOwnershipHandle, isReservedOwnershipHandle);
  assert.equal(clientEntry.compareAccessProfile, compareAccessProfile);
  assert.equal(clientEntry.canGrantAccessProfile, canGrantAccessProfile);
  assert.equal(clientEntry.isManagedAccessProfile, isManagedAccessProfile);
});

test("validateOwnershipHandle rejects reserved names (case-insensitive) and malformed formats", () => {
  for (const reserved of [
    "all",
    "ALL",
    "All",
    "coordinator",
    "COORDINATOR",
    "coordinator-1",
    "Coordinator-2",
    "COORDINATOR-alpha",
    "next",
    "Next",
    "system",
    "SYSTEM",
    "root",
    "Root",
  ]) {
    assert.equal(isReservedOwnershipHandle(reserved), true);
    assertManagedError(() => validateOwnershipHandle(reserved), "ownership_handle_reserved");
  }

  for (const invalid of [
    "",
    "   ",
    "Frontend",
    "BACK_END",
    "-worker",
    "_worker",
    "worker one",
    "worker.1",
    "worker/1",
    " worker",
    "worker ",
    "a".repeat(33),
    null,
    undefined,
    123,
  ]) {
    assertManagedError(() => validateOwnershipHandle(invalid), "invalid_ownership_handle");
  }

  for (const valid of ["a", "0", "frontend", "worker_1-a", "coord", "coordinator2", "a".repeat(32)]) {
    assert.equal(isReservedOwnershipHandle(valid), false);
    assert.equal(validateOwnershipHandle(valid), valid);
  }
});

test("access profile ordering and granting helpers enforce read_only < workspace_write < full", () => {
  assert.equal(isManagedAccessProfile("read_only"), true);
  assert.equal(isManagedAccessProfile("workspace_write"), true);
  assert.equal(isManagedAccessProfile("full"), true);
  assert.equal(isManagedAccessProfile("read-only"), false);
  assert.equal(isManagedAccessProfile("admin"), false);
  assert.equal(isManagedAccessProfile(undefined), false);

  assert.equal(accessProfileRank("read_only"), 0);
  assert.equal(accessProfileRank("workspace_write"), 1);
  assert.equal(accessProfileRank("full"), 2);

  assert.ok(compareAccessProfile("read_only", "workspace_write") < 0);
  assert.ok(compareAccessProfile("workspace_write", "full") < 0);
  assert.equal(compareAccessProfile("workspace_write", "workspace_write"), 0);
  assert.ok(compareAccessProfile("full", "read_only") > 0);

  assert.equal(canGrantAccessProfile("read_only", "read_only"), true);
  assert.equal(canGrantAccessProfile("read_only", "workspace_write"), false);
  assert.equal(canGrantAccessProfile("read_only", "full"), false);

  assert.equal(canGrantAccessProfile("workspace_write", "read_only"), true);
  assert.equal(canGrantAccessProfile("workspace_write", "workspace_write"), true);
  assert.equal(canGrantAccessProfile("workspace_write", "full"), false);

  assert.equal(canGrantAccessProfile("full", "read_only"), true);
  assert.equal(canGrantAccessProfile("full", "workspace_write"), true);
  assert.equal(canGrantAccessProfile("full", "full"), true);
});

test("resolveAgentLaunchSpec enforces accessProfile read_only fail-closed across engines", () => {
  // Codex + read_only coerces omitted or default permissionMode to --sandbox read-only
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: "/repo",
      accessProfile: "read_only",
    }).args,
    ["--sandbox", "read-only"],
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: "/repo",
      permissionMode: "default",
      accessProfile: "read_only",
    }).args,
    ["--sandbox", "read-only"],
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: "/repo",
      permissionMode: "read-only",
      accessProfile: "read_only",
    }).args,
    ["--sandbox", "read-only"],
  );

  // Conflict between accessProfile: "read_only" and permissionMode: "bypass" ALWAYS fails closed
  for (const engine of MANAGED_AGENT_ENGINES) {
    assertManagedError(
      () =>
        resolveAgentLaunchSpec({
          engine,
          cwd: "/repo",
          permissionMode: "bypass",
          accessProfile: "read_only",
        }),
      "access_profile_escalation_denied",
    );
  }

  // Engines without native read-only CLI/sandbox enforcement fail closed with unsupported_permission
  for (const engine of MANAGED_AGENT_ENGINES.filter((e) => e !== "codex")) {
    assertManagedError(
      () =>
        resolveAgentLaunchSpec({
          engine,
          cwd: "/repo",
          accessProfile: "read_only",
        }),
      "unsupported_permission",
    );
  }

  // Invalid accessProfile rejected
  assertManagedError(
    () =>
      resolveAgentLaunchSpec({
        engine: "codex",
        cwd: "/repo",
        accessProfile: "superuser" as never,
      }),
    "invalid_access_profile",
  );
});

test("ManagedPtyManager preserves and clones metadata.ownership and guards duplicate explicit ptyId", async () => {
  const manager = new ManagedPtyManager({
    spawnPty: () => {
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 4242,
        onData() {},
        onExit(cb) {
          exitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    const ownership = {
      handle: "worker-1",
      rootWorkspaceId: "ws-1",
      accessProfile: "workspace_write" as const,
      canSpawnHelpers: true,
      createdAt: 123456,
    };
    const summary = await manager.spawn({
      ptyId: "pty_custom_001",
      command: "/bin/sh",
      cwd: "/tmp",
      metadata: {
        engine: "shell",
        workspaceId: "ws-1",
        ownership,
      },
    });

    assert.equal(summary.ptyId, "pty_custom_001");
    assert.deepEqual(summary.metadata.ownership, ownership);

    // Mutating returned summary must not mutate internal state
    summary.metadata.ownership!.handle = "mutated";
    assert.equal(manager.inspect("pty_custom_001").metadata.ownership?.handle, "worker-1");

    // Duplicate explicit ptyId fails closed
    await assert.rejects(
      () =>
        manager.spawn({
          ptyId: "pty_custom_001",
          command: "/bin/sh",
          cwd: "/tmp",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "pty_id_conflict",
    );
  } finally {
    await manager.dispose();
  }
});
