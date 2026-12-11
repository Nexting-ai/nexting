import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const CURSOR_DESKTOP_PROTOCOL_VERSION = 1;
const MAX_DISCOVERY_BYTES = 64 * 1024;
const MAX_DISCOVERY_INSTANCES = 32;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_THREADS = 200;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const execFileAsync = promisify(execFile);

export type CursorDesktopDiscoveryOptions = {
  discoveryRoot?: string;
  ownerUid?: number;
  requestTimeoutMs?: number;
};

export type CursorDesktopSettingsOptions = {
  storagePath?: string;
  sqlitePath?: string;
  ownerUid?: number;
};

export type CursorDesktopBridgeConfiguration = {
  supported: boolean;
  configured: boolean;
  featureGateEnabled: boolean;
  userEnabled: boolean;
};

export type CursorDesktopInstance = {
  protocolVersion: 1;
  pid: number;
  socketPath: string;
  readonly token: string;
  appName: string;
  appVersion: string;
  userDataDir: string;
  createdAt: number;
  label: string;
  requestTimeoutMs: number;
};

export type CursorDesktopThread = {
  id: string;
  title: string;
  source: "local" | "cloud" | "draft" | "claude-code";
  status: "idle" | "running" | "completed" | "error" | "unknown";
  lastUpdatedAt: number;
  windowId: number;
  instance: CursorDesktopInstance;
};

export type CursorDesktopSendResult =
  | {
      status: "submitted" | "queued";
      threadId: string;
      windowId: number;
      threadTitle: string;
    }
  | { status: "unknown-thread" | "timeout" }
  | { status: "not-sendable"; reason: string }
  | { status: "error"; message: string };

type DiscoveryPayload = Omit<CursorDesktopInstance, "label" | "requestTimeoutMs">;

class CursorDesktopProtocolError extends Error {
  constructor(
    readonly code: string,
    readonly ambiguous = false,
  ) {
    super(code);
    this.name = "CursorDesktopProtocolError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLength = 4_096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isProcessLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function cursorStoredBoolean(value: string | undefined): boolean | undefined {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

export async function readCursorDesktopBridgeConfiguration(
  options: CursorDesktopSettingsOptions = {},
): Promise<CursorDesktopBridgeConfiguration | undefined> {
  const storagePath =
    options.storagePath ??
    path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    );
  const ownerUid = options.ownerUid ?? process.getuid?.();
  try {
    const before = await fsp.lstat(storagePath);
    if (!before.isFile() || before.isSymbolicLink()) return undefined;
    if (ownerUid !== undefined && before.uid !== ownerUid) return undefined;
    const query = [
      "SELECT key, CAST(value AS TEXT)",
      "FROM ItemTable",
      "WHERE key IN ('cursor.desktopBridge.enabled',",
      "'cursor/desktopBridgeUserEnabled')",
      "ORDER BY key;",
    ].join(" ");
    const { stdout } = await execFileAsync(
      options.sqlitePath ?? "/usr/bin/sqlite3",
      ["-readonly", "-separator", "\t", storagePath, query],
      { timeout: 2_000, maxBuffer: 64 * 1024, encoding: "utf8" },
    );
    const after = await fsp.lstat(storagePath);
    if (!after.isFile() || after.isSymbolicLink() ||
        before.dev !== after.dev || before.ino !== after.ino) {
      return undefined;
    }
    const values = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const separator = line.indexOf("\t");
      if (separator <= 0) return undefined;
      values.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const featureGateEnabled =
      cursorStoredBoolean(values.get("cursor.desktopBridge.enabled")) ?? false;
    const userEnabled =
      cursorStoredBoolean(values.get("cursor/desktopBridgeUserEnabled")) ?? false;
    return {
      supported: featureGateEnabled,
      configured: featureGateEnabled && userEnabled,
      featureGateEnabled,
      userEnabled,
    };
  } catch {
    return undefined;
  }
}

function parseDiscovery(value: unknown): DiscoveryPayload | undefined {
  if (!isRecord(value)) return undefined;
  if (value.protocolVersion !== CURSOR_DESKTOP_PROTOCOL_VERSION) return undefined;
  if (!Number.isInteger(value.pid) || (value.pid as number) <= 0) return undefined;
  if (!isNonEmptyString(value.socketPath, 4_096) || !path.isAbsolute(value.socketPath)) {
    return undefined;
  }
  if (value.socketPath.includes("\0")) return undefined;
  if (typeof value.token !== "string" || !TOKEN_PATTERN.test(value.token)) return undefined;
  if (!isNonEmptyString(value.appName, 256)) return undefined;
  if (!isNonEmptyString(value.appVersion, 256)) return undefined;
  if (!isNonEmptyString(value.userDataDir, 4_096) || !path.isAbsolute(value.userDataDir)) {
    return undefined;
  }
  if (
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    value.createdAt < 0
  ) {
    return undefined;
  }

  return {
    protocolVersion: CURSOR_DESKTOP_PROTOCOL_VERSION,
    pid: value.pid as number,
    socketPath: value.socketPath,
    token: value.token,
    appName: value.appName,
    appVersion: value.appVersion,
    userDataDir: value.userDataDir,
    createdAt: value.createdAt,
  };
}

function instanceFromPayload(
  payload: DiscoveryPayload,
  requestTimeoutMs: number,
): CursorDesktopInstance {
  const instance = {
    protocolVersion: payload.protocolVersion,
    pid: payload.pid,
    socketPath: payload.socketPath,
    appName: payload.appName,
    appVersion: payload.appVersion,
    userDataDir: payload.userDataDir,
    createdAt: payload.createdAt,
    label: `${payload.appName} ${payload.appVersion}`,
    requestTimeoutMs,
  } as CursorDesktopInstance;
  Object.defineProperty(instance, "token", {
    value: payload.token,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(instance);
}

async function readDiscoveryFile(
  file: string,
  ownerUid: number | undefined,
): Promise<DiscoveryPayload | undefined> {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | noFollow);
    const before = await handle.stat();
    if (!before.isFile()) return undefined;
    if (ownerUid !== undefined && before.uid !== ownerUid) return undefined;
    if ((before.mode & 0o077) !== 0) return undefined;
    if (before.size <= 0 || before.size > MAX_DISCOVERY_BYTES) return undefined;

    const buffer = Buffer.alloc(before.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== before.size) return undefined;
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      return undefined;
    }
    return parseDiscovery(JSON.parse(buffer.toString("utf8")));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function discoverCursorDesktopInstances(
  options: CursorDesktopDiscoveryOptions = {},
): Promise<CursorDesktopInstance[]> {
  const discoveryRoot =
    options.discoveryRoot ??
    process.env.CURSOR_DESKTOP_BRIDGE_DIR ??
    path.join(os.homedir(), ".cursor", "desktop-bridge");
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const requestTimeoutMs = Math.max(
    10,
    Math.min(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 30_000),
  );

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(discoveryRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, MAX_DISCOVERY_INSTANCES);
  const parsed = await Promise.all(
    candidates.map(async (entry) => {
      const payload = await readDiscoveryFile(path.join(discoveryRoot, entry.name), ownerUid);
      if (!payload || !isProcessLive(payload.pid)) return undefined;
      return instanceFromPayload(payload, requestTimeoutMs);
    }),
  );

  const bySocket = new Map<string, CursorDesktopInstance>();
  for (const instance of parsed) {
    if (!instance) continue;
    const existing = bySocket.get(instance.socketPath);
    if (!existing || instance.createdAt > existing.createdAt) {
      bySocket.set(instance.socketPath, instance);
    }
  }
  return [...bySocket.values()].sort((left, right) => right.createdAt - left.createdAt);
}

type JsonResponse = { statusCode: number; body: unknown };

async function requestJson(
  instance: CursorDesktopInstance,
  body: Record<string, unknown>,
): Promise<JsonResponse> {
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded) > MAX_RESPONSE_BYTES) {
    throw new CursorDesktopProtocolError("cursor_desktop_request_too_large");
  }

  return new Promise<JsonResponse>((resolve, reject) => {
    let requestFinished = false;
    let settled = false;
    const settleError = (error: CursorDesktopProtocolError) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = http.request(
      {
        socketPath: instance.socketPath,
        path: "/",
        method: "POST",
        headers: {
          authorization: `Bearer ${instance.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(encoded),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bytes.length;
          if (total > MAX_RESPONSE_BYTES) {
            response.destroy();
            settleError(new CursorDesktopProtocolError("cursor_desktop_response_too_large"));
            return;
          }
          chunks.push(bytes);
        });
        response.on("error", () => {
          settleError(new CursorDesktopProtocolError("cursor_desktop_response_error", true));
        });
        response.on("end", () => {
          if (settled) return;
          let decoded: unknown;
          try {
            decoded = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            settleError(new CursorDesktopProtocolError("cursor_desktop_response_invalid_json"));
            return;
          }
          settled = true;
          resolve({ statusCode: response.statusCode ?? 500, body: decoded });
        });
      },
    );
    request.setTimeout(instance.requestTimeoutMs, () => {
      request.destroy(new CursorDesktopProtocolError("cursor_desktop_request_timeout", true));
    });
    request.on("finish", () => {
      requestFinished = true;
    });
    request.on("error", (error) => {
      if (error instanceof CursorDesktopProtocolError) {
        settleError(error);
        return;
      }
      settleError(
        new CursorDesktopProtocolError(
          requestFinished ? "cursor_desktop_receipt_unknown" : "cursor_desktop_unreachable",
          requestFinished,
        ),
      );
    });
    request.end(encoded);
  });
}

function parseThread(
  value: unknown,
  instance: CursorDesktopInstance,
): CursorDesktopThread | undefined {
  if (!isRecord(value)) return undefined;
  if (!isNonEmptyString(value.id, 512)) return undefined;
  if (typeof value.title !== "string" || value.title.length > 4_096) return undefined;
  if (
    value.source !== "local" &&
    value.source !== "cloud" &&
    value.source !== "draft" &&
    value.source !== "claude-code"
  ) {
    return undefined;
  }
  if (
    value.status !== "idle" &&
    value.status !== "running" &&
    value.status !== "completed" &&
    value.status !== "error" &&
    value.status !== "unknown"
  ) {
    return undefined;
  }
  if (typeof value.lastUpdatedAt !== "number" || !Number.isFinite(value.lastUpdatedAt)) {
    return undefined;
  }
  if (!Number.isInteger(value.windowId)) return undefined;
  return {
    id: normalizeThreadId(value.id),
    title: value.title,
    source: value.source,
    status: value.status,
    lastUpdatedAt: value.lastUpdatedAt,
    windowId: value.windowId as number,
    instance,
  };
}

function normalizeThreadId(value: string): string {
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

async function listInstanceThreads(
  instance: CursorDesktopInstance,
): Promise<CursorDesktopThread[]> {
  const response = await requestJson(instance, { type: "listThreads" });
  if (response.statusCode !== 200 || !isRecord(response.body) || !Array.isArray(response.body.threads)) {
    throw new CursorDesktopProtocolError("cursor_desktop_list_invalid");
  }
  const threads: CursorDesktopThread[] = [];
  for (const value of response.body.threads) {
    const thread = parseThread(value, instance);
    if (!thread) throw new CursorDesktopProtocolError("cursor_desktop_list_invalid");
    threads.push(thread);
  }
  return threads;
}

export async function listCursorDesktopThreads(
  instances: CursorDesktopInstance[],
): Promise<CursorDesktopThread[]> {
  if (instances.length === 0) return [];
  const attempts = await Promise.allSettled(
    instances.slice(0, MAX_DISCOVERY_INSTANCES).map(listInstanceThreads),
  );
  const successful = attempts.flatMap((attempt) =>
    attempt.status === "fulfilled" ? attempt.value : [],
  );
  if (successful.length === 0 && attempts.every((attempt) => attempt.status === "rejected")) {
    throw new CursorDesktopProtocolError("cursor_desktop_list_unavailable");
  }

  const byId = new Map<string, CursorDesktopThread>();
  for (const thread of successful) {
    const existing = byId.get(thread.id);
    if (
      !existing ||
      thread.lastUpdatedAt > existing.lastUpdatedAt ||
      (thread.lastUpdatedAt === existing.lastUpdatedAt &&
        thread.instance.createdAt > existing.instance.createdAt)
    ) {
      byId.set(thread.id, thread);
    }
  }
  return [...byId.values()]
    .sort((left, right) => right.lastUpdatedAt - left.lastUpdatedAt)
    .slice(0, MAX_THREADS);
}

function parseSendResult(value: unknown): CursorDesktopSendResult | undefined {
  if (!isRecord(value) || typeof value.status !== "string") return undefined;
  switch (value.status) {
    case "submitted":
    case "queued":
      if (
        !isNonEmptyString(value.threadId, 512) ||
        !Number.isInteger(value.windowId) ||
        typeof value.threadTitle !== "string" ||
        value.threadTitle.length > 4_096
      ) {
        return undefined;
      }
      return {
        status: value.status,
        threadId: normalizeThreadId(value.threadId),
        windowId: value.windowId as number,
        threadTitle: value.threadTitle,
      };
    case "unknown-thread":
    case "timeout":
      return { status: value.status };
    case "not-sendable":
      return typeof value.reason === "string" && value.reason.length <= 4_096
        ? { status: value.status, reason: value.reason }
        : undefined;
    case "error":
      return typeof value.message === "string" && value.message.length <= 4_096
        ? { status: value.status, message: value.message }
        : undefined;
    default:
      return undefined;
  }
}

function safeSendError(error: unknown): CursorDesktopSendResult {
  if (!(error instanceof CursorDesktopProtocolError)) {
    return { status: "error", message: "cursor_desktop_send_failed" };
  }
  if (error.ambiguous) return { status: "timeout" };
  switch (error.code) {
    case "cursor_desktop_response_too_large":
    case "cursor_desktop_request_too_large":
    case "cursor_desktop_unreachable":
      return { status: "error", message: error.code };
    default:
      return { status: "error", message: "cursor_desktop_send_invalid" };
  }
}

export async function sendCursorDesktopMessage(
  thread: CursorDesktopThread,
  text: string,
  force: boolean,
): Promise<CursorDesktopSendResult> {
  try {
    const response = await requestJson(thread.instance, {
      type: "sendMessage",
      threadId: thread.id,
      text,
      force,
    });
    const result = parseSendResult(response.body);
    if (response.statusCode !== 200) {
      if (result?.status === "error") return result;
      return { status: "error", message: "cursor_desktop_http_error" };
    }
    return result ?? { status: "error", message: "cursor_desktop_send_invalid" };
  } catch (error) {
    return safeSendError(error);
  }
}
