import path from "node:path";

/**
 * Explicit build/runtime daemon version constant so bundled code never needs to
 * read `package.json` from disk.
 */
export const MANAGED_PTY_DAEMON_VERSION = "0.2.0";

export type DaemonAdoptionAction =
  | "current"
  | "adopt_outdated"
  | "replace_idle"
  | "incompatible";

export interface RunningDaemonSnapshot {
  protocolVersion: number;
  daemonVersion?: string;
  capabilities?: readonly string[];
  runningPtyCount: number;
}

export interface DesiredDaemonSpec {
  protocolVersion: number;
  daemonVersion: string;
  requiredCapabilities?: readonly string[];
}

export interface DaemonAdoptionPlan {
  action: DaemonAdoptionAction;
  reason: string;
}

export interface DetachedDaemonSpawnOptions {
  detached: true;
  stdio: "ignore";
  windowsHide: true;
  env: NodeJS.ProcessEnv;
}

/**
 * Decide whether to reuse, adopt, replace, or reject an already-running managed-PTY daemon.
 *
 * Invariant: never kill a protocol-compatible live daemon while hosted PTYs are running.
 */
export function evaluateDaemonAdoption(
  running: RunningDaemonSnapshot,
  desired: DesiredDaemonSpec,
): DaemonAdoptionPlan {
  if (running.protocolVersion !== desired.protocolVersion) {
    return {
      action: "incompatible",
      reason: "protocol_version_mismatch",
    };
  }

  const runningCaps = new Set(running.capabilities ?? []);
  const requiredCaps = desired.requiredCapabilities ?? [];
  const hasRequiredCaps = requiredCaps.every((cap) => runningCaps.has(cap));

  if (running.daemonVersion === desired.daemonVersion && hasRequiredCaps) {
    return {
      action: "current",
      reason: "version_and_capabilities_match",
    };
  }

  if (running.runningPtyCount === 0) {
    return {
      action: "replace_idle",
      reason: "idle_outdated_daemon",
    };
  }

  return {
    action: "adopt_outdated",
    reason: "active_ptys_preserved",
  };
}

/**
 * Build cross-platform detached spawn options for launching the standalone daemon.
 */
export function buildDetachedDaemonSpawnOptions(
  dir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): DetachedDaemonSpawnOptions {
  return {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...baseEnv,
      NEXTING_MANAGED_PTY_DIR: path.resolve(dir),
    },
  };
}
