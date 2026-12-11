import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import net, { type Server } from "node:net";
import os from "node:os";
import path from "node:path";

export type UserLockOptions = {
  home?: string;
  fileName?: string;
  waitSeconds?: number;
  /** A runtime lock must not keep an otherwise fully stopped process alive. */
  keepAlive?: boolean;
};

type PosixLockCommand = {
  command: string;
  arguments: string[];
  busyExitCodes: Set<number>;
};

export const SUPERVISOR_LOCK_WAIT_SECONDS = 15;

export function posixUserLockCommand(
  descriptor: number,
  platform: NodeJS.Platform = process.platform,
  waitSeconds = 0,
): PosixLockCommand {
  const wait = Math.max(0, Math.trunc(waitSeconds));
  if (platform === "darwin") {
    return {
      command: "/usr/bin/lockf",
      arguments: ["-s", "-t", String(wait), String(descriptor)],
      busyExitCodes: new Set([75]),
    };
  }
  return {
    command: "/usr/bin/flock",
    arguments: ["-n", String(descriptor)],
    busyExitCodes: new Set([1]),
  };
}

export function windowsUserLockPipe(lockPath: string): string {
  const identity = createHash("sha256")
    .update(lockPath.toLowerCase())
    .digest("hex")
    .slice(0, 32);
  return `\\\\.\\pipe\\nexting-desktop-supervisor-${identity}`;
}

async function acquirePosixLock(
  lockPath: string,
  platform: NodeJS.Platform,
  waitSeconds = 0,
): Promise<FileHandle | null> {
  const handle = await open(lockPath, "a+", 0o600);
  const command = posixUserLockCommand(3, platform, waitSeconds);
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command.command, command.arguments, {
      stdio: ["ignore", "ignore", "ignore", handle.fd],
      windowsHide: true,
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      void handle.close().then(
        () => reject(error),
        () => reject(error),
      );
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        // macOS lockf(1) descriptor mode uses flock(2), as does Linux
        // flock(1). The child and this handle share one open-file description,
        // so the lock remains owned here after the one-shot command exits.
        resolve(handle);
        return;
      }
      const error = new Error(
        `per-user lock command failed (${code ?? signal ?? "unknown"})`,
      );
      void handle.close().then(
        () => {
          if (code !== null && command.busyExitCodes.has(code)) resolve(null);
          else reject(error);
        },
        reject,
      );
    });
  });
}

async function tryWindowsLock(lockPath: string): Promise<Server | null> {
  const server = net.createServer((socket) => {
    // The pipe is only an ownership sentinel. Never let a local client keep
    // server.close() waiting during supervisor shutdown or upgrade.
    socket.destroy();
  });
  const pipe = windowsUserLockPipe(lockPath);
  return new Promise((resolve, reject) => {
    const handleError = (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        resolve(null);
        return;
      }
      reject(error);
    };
    server.once("error", handleError);
    server.listen(pipe, () => {
      server.removeListener("error", handleError);
      resolve(server);
    });
  });
}

async function acquireWindowsLock(
  lockPath: string,
  waitSeconds = 0,
): Promise<Server | null> {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  for (;;) {
    const server = await tryWindowsLock(lockPath);
    if (server) return server;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function closeWindowsLock(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Acquire a kernel-backed per-OS-user lock without invoking a shell.
 * POSIX ownership lives on this process's open file description; Windows
 * ownership lives on a named-pipe server. Both are released by the kernel if
 * the supervisor exits, regardless of stale files left on disk. */
export async function acquireUserLock(
  options: UserLockOptions = {},
): Promise<(() => Promise<void>) | null> {
  const home = options.home ?? os.homedir();
  const lockPath = path.join(
    home,
    ".nexting",
    options.fileName ?? "desktop-supervisor.lock",
  );
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const waitSeconds = options.waitSeconds ?? 0;
  if (process.platform === "win32") {
    const server = await acquireWindowsLock(lockPath, waitSeconds);
    if (!server) return null;
    if (options.keepAlive === false) server.unref();

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await closeWindowsLock(server);
    };
  }

  const handle = await acquirePosixLock(
    lockPath,
    process.platform,
    waitSeconds,
  );
  if (!handle) return null;

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await handle.close();
  };
}
