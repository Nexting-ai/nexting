import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalServiceDirectory, digest, privateEntry, processPresence, readServiceOwner } from "./ownership.js";
import { readServiceState } from "./state.js";
import { ENGINES } from "./types.js";

/** A local snapshot, not readiness or model qualification. Never acquires a
 * writer lock, starts a server, reads a bundle/Keychain or calls the network. */
export async function inspectService(input: string): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = { version: 1, readOnly: true, runtime: "not_probed", bridgeKeys: "not_read", modelCredentials: "not_read" };
  let directory: string;
  try { directory = await canonicalServiceDirectory(input); }
  catch (error) {
    result.state = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing_directory" : "unsafe_directory";
    result.next = "Choose a new private service directory for init, or verify the exact existing directory and its ownership. Do not initialize over old state.";
    return result;
  }
  result.directory = directory;
  const stateFile = path.join(directory, "state.json");
  try {
    await privateEntry(stateFile, false);
    const before = await readFile(stateFile);
    const state = await readServiceState(directory);
    if (digest(before) !== digest(await readFile(stateFile))) throw new Error("changed");
    result.state = "valid_local_snapshot";
    result.stateFingerprint = digest(before);
    const sessions = Object.fromEntries(ENGINES.map(engine => [engine, Object.keys(state.sessionKeys[engine]).length]));
    const maximumReceipts = Math.max(0, ...Object.values(state.operations).map(entries => Object.keys(entries).length));
    const activeCredentials = state.credentials.filter(entry => !entry.revokedAt).length;
    result.capacity = { stateBytes: before.byteLength, stateLimitBytes: 64 * 1024 * 1024, activeCredentials, credentialLimit: 64, sessions, sessionsPerEngineLimit: 5000, maximumReceipts, receiptsPerGrantLimit: 30000, media: "not_scanned" };
    result.nearCapacity = before.byteLength >= 60 * 1024 * 1024 || activeCredentials >= 60 || Object.values(sessions).some(count => count >= 4500) || maximumReceipts >= 27000;
  } catch (error) {
    result.state = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing_state" : "invalid_unsafe_or_changing_state";
    result.next = "Stop and verify this exact service state; retain its files. Retry doctor after writers stop. Never delete state or receipts to regain readiness.";
  }
  try {
    await lstat(path.join(directory, "service.lock"));
  } catch (error) {
    result.lock = (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
    result.next ??= "No owner sentinel was found. Explicit serve still acquires the kernel lease; this snapshot does not authorize a competing service.";
    return result;
  }
  try {
    const { owner } = await readServiceOwner(directory);
    const local = owner.hostname === os.hostname();
    const presence = local ? processPresence(owner.pid) : "unknown";
    result.lock = { status: presence === "present" ? "process_present_or_pid_reused" : presence === "absent" ? "process_absent_recovery_requires_kernel_lease" : "owner_not_proven", lockId: owner.lockId, pid: owner.pid, localHost: local };
    if (result.state === "valid_local_snapshot" && presence === "absent") result.next = "Explicit recover-lock requires this exact lockId and stateFingerprint and will acquire the same kernel lease as serve. It archives only the stale owner sentinel; it does not start anything.";
    else result.next ??= "Do not remove the lock or kill a PID from this report. Identify and stop the owning service through its original supervisor; a reused PID or foreign host requires operator investigation.";
  } catch {
    result.lock = "legacy_invalid_or_unsafe";
    result.next = "Automatic lock recovery is unavailable for this owner record. Preserve the directory and verify all old hosts/supervisors are stopped; do not guess from PID absence or remove keys/state. See OPERATIONS.md.";
  }
  return result;
}
