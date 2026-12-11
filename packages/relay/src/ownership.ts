import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type ServiceOwner = { version: 1; lockId: string; directory: string; hostname: string; pid: number; createdAt: number };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function digest(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
export async function privateEntry(file: string, directory: boolean, maxBytes = 64 * 1024 * 1024): Promise<void> {
  const info = await lstat(file);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > maxBytes) ||
      (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("service_path_not_private_regular");
}
async function assertOutsideOfficialState(canonical: string): Promise<void> {
  const officialPath = path.join(await realpath(os.userInfo().homedir), ".nexting");
  let official = officialPath;
  try { official = await realpath(officialPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // The official directory itself may be a symlink. Also refuse its ancestor:
  // using the real OS home as data root would place our sentinel inside it.
  if ([officialPath, official].some(root => canonical === root || canonical.startsWith(root + path.sep) || root.startsWith(canonical + path.sep))) throw new Error("service_state_overlaps_official_state");
}
/** Resolve a prospective root before init creates any directories. Existing
 * ancestor aliases are resolved, so a symlink into official state cannot hide
 * a not-yet-created descendant. Startup repeats all checks after creation. */
export async function preflightServiceDirectory(directory: string): Promise<string> {
  let ancestor = path.resolve(directory);
  const remainder: string[] = [];
  for (;;) {
    try {
      const canonical = path.join(await realpath(ancestor), ...remainder);
      await assertOutsideOfficialState(canonical);
      return canonical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling link is an existing unsafe target, not an absent directory.
      try { if ((await lstat(ancestor)).isSymbolicLink()) throw new Error("service_path_not_private_regular"); }
      catch (entryError) { if ((entryError as NodeJS.ErrnoException).code !== "ENOENT") throw entryError; }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      remainder.unshift(path.basename(ancestor)); ancestor = parent;
    }
  }
}
export async function canonicalServiceDirectory(directory: string): Promise<string> {
  await privateEntry(directory, true);
  const canonical = await realpath(directory);
  await assertOutsideOfficialState(canonical);
  return canonical;
}
export async function readServiceOwner(directory: string): Promise<{ owner: ServiceOwner; fingerprint: string }> {
  const lock = path.join(directory, "service.lock");
  await privateEntry(lock, true);
  const contents = await readdir(lock);
  if (contents.length !== 1 || contents[0] !== "owner.json") throw new Error("service_lock_owner_invalid");
  const file = path.join(lock, "owner.json");
  await privateEntry(file, false, 4096);
  const bytes = await readFile(file);
  let value: ServiceOwner;
  try { value = JSON.parse(bytes.toString("utf8")) as ServiceOwner; } catch { throw new Error("service_lock_owner_invalid"); }
  if (!value || value.version !== 1 || !uuid.test(value.lockId) || value.directory !== directory ||
      typeof value.hostname !== "string" || !value.hostname || !Number.isSafeInteger(value.pid) || value.pid < 1 ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 1 ||
      Object.keys(value).some(key => !["version", "lockId", "directory", "hostname", "pid", "createdAt"].includes(key))) throw new Error("service_lock_owner_legacy_or_invalid");
  return { owner: value, fingerprint: digest(bytes) };
}
export function processPresence(pid: number): "present" | "absent" | "unknown" {
  try { process.kill(pid, 0); return "present"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown"; }
}
/** All writers and explicit lock recovery hold the same kernel lease. Never
 * delete its inode: doing so would allow a second independent kernel lock. */
export async function acquireServiceLease(input: string): Promise<{ directory: string; release: () => Promise<void> }> {
  const directory = await canonicalServiceDirectory(input);
  const sentinel = path.join(directory, ".nexting");
  try { await mkdir(sentinel, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await privateEntry(sentinel, true);
  const fileName = "agent-control-service-owner.lock";
  const file = path.join(sentinel, fileName);
  let preimage: { dev: number; ino: number } | undefined;
  try { await privateEntry(file, false, 0); preimage = await lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // This pure helper ships in the same export. No official daemon entry or
  // default home is imported. Build the sibling desktop package first.
  const moduleUrl = new URL("../../bridge/desktop-bridge/dist/platform/user-lock.js", import.meta.url);
  let helper: { acquireUserLock: (options: { home: string; fileName: string; keepAlive: boolean }) => Promise<(() => Promise<void>) | null> };
  try { helper = await import(moduleUrl.href); } catch { throw new Error("service_lock_helper_unbuilt_build_desktop_bridge_first"); }
  const release = await helper.acquireUserLock({ home: directory, fileName, keepAlive: false });
  if (!release) throw new Error("service_state_in_use_or_unclean_shutdown");
  try {
    await privateEntry(directory, true); await privateEntry(sentinel, true);
    // Windows uses a kernel named pipe and need not create a sentinel file.
    if (process.platform !== "win32" || preimage) {
      await privateEntry(file, false, 0); const current = await lstat(file);
      if (preimage && (preimage.dev !== current.dev || preimage.ino !== current.ino)) throw new Error("service_kernel_lock_changed");
    }
  } catch (error) { await release(); throw error; }
  return { directory, release };
}
export async function claimServiceOwner(directory: string): Promise<ServiceOwner> {
  const lock = path.join(directory, "service.lock");
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("service_state_in_use_or_unclean_shutdown"); throw error; }
  const owner: ServiceOwner = { version: 1, lockId: randomUUID(), directory, hostname: os.hostname(), pid: process.pid, createdAt: Date.now() };
  try { await writeFile(path.join(lock, "owner.json"), JSON.stringify(owner) + "\n", { flag: "wx", mode: 0o600 }); }
  catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }
  return owner;
}
export async function releaseServiceOwner(directory: string, owner: ServiceOwner): Promise<void> {
  const current = await readServiceOwner(directory);
  if (current.owner.lockId !== owner.lockId || current.owner.pid !== owner.pid) throw new Error("service_lock_changed");
  await rm(path.join(directory, "service.lock"), { recursive: true });
}
/** Only the modern lease contract is recoverable. A missing PID alone is not
 * proof: the kernel lease, owner identity and state preimage must all agree. */
export async function recoverServiceLock(input: string, expectedLock: string, expectedState: string): Promise<void> {
  if (!uuid.test(expectedLock) || !/^[a-f0-9]{64}$/.test(expectedState)) throw new Error("service_recovery_identity_required");
  const lease = await acquireServiceLease(input);
  try {
    const { directory } = lease;
    const initial = await readServiceOwner(directory);
    const owner = initial.owner;
    if (owner.lockId !== expectedLock || owner.hostname !== os.hostname()) throw new Error("service_recovery_owner_mismatch");
    if (processPresence(owner.pid) !== "absent") throw new Error("service_recovery_process_not_proven_absent");
    const state = path.join(directory, "state.json");
    await privateEntry(state, false);
    // Validate with the same reader as startup, under the writer fence. A
    // corrupt state is not repaired by moving its owner sentinel aside.
    const { readServiceState } = await import("./state.js");
    try { await readServiceState(directory); } catch { throw new Error("service_recovery_state_invalid"); }
    if (digest(await readFile(state)) !== expectedState) throw new Error("service_recovery_state_changed");
    // Recheck after asynchronous reads while still holding the startup fence.
    if ((await readServiceOwner(directory)).fingerprint !== initial.fingerprint || processPresence(owner.pid) !== "absent") throw new Error("service_lock_changed");
    const lock = path.join(directory, "service.lock");
    const retired = path.join(directory, `recovered-lock-${owner.lockId}`);
    // Do not recursively delete an existing target. Preserve the exact old
    // owner record as an audit artifact; only its active sentinel name changes.
    try { await lstat(retired); throw new Error("service_recovery_archive_exists"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await rename(lock, retired);
  } finally { await lease.release(); }
}
