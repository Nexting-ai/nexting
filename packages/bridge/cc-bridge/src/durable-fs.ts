import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Durable-write primitives that keep fsync off the Node event loop.
 *
 * fsync waits for the disk to flush; a synchronous fsync blocks every socket,
 * timer and phone request for that whole flush. These helpers run fsync on the
 * libuv threadpool so callers keep their write → fsync → rename → directory
 * fsync ordering without stalling the bridge.
 */

export function fsyncDescriptor(descriptor: number): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.fsync(descriptor, (error) => (error ? reject(error) : resolve()));
  });
}

export const DIRECTORY_SYNC_FLAGS =
  fs.constants.O_RDONLY |
  (fs.constants.O_DIRECTORY ?? 0) |
  (fs.constants.O_NOFOLLOW ?? 0);

async function fsyncDirectoryOnce(directory: string): Promise<void> {
  const handle = await fsp.open(directory, DIRECTORY_SYNC_FLAGS);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

type DirectorySyncState = {
  running: Promise<void>;
  queued: Promise<void> | null;
};

const directorySyncs = new Map<string, DirectorySyncState>();

function startDirectorySync(directory: string): Promise<void> {
  const running: Promise<void> = fsyncDirectoryOnce(directory).finally(() => {
    const state = directorySyncs.get(directory);
    if (state?.running === running && !state.queued) {
      directorySyncs.delete(directory);
    }
  });
  directorySyncs.set(directory, { running, queued: null });
  return running;
}

/**
 * Durably records every rename already performed in `directory`.
 *
 * Many per-child manifests share one directory; each used to pay its own
 * directory fsync. Callers now share flushes: an fsync already in flight may
 * predate the caller's rename, so a caller never joins it and instead joins the
 * single fsync queued to start after it. That queued fsync covers every caller
 * that arrived while the previous one ran.
 */
export function fsyncDirectoryCoalesced(directory: string): Promise<void> {
  const state = directorySyncs.get(directory);
  if (!state) return startDirectorySync(directory);
  if (state.queued) return state.queued;
  const queued = state.running
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => startDirectorySync(directory));
  state.queued = queued;
  return queued;
}

export type AtomicReplacePoint =
  | "afterFileFsync"
  | "afterRename"
  | "afterDirectoryFsync";

export type AtomicReplaceOptions = {
  /** Temp-name suffix; crash-left temps are never loaded as authoritative. */
  tempSuffix?: "tmp" | "recovery";
  /** Synchronous path-safety checks run immediately before the rename. */
  beforeRename?: () => void;
  /** Throws unless the installed target is exactly the fsynced temp file. */
  verifyInstalled: (written: fs.Stats) => void;
  onRenamed?: () => void;
  onDurabilityPoint?: (point: AtomicReplacePoint) => void;
};

const EXCLUSIVE_NOFOLLOW_WRITE_FLAGS =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Crash-safe replacement of `target` entirely through the libuv threadpool:
 * exclusive 0600 temp → write → fsync → rename → directory fsync. Every
 * create/write/rename/unlink is asynchronous too: on APFS they wait on the
 * same directory locks as concurrent fsyncs, so a synchronous open would
 * re-block the event loop behind other writers' flushes.
 *
 * Readers only ever see the previous complete file or the new complete file.
 * Returns the fsynced temp stats that now back `target`.
 */
export async function atomicReplaceFile(
  target: string,
  bytes: Buffer,
  options: AtomicReplaceOptions,
): Promise<fs.Stats> {
  const directory = path.dirname(target);
  const temp = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.${options.tempSuffix ?? "tmp"}`,
  );
  let handle: fsp.FileHandle | null = null;
  let renamed = false;
  try {
    handle = await fsp.open(temp, EXCLUSIVE_NOFOLLOW_WRITE_FLAGS, 0o600);
    if (!(await handle.stat()).isFile()) {
      throw new Error("durable temporary is not a regular file");
    }
    await handle.chmod(0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(
        bytes,
        offset,
        bytes.length - offset,
        null,
      );
      if (bytesWritten <= 0 || bytesWritten > bytes.length - offset) {
        throw new Error("durable temporary write was incomplete");
      }
      offset += bytesWritten;
    }
    await handle.sync();
    const written = await handle.stat();
    if (
      !written.isFile() ||
      written.size !== bytes.length ||
      (process.platform !== "win32" && (written.mode & 0o777) !== 0o600)
    ) {
      throw new Error("durable temporary is unsafe");
    }
    options.onDurabilityPoint?.("afterFileFsync");
    const opened = handle;
    handle = null;
    await opened.close();

    options.beforeRename?.();
    await fsp.rename(temp, target);
    renamed = true;
    options.onRenamed?.();
    options.verifyInstalled(written);
    options.onDurabilityPoint?.("afterRename");
    await fsyncDirectoryCoalesced(directory);
    options.onDurabilityPoint?.("afterDirectoryFsync");
    return written;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (!renamed) {
      // Best effort: reload ignores every crash-left temporary.
      await fsp.unlink(temp).catch(() => undefined);
    }
  }
}

/** Runs async operations one at a time, in submission order. */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
