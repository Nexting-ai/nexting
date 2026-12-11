import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_STORE_BYTES = 2 * 1024 * 1024 * 1024;

type LoadClient = {
  loadSession(input: { sessionId: string; cwd: string }): Promise<unknown>;
};

type Probe = LoadClient & { stop(): Promise<unknown> };

export type CursorLegacyMigrationInput = {
  sessionId: string;
  cwd: string;
  sourceStorePath: string;
  targetSessionsRoot: string;
  ownerUid?: number;
  client: LoadClient;
  createProbe(home: string): Promise<Probe>;
};

export type CursorLegacyMigrationResult =
  | { ok: true; sessionId: string; targetPath: string }
  | {
      ok: false;
      reason:
        | "invalid_input"
        | "unsafe_source"
        | "owner_mismatch"
        | "source_busy"
        | "target_exists"
        | "migration_locked"
        | "probe_failed"
        | "source_changed"
        | "placement_failed"
        | "final_load_failed";
    };

function safeSessionId(value: string): boolean {
  return value !== "." && value !== ".." && /^[A-Za-z0-9][A-Za-z0-9._-]{0,511}$/.test(value);
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function cursorMigrationLockPath(root: string, sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return path.join(root, `.nexting-cursor-migrate-${key}.lock`);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function copyHandleExclusive(
  source: fs.promises.FileHandle,
  target: string,
  mode: number,
): Promise<void> {
  const output = await fs.promises.open(target, "wx", mode & 0o777);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  try {
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written);
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await output.sync();
  } finally {
    await output.close();
  }
}

async function writeMeta(directory: string, sessionId: string, cwd: string): Promise<void> {
  const meta = path.join(directory, "meta.json");
  const handle = await fs.promises.open(meta, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ sessionId, cwd })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
}

function sameSource(
  left: fs.BigIntStats,
  right: fs.BigIntStats,
): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

async function sourcePathStillCurrent(
  sourcePath: string,
  expected: fs.BigIntStats,
): Promise<boolean> {
  const current = await fs.promises.lstat(sourcePath, { bigint: true }).catch(() => undefined);
  return !!current && !current.isSymbolicLink() && sameSource(expected, current);
}

async function hasSqliteSidecar(sourcePath: string): Promise<boolean> {
  return Promise.all(["-wal", "-shm"].map((suffix) =>
    fs.promises.lstat(`${sourcePath}${suffix}`).then(() => true, () => false),
  )).then((values) => values.some(Boolean));
}

async function removeOwnedDirectory(root: string, target: string): Promise<void> {
  if (!isWithin(root, target)) throw new Error("refusing unsafe migration cleanup");
  await fs.promises.rm(target, { recursive: true, force: true });
}

export async function migrateCursorLegacySession(
  input: CursorLegacyMigrationInput,
): Promise<CursorLegacyMigrationResult> {
  if (!safeSessionId(input.sessionId) || !path.isAbsolute(input.sourceStorePath) || !path.isAbsolute(input.cwd)) {
    return { ok: false, reason: "invalid_input" };
  }
  const ownerUid = input.ownerUid ?? process.getuid?.();
  let targetRoot: string;
  let cwd: string;
  try {
    const rootLstat = await fs.promises.lstat(input.targetSessionsRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return { ok: false, reason: "invalid_input" };
    if (ownerUid !== undefined && rootLstat.uid !== ownerUid) return { ok: false, reason: "owner_mismatch" };
    targetRoot = await fs.promises.realpath(input.targetSessionsRoot);
    cwd = await fs.promises.realpath(input.cwd);
    const cwdStat = await fs.promises.stat(cwd);
    if (!cwdStat.isDirectory()) return { ok: false, reason: "invalid_input" };
    if (ownerUid !== undefined && cwdStat.uid !== ownerUid) return { ok: false, reason: "owner_mismatch" };
  } catch {
    return { ok: false, reason: "invalid_input" };
  }

  const targetPath = path.join(targetRoot, input.sessionId);
  if (!isWithin(targetRoot, targetPath)) return { ok: false, reason: "invalid_input" };
  if (await fs.promises.lstat(targetPath).then(() => true, () => false)) {
    return { ok: false, reason: "target_exists" };
  }

  const lockPath = cursorMigrationLockPath(targetRoot, input.sessionId);
  let lock: fs.promises.FileHandle;
  try {
    lock = await fs.promises.open(lockPath, "wx", 0o600);
  } catch (error) {
    return {
      ok: false,
      reason: (error as NodeJS.ErrnoException).code === "EEXIST"
        ? "migration_locked"
        : "placement_failed",
    };
  }

  let source: fs.promises.FileHandle | undefined;
  let tempHome: string | undefined;
  let stagingPath: string | undefined;
  let placed = false;
  try {
    let sourceLstat: fs.Stats;
    try {
      sourceLstat = await fs.promises.lstat(input.sourceStorePath);
    } catch {
      return { ok: false, reason: "unsafe_source" };
    }
    if (sourceLstat.isSymbolicLink() || !sourceLstat.isFile()) {
      return { ok: false, reason: "unsafe_source" };
    }
    if (ownerUid !== undefined && sourceLstat.uid !== ownerUid) {
      return { ok: false, reason: "owner_mismatch" };
    }
    if (await hasSqliteSidecar(input.sourceStorePath)) {
      return { ok: false, reason: "source_busy" };
    }
    try {
      source = await fs.promises.open(
        input.sourceStorePath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
    } catch {
      return { ok: false, reason: "unsafe_source" };
    }
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(MAX_STORE_BYTES)) {
      return { ok: false, reason: "unsafe_source" };
    }
    if (ownerUid !== undefined && Number(before.uid) !== ownerUid) {
      return { ok: false, reason: "owner_mismatch" };
    }

    tempHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), "nexting-cursor-probe-"));
    const probeSession = path.join(tempHome, ".cursor", "acp-sessions", input.sessionId);
    await fs.promises.mkdir(probeSession, { recursive: true, mode: 0o700 });
    await copyHandleExclusive(source, path.join(probeSession, "store.db"), sourceLstat.mode);
    await writeMeta(probeSession, input.sessionId, cwd);
    let probe: Probe | undefined;
    try {
      probe = await input.createProbe(tempHome);
      await probe.loadSession({ sessionId: input.sessionId, cwd });
    } catch {
      return { ok: false, reason: "probe_failed" };
    } finally {
      await probe?.stop().catch(() => undefined);
    }

    const afterProbe = await source.stat({ bigint: true });
    if (
      !sameSource(before, afterProbe) ||
      !(await sourcePathStillCurrent(input.sourceStorePath, before)) ||
      await hasSqliteSidecar(input.sourceStorePath)
    ) {
      return { ok: false, reason: "source_changed" };
    }

    stagingPath = path.join(targetRoot, `.${input.sessionId}.nexting-${randomUUID()}.tmp`);
    await fs.promises.mkdir(stagingPath, { mode: 0o700 });
    await copyHandleExclusive(source, path.join(stagingPath, "store.db"), sourceLstat.mode);
    await writeMeta(stagingPath, input.sessionId, cwd);
    const afterCopy = await source.stat({ bigint: true });
    if (
      !sameSource(before, afterCopy) ||
      !(await sourcePathStillCurrent(input.sourceStorePath, before)) ||
      await hasSqliteSidecar(input.sourceStorePath)
    ) {
      return { ok: false, reason: "source_changed" };
    }
    try {
      await fs.promises.rename(stagingPath, targetPath);
      stagingPath = undefined;
      placed = true;
      await syncDirectory(targetRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" || (error as NodeJS.ErrnoException).code === "ENOTEMPTY") {
        return { ok: false, reason: "target_exists" };
      }
      return { ok: false, reason: "placement_failed" };
    }

    try {
      await input.client.loadSession({ sessionId: input.sessionId, cwd });
    } catch {
      await removeOwnedDirectory(targetRoot, targetPath);
      placed = false;
      await syncDirectory(targetRoot);
      return { ok: false, reason: "final_load_failed" };
    }
    const afterFinalLoad = await source.stat({ bigint: true });
    if (
      !sameSource(before, afterFinalLoad) ||
      !(await sourcePathStillCurrent(input.sourceStorePath, before)) ||
      await hasSqliteSidecar(input.sourceStorePath)
    ) {
      await removeOwnedDirectory(targetRoot, targetPath);
      placed = false;
      await syncDirectory(targetRoot);
      return { ok: false, reason: "source_changed" };
    }
    return { ok: true, sessionId: input.sessionId, targetPath };
  } catch {
    if (placed) {
      await removeOwnedDirectory(targetRoot, targetPath).catch(() => undefined);
      placed = false;
    }
    return { ok: false, reason: "placement_failed" };
  } finally {
    await source?.close().catch(() => undefined);
    if (stagingPath) await removeOwnedDirectory(targetRoot, stagingPath).catch(() => undefined);
    if (tempHome) await fs.promises.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
    const lockStat = await lock.stat({ bigint: true }).catch(() => undefined);
    await lock.close().catch(() => undefined);
    const pathStat = await fs.promises.lstat(lockPath, { bigint: true }).catch(() => undefined);
    if (lockStat && pathStat && lockStat.dev === pathStat.dev && lockStat.ino === pathStat.ino) {
      await fs.promises.unlink(lockPath).catch(() => undefined);
    }
  }
}
