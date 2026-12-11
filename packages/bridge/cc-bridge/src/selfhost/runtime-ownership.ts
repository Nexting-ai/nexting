import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SELF_HOSTED_CHANNELS, type SelfHostedChannel } from "./config.js";

type ReleaseLock = () => Promise<void>;
type AcquireLock = (options: { home: string; fileName: string; waitSeconds: number; keepAlive: boolean }) => Promise<ReleaseLock | null>;

async function sharedKernelLock(options: Parameters<AcquireLock>[0]): Promise<ReleaseLock | null> {
  // Both candidate packages are required siblings. Load only the pure lock
  // primitive, never a desktop entry, installer or official supervisor.
  const moduleUrl = new URL("../../../desktop-bridge/dist/platform/user-lock.js", import.meta.url);
  const shared = await import(moduleUrl.href) as { acquireUserLock: AcquireLock };
  return shared.acquireUserLock(options);
}

// In particular, a failed startup/stop must not let FileHandle finalization
// release an uncertain runtime's lock before this process actually exits.
const retainedOwners = new Set<SelfHostedRuntimeOwnership>();

export class SelfHostedRuntimeOwnership {
  private runtimeMayExist = false;
  private stopping?: Promise<void>;
  private released = false;
  constructor(private readonly releaseLock: ReleaseLock) { retainedOwners.add(this); }
  markRuntimeStarting(): void { this.runtimeMayExist = true; }
  private async release(): Promise<void> {
    if (this.released) return;
    await this.releaseLock();
    this.released = true; retainedOwners.delete(this);
  }
  /** Safe only before invoking an engine start function. A throwing start can
   * have partial live resources, so its ownership survives until process exit. */
  async startupFailed(): Promise<void> { if (!this.runtimeMayExist) await this.release(); }
  stop(stopRuntime: () => void | Promise<void>): Promise<void> {
    // Native stop() can finish before socket/worker closes. Its return value is
    // not a full quiescence receipt; kernel ownership lasts until process exit.
    if (!this.stopping) this.stopping = Promise.resolve().then(stopRuntime);
    return this.stopping;
  }
}

export type SelfHostedRuntimeIdentity = { namespace: string; engine: SelfHostedChannel };
export async function acquireSelfHostedRuntimeOwnership(
  state: string,
  identity: SelfHostedRuntimeIdentity,
  options: { home?: string; acquireLock?: AcquireLock } = {},
): Promise<SelfHostedRuntimeOwnership> {
  if (!path.isAbsolute(state)) throw new Error("selfhost_state_directory_must_be_absolute");
  if (!/^[a-f0-9]{24}$/.test(identity.namespace) || !(SELF_HOSTED_CHANNELS as readonly string[]).includes(identity.engine)) throw new Error("selfhost_runtime_identity_invalid");
  const acquireLock = options.acquireLock ?? sharedKernelLock;
  const assertPrivateDirectory = async (directory: string) => {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" &&
        ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("selfhost_lock_directory_unsafe");
  };
  await assertPrivateDirectory(state);
  const canonical = await realpath(state);
  const ensurePrivateDirectory = async (directory: string) => {
    await mkdir(directory, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    await assertPrivateDirectory(directory);
  };
  await ensurePrivateDirectory(path.join(canonical, ".nexting"));
  // Keychain identity/catalog names are logical (server/account/bridge/engine),
  // independent of --state-dir. Keep a second kernel lock in the actual user's
  // dedicated private namespace so another state root cannot bypass ownership.
  const home = options.home ?? os.userInfo().homedir;
  if (!path.isAbsolute(home)) throw new Error("selfhost_lock_home_invalid");
  const identityRoot = path.join(await realpath(home), ".nexting-agent-control-locks");
  await ensurePrivateDirectory(identityRoot);
  await ensurePrivateDirectory(path.join(identityRoot, ".nexting"));
  const logical = await acquireLock({ home: identityRoot, fileName: `${identity.namespace}-${identity.engine}.lock`, waitSeconds: 0, keepAlive: false });
  if (!logical) throw new Error("selfhost_runtime_already_running");
  const releases = [logical];
  const owner = new SelfHostedRuntimeOwnership(async () => {
    for (const release of [...releases].reverse()) await release();
  });
  try {
    const physical = await acquireLock({ home: canonical, fileName: "selfhost-runtime.lock", waitSeconds: 0, keepAlive: false });
    if (!physical) throw new Error("selfhost_runtime_already_running");
    releases.push(physical);
    return owner;
  } catch (error) {
    await owner.startupFailed();
    throw error;
  }
}
