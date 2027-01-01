import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostStateFolder } from "./host-profile.js";
import {
  MANAGED_PTY_PROTOCOL_VERSION,
  ManagedPtyError,
} from "@nexting/managed-pty";

export interface DaemonEndpointPaths {
  readonly dir: string;
  readonly socketPath: string;
  readonly descriptorPath: string;
  readonly transport: "unix" | "windows";
}

export interface DaemonDescriptor {
  readonly protocolVersion: typeof MANAGED_PTY_PROTOCOL_VERSION;
  readonly daemonId: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly socketPath: string;
  readonly token: string;
  readonly daemonVersion?: string;
  readonly capabilities?: readonly string[];
}

const TOKEN_RE = /^[a-f0-9]{64}$/;

export function defaultManagedPtyDir(): string {
  const override = process.env.NEXTING_MANAGED_PTY_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), hostStateFolder, "managed-pty", "v1");
}

export function resolveEndpointPaths(dir = defaultManagedPtyDir()): DaemonEndpointPaths {
  const resolved = path.resolve(dir);
  const descriptorPath = path.join(resolved, "daemon.json");
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(resolved.toLowerCase()).digest("hex").slice(0, 24);
    return {
      dir: resolved,
      socketPath: `\\\\.\\pipe\\nexting-managed-pty-${hash}`,
      descriptorPath,
      transport: "windows",
    };
  }
  const socketPath = path.join(resolved, "pty.sock");
  if (Buffer.byteLength(socketPath, "utf8") > 103) {
    throw new ManagedPtyError(
      "socket_path_too_long",
      `Unix socket path exceeds 103 bytes: ${socketPath}`,
    );
  }
  return {
    dir: resolved,
    socketPath,
    descriptorPath,
    transport: "unix",
  };
}

export function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ManagedPtyError("insecure_endpoint_dir", `Refusing non-directory endpoint: ${dir}`);
  }
  if (process.platform !== "win32") {
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
      throw new ManagedPtyError("insecure_endpoint_owner", `Endpoint dir not owned by current user`);
    }
    if ((stat.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700);
    }
  }
}

export function writeDescriptorAtomic(descriptorPath: string, info: DaemonDescriptor): void {
  const tmp = `${descriptorPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    chmodSync(tmp, 0o600);
  }
  renameSync(tmp, descriptorPath);
}

export function readDescriptor(descriptorPath: string): DaemonDescriptor | null {
  if (!existsSync(descriptorPath)) return null;
  try {
    const st = lstatSync(descriptorPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid !== undefined && st.uid !== uid) return null;
    }
    const raw = JSON.parse(readFileSync(descriptorPath, "utf8")) as Record<string, unknown>;
    if (
      raw.protocolVersion !== MANAGED_PTY_PROTOCOL_VERSION ||
      typeof raw.daemonId !== "string" ||
      !raw.daemonId ||
      typeof raw.pid !== "number" ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.startedAt !== "number" ||
      typeof raw.socketPath !== "string" ||
      !raw.socketPath ||
      typeof raw.token !== "string" ||
      !TOKEN_RE.test(raw.token)
    ) {
      return null;
    }
    const daemonVersion =
      typeof raw.daemonVersion === "string" && raw.daemonVersion.trim()
        ? raw.daemonVersion.trim()
        : undefined;
    const capabilities = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((item): item is string => typeof item === "string")
      : undefined;
    return {
      protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
      daemonId: raw.daemonId,
      pid: raw.pid,
      startedAt: raw.startedAt,
      socketPath: raw.socketPath,
      token: raw.token,
      ...(daemonVersion ? { daemonVersion } : {}),
      ...(capabilities ? { capabilities } : {}),
    };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore ENOENT / concurrent cleanup
  }
}
