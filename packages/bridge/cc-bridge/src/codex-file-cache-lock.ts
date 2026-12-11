import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import net from "node:net";

/** Kernel ownership, matching desktop-bridge/platform/user-lock. The path is
 * a stable sentinel, not an ownership record: never unlink it on release. */
export async function acquireCodexFileCacheLock(
  lockPath: string,
  signal?: AbortSignal,
): Promise<(() => Promise<void>) | null> {
  signal?.throwIfAborted();
  if (process.platform === "win32") {
    const identity = createHash("sha256").update(lockPath.toLowerCase()).digest("hex");
    const server = net.createServer(socket => socket.destroy());
    const acquired = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") resolve(false);
        else reject(error);
      });
      server.listen(`\\\\.\\pipe\\nexting-codex-files-${identity}`, () => resolve(true));
    });
    if (!acquired) return null;
    let closed = false;
    const release = async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    };
    if (signal?.aborted) { await release(); signal.throwIfAborted(); }
    return release;
  }

  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("unsupported cache lock platform");
  }
  // Darwin O_EXLOCK is already used by this package's Keychain catalog.
  // O_NONBLOCK makes contention an immediate failure, never an event-loop wait.
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK |
    constants.O_NOFOLLOW | (process.platform === "darwin" ? 0x20 : 0);
  const handle = await open(lockPath, flags, 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EAGAIN" || error.code === "EWOULDBLOCK") return null;
    throw error;
  });
  if (!handle) return null;
  let closed = false;
  const release = async () => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  try {
    if (!(await handle.stat()).isFile()) throw new Error("unsafe cache lock");
    await handle.chmod(0o600);
    signal?.throwIfAborted();
    if (process.platform === "linux") {
      // flock(1) and this handle share the same open-file description. The
      // one-shot child exits; the lock remains until this handle is closed.
      const acquired = await new Promise<boolean>((resolve, reject) => {
        const child = spawn("/usr/bin/flock", ["-n", "3"], {
          stdio: ["ignore", "ignore", "ignore", handle.fd],
        });
        const abort = () => child.kill("SIGKILL");
        const timer = setTimeout(abort, 1_000);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
        child.once("error", error => { cleanup(); reject(error); });
        child.once("exit", code => {
          cleanup();
          if (code === 0) resolve(true);
          else if (code === 1) resolve(false);
          else reject(new Error("cache lock acquisition failed"));
        });
      });
      if (!acquired) { await release(); return null; }
    }
    signal?.throwIfAborted();
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
