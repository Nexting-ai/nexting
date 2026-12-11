import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_ARGS = 128;

type McpServer = { command: string; args: string[] };
type JsonRecord = Record<string, unknown>;

export type CursorMcpOverlayInput = {
  configPath: string;
  serverId: string;
  server: McpServer;
  cwd: string;
  enable(cwd: string, serverId: string): Promise<unknown>;
};

export type CursorMcpOverlayHandle = {
  restore(): Promise<void>;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validServer(input: CursorMcpOverlayInput): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.serverId) &&
    typeof input.server.command === "string" &&
    input.server.command.trim().length > 0 &&
    input.server.command.length <= 8_192 &&
    Array.isArray(input.server.args) &&
    input.server.args.length <= MAX_ARGS &&
    input.server.args.every((arg) => typeof arg === "string" && arg.length <= 8_192);
}

async function acquireLock(lockPath: string): Promise<fs.promises.FileHandle> {
  try {
    return await fs.promises.open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("Cursor MCP config is locked by another session");
    }
    throw error;
  }
}

async function releaseLock(lockPath: string, lock: fs.promises.FileHandle): Promise<void> {
  const held = await lock.stat({ bigint: true }).catch(() => undefined);
  await lock.close().catch(() => undefined);
  const current = await fs.promises.lstat(lockPath, { bigint: true }).catch(() => undefined);
  if (held && current && held.dev === current.dev && held.ino === current.ino) {
    await fs.promises.unlink(lockPath).catch(() => undefined);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readConfig(configPath: string): Promise<{
  bytes: Buffer | undefined;
  mode: number;
  value: JsonRecord;
}> {
  const stat = await fs.promises.lstat(configPath).catch(() => undefined);
  if (!stat) return { bytes: undefined, mode: 0o600, value: {} };
  if (stat.isSymbolicLink()) throw new Error("Refusing a symlinked Cursor MCP config");
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
    throw new Error("Cursor MCP config is not a bounded regular file");
  }
  const ownerUid = process.getuid?.();
  if (ownerUid !== undefined && stat.uid !== ownerUid) {
    throw new Error("Cursor MCP config is owned by another user");
  }
  const handle = await fs.promises.open(
    configPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const bytes = await handle.readFile();
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isRecord(value)) throw new Error("Cursor MCP config must be a JSON object");
    return { bytes, mode: stat.mode & 0o777, value };
  } finally {
    await handle.close();
  }
}

async function writeAtomic(configPath: string, bytes: Buffer, mode: number): Promise<void> {
  if (bytes.byteLength > MAX_CONFIG_BYTES) throw new Error("Cursor MCP config exceeds its size limit");
  const directory = path.dirname(configPath);
  const temp = path.join(directory, `.mcp.nexting-${process.pid}-${randomUUID()}.tmp`);
  const handle = await fs.promises.open(temp, "wx", mode || 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const current = await fs.promises.lstat(configPath).catch(() => undefined);
    if (current?.isSymbolicLink()) throw new Error("Refusing a symlinked Cursor MCP config");
    await fs.promises.rename(temp, configPath);
    await syncDirectory(directory);
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
  }
}

function serverMap(value: JsonRecord): Record<string, unknown> {
  if (value.mcpServers === undefined) return {};
  if (!isRecord(value.mcpServers)) throw new Error("Cursor MCP mcpServers must be an object");
  return { ...value.mcpServers };
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function installCursorMcpOverlay(
  input: CursorMcpOverlayInput,
): Promise<CursorMcpOverlayHandle> {
  if (!validServer(input) || !path.isAbsolute(input.configPath) || !path.isAbsolute(input.cwd)) {
    throw new Error("Invalid Cursor MCP overlay input");
  }
  const directory = path.dirname(input.configPath);
  const directoryStat = await fs.promises.lstat(directory).catch(() => undefined);
  if (!directoryStat?.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("Cursor MCP config directory must be a real directory");
  }
  const ownerUid = process.getuid?.();
  if (ownerUid !== undefined && directoryStat.uid !== ownerUid) {
    throw new Error("Cursor MCP config directory is owned by another user");
  }
  const lockPath = `${input.configPath}.nexting.lock`;
  const lock = await acquireLock(lockPath);
  let originalBytes: Buffer | undefined;
  let originalMode = 0o600;
  let previousServer: unknown;
  let installedBytes!: Buffer;
  try {
    const original = await readConfig(input.configPath);
    originalBytes = original.bytes;
    originalMode = original.mode;
    const mcpServers = serverMap(original.value);
    previousServer = mcpServers[input.serverId];
    mcpServers[input.serverId] = {
      command: input.server.command,
      args: [...input.server.args],
    };
    const merged = { ...original.value, mcpServers };
    installedBytes = Buffer.from(`${JSON.stringify(merged, null, 2)}\n`);
    try {
      await writeAtomic(input.configPath, installedBytes, originalMode);
    } catch {
      const current = await readConfig(input.configPath).catch(() => undefined);
      if (current?.bytes?.equals(installedBytes)) {
        if (originalBytes) {
          await writeAtomic(input.configPath, originalBytes, originalMode).catch(() => undefined);
        } else {
          await fs.promises.unlink(input.configPath).catch(() => undefined);
          await syncDirectory(directory).catch(() => undefined);
        }
      }
      throw new Error("Cursor MCP overlay installation failed");
    }
  } finally {
    await releaseLock(lockPath, lock);
  }

  let restored = false;
  const installedServer = { command: input.server.command, args: [...input.server.args] };
  const restore = async (): Promise<void> => {
    if (restored) return;
    const restoreLock = await acquireLock(lockPath);
    try {
      const current = await readConfig(input.configPath);
      if (current.bytes?.equals(installedBytes)) {
        if (originalBytes) {
          await writeAtomic(input.configPath, originalBytes, originalMode);
        } else {
          const stat = await fs.promises.lstat(input.configPath).catch(() => undefined);
          if (stat?.isSymbolicLink()) throw new Error("Cursor MCP config changed through a symlink");
          if (stat) await fs.promises.unlink(input.configPath);
          await syncDirectory(directory);
        }
        restored = true;
        return;
      }
      const mcpServers = serverMap(current.value);
      if (!sameValue(mcpServers[input.serverId], installedServer)) {
        throw new Error("Cursor MCP config changed during the session; refusing to overwrite it");
      }
      if (previousServer === undefined) delete mcpServers[input.serverId];
      else mcpServers[input.serverId] = previousServer;
      await writeAtomic(
        input.configPath,
        Buffer.from(`${JSON.stringify({ ...current.value, mcpServers }, null, 2)}\n`),
        current.mode,
      );
      restored = true;
    } finally {
      await releaseLock(lockPath, restoreLock);
    }
  };

  try {
    await input.enable(input.cwd, input.serverId);
  } catch {
    try {
      await restore();
    } catch {
      throw new Error("Cursor MCP enable failed and the config changed; repair is required");
    }
    throw new Error("Cursor MCP enable failed; the original config was restored");
  }
  return { restore };
}
