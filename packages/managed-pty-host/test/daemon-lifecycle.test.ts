import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  MANAGED_PTY_CAPABILITIES,
  MANAGED_PTY_PROTOCOL_VERSION,
  MANAGED_PTY_DAEMON_VERSION as clientVersion,
} from "@nexting/managed-pty";
import {
  buildDetachedDaemonSpawnOptions,
  evaluateDaemonAdoption,
  MANAGED_PTY_DAEMON_VERSION,
} from "../src/daemon-lifecycle.js";

test("MANAGED_PTY_DAEMON_VERSION exposes explicit build/runtime daemon version constant", () => {
  assert.equal(MANAGED_PTY_DAEMON_VERSION, "0.3.0");
  assert.equal(clientVersion, MANAGED_PTY_DAEMON_VERSION);
});

test("pre-provider hosts retain all live terminals across an upgrade", () => {
  const target = { protocolVersion: MANAGED_PTY_PROTOCOL_VERSION, daemonVersion: clientVersion };
  for (const daemonVersion of ["0.2.0", "0.2.1"]) {
    const old = { ...target, daemonVersion, runningPtyCount: 1 };
    assert.equal(evaluateDaemonAdoption(old, target).action, "adopt_outdated");
    assert.equal(evaluateDaemonAdoption({ ...old, runningPtyCount: 0 }, target).action, "replace_idle");
  }
});

test("a host without session tracking is kept while busy and upgraded only when idle", () => {
  const desired = {
    protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
    daemonVersion: MANAGED_PTY_DAEMON_VERSION,
    requiredCapabilities: MANAGED_PTY_CAPABILITIES,
  };
  const running = {
    protocolVersion: desired.protocolVersion,
    daemonVersion: desired.daemonVersion,
    capabilities: desired.requiredCapabilities.filter((cap: string) => cap !== "session_tracking"),
    runningPtyCount: 1,
  };
  assert.equal(evaluateDaemonAdoption(running, desired).action, "adopt_outdated");
  assert.equal(
    evaluateDaemonAdoption({ ...running, runningPtyCount: 0 }, desired).action,
    "replace_idle",
  );
});

test("evaluateDaemonAdoption returns current when protocol, version, and required capabilities match", () => {
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        capabilities: ["attachments", "osc7501", "osc7577"],
        runningPtyCount: 2,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["attachments", "osc7577"],
      },
    ),
    {
      action: "current",
      reason: "version_and_capabilities_match",
    },
  );

  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        runningPtyCount: 0,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
      },
    ),
    {
      action: "current",
      reason: "version_and_capabilities_match",
    },
  );
});

test("evaluateDaemonAdoption returns adopt_outdated when outdated daemon has active hosted PTYs", () => {
  // Older daemon without daemonVersion field must still be preserved while PTYs are live.
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        runningPtyCount: 1,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["attachments"],
      },
    ),
    {
      action: "adopt_outdated",
      reason: "active_ptys_preserved",
    },
  );

  // Older version string with live PTYs -> adopt instead of killing.
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.1.0",
        capabilities: ["attachments"],
        runningPtyCount: 3,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["attachments"],
      },
    ),
    {
      action: "adopt_outdated",
      reason: "active_ptys_preserved",
    },
  );

  // Same version string but missing a required capability with live PTYs -> adopt.
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        capabilities: ["osc7501"],
        runningPtyCount: 1,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["osc7501", "attachments"],
      },
    ),
    {
      action: "adopt_outdated",
      reason: "active_ptys_preserved",
    },
  );
});

test("evaluateDaemonAdoption returns replace_idle when outdated daemon has zero running PTYs", () => {
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.1.0",
        capabilities: [],
        runningPtyCount: 0,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["attachments"],
      },
    ),
    {
      action: "replace_idle",
      reason: "idle_outdated_daemon",
    },
  );

  // Missing daemonVersion on an idle daemon -> safe to replace.
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        runningPtyCount: 0,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
      },
    ),
    {
      action: "replace_idle",
      reason: "idle_outdated_daemon",
    },
  );

  // Matching version but missing required capability while idle -> safe to replace.
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        capabilities: ["osc7501"],
        runningPtyCount: 0,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["osc7501", "attachments"],
      },
    ),
    {
      action: "replace_idle",
      reason: "idle_outdated_daemon",
    },
  );
});

test("evaluateDaemonAdoption returns incompatible on protocol version mismatch even with active PTYs", () => {
  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 2,
        daemonVersion: "0.2.0",
        capabilities: ["attachments"],
        runningPtyCount: 5,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
        requiredCapabilities: ["attachments"],
      },
    ),
    {
      action: "incompatible",
      reason: "protocol_version_mismatch",
    },
  );

  assert.deepEqual(
    evaluateDaemonAdoption(
      {
        protocolVersion: 0,
        runningPtyCount: 0,
      },
      {
        protocolVersion: 1,
        daemonVersion: "0.2.0",
      },
    ),
    {
      action: "incompatible",
      reason: "protocol_version_mismatch",
    },
  );
});

test("buildDetachedDaemonSpawnOptions produces cross-platform detached options with resolved dir", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    NEXTING_MANAGED_PTY_DIR: "/stale/dir",
    CUSTOM_FLAG: "1",
  };

  const opts = buildDetachedDaemonSpawnOptions("./relative/pty-runtime", baseEnv);

  assert.equal(opts.detached, true);
  assert.equal(opts.stdio, "ignore");
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.env.NEXTING_MANAGED_PTY_DIR, path.resolve("./relative/pty-runtime"));
  assert.equal(opts.env.PATH, "/usr/bin:/bin");
  assert.equal(opts.env.CUSTOM_FLAG, "1");
  // Must not mutate caller's baseEnv.
  assert.equal(baseEnv.NEXTING_MANAGED_PTY_DIR, "/stale/dir");
});
