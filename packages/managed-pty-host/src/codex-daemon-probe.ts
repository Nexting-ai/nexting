import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * Pure read-only, zero-dependency RFC 6455 WebSocket-over-Unix-Socket probe for
 * Codex CLI's shared background daemon (`codex app-server ... --managed-daemon`).
 *
 * HARD CONSTRAINT — READ-ONLY RPC ONLY:
 * Only sends `initialize` and `thread/read` (`includeTurns: false`).
 * NEVER sends `thread/start`, `thread/resume`, or `turn/*`.
 */

export type CodexManagedDaemonThreadStatus = "idle" | "notLoaded" | "active" | "unknown";

export interface ProbeCodexManagedDaemonOptions {
  codexHomeDir?: string;
  socketPath?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

const DEFAULT_PROBE_TIMEOUT_MS = 1000;
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;
const THREAD_NOT_FOUND_RE =
  /^(?:thread not (?:loaded|found)|no such thread|unknown thread|thread(?: [\w-]+)? does not exist)\b/i;

/**
 * True ONLY for Codex CLI's shared background daemon (`codex app-server ... --managed-daemon`),
 * NEVER for Desktop-app-owned app-servers (`ChatGPT.app` / `Codex.app`) or direct `codex` CLIs.
 */
export function isCodexCliManagedDaemonCommand(command: string | undefined): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/(?:chatgpt\.app|codex\.app)[\\/]/i.test(trimmed)) return false;
  // Only the actual subcommand qualifies, never a directory name or prompt text.
  const argv = /^(?:(?:[a-z]:)?[\\/](?:.*?[\\/])?)?codex(?:\.exe)?\s+(.+)$/i.exec(trimmed);
  if (!argv) return false;
  const args = argv[1]!.split(/\s+/);
  return args[0] === "app-server" && args.includes("--managed-daemon") && !args.includes("--");
}

export function resolveCodexManagedDaemonSocketPath(codexHomeDir?: string): string | null {
  const homeDir = codexHomeDir?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const linkPath = path.join(homeDir, "app-server-control", "app-server-control.sock");
  let resolved: string;
  try {
    resolved = realpathSync.native(linkPath);
  } catch {
    return null;
  }
  try {
    const stat = statSync(resolved);
    if (!stat.isSocket()) return null;
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) return null;
      const parentStat = lstatSync(path.dirname(resolved));
      if (uid !== undefined && parentStat.uid !== uid) return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

function encodeClientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2 + 4);
    header[0] = 0x81; // FIN + text opcode
    header[1] = 0x80 | len; // MASK bit set
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4 + 4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(10 + 4);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

function encodeClientPongFrame(payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = Math.min(payload.length, 125);
  const header = Buffer.allocUnsafe(2 + 4);
  header[0] = 0x8a; // FIN + pong
  header[1] = 0x80 | len;
  mask.copy(header, 2);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

export function classifyCodexThreadReadResponse(
  msg: unknown,
  expectedThreadId?: string,
): CodexManagedDaemonThreadStatus {
  if (!msg || typeof msg !== "object") return "unknown";
  const obj = msg as {
    result?: { thread?: { id?: unknown; status?: { type?: unknown } } };
    error?: { message?: unknown };
  };
  if (obj.error) {
    const errMsg = typeof obj.error.message === "string" ? obj.error.message : "";
    return THREAD_NOT_FOUND_RE.test(errMsg) ? "notLoaded" : "unknown";
  }
  if (expectedThreadId && obj.result?.thread?.id !== expectedThreadId) return "unknown";
  const rawType = obj.result?.thread?.status?.type;
  if (typeof rawType !== "string" || !rawType.trim()) return "unknown";
  const normalized = rawType.trim();
  if (normalized === "idle") return "idle";
  if (normalized === "notLoaded") return "notLoaded";
  return normalized === "active" ? "active" : "unknown";
}

/**
 * Query Codex CLI's shared `--managed-daemon` over its local Unix control socket
 * for the read-only lifecycle status of `sessionId`.
 *
 * Returns `"idle"` or `"notLoaded"` ONLY when positively confirmed by `thread/read`,
 * `"active"` when the thread explicitly reports an active turn, and `"unknown"` on any
 * transport, protocol, or timeout failure (fail-closed).
 *
 * The read-only response describes a turn, not the number of attached clients.
 * With no session ID in argv or separate rollout FD, an idle external TUI (e.g.
 * `codex resume --last`) is indistinguishable from the daemon's idle FD cache.
 */
export function probeCodexManagedDaemonThreadStatus(
  sessionId: string,
  options?: ProbeCodexManagedDaemonOptions,
): Promise<CodexManagedDaemonThreadStatus> {
  const platform = options?.platform ?? process.platform;
  const trimmedId = sessionId.trim();
  if (!trimmedId || (platform === "win32" && !options?.socketPath)) {
    return Promise.resolve("unknown");
  }

  const sockPath = options?.socketPath ?? resolveCodexManagedDaemonSocketPath(options?.codexHomeDir);
  if (!sockPath) {
    return Promise.resolve("unknown");
  }

  const timeoutMs = Math.min(
    Math.max(100, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    3000,
  );

  return new Promise<CodexManagedDaemonThreadStatus>((resolve) => {
    let settled = false;
    let upgraded = false;
    let initialized = false;
    let buffer: Buffer = Buffer.alloc(0);
    let fragmentedParts: Buffer[] = [];
    let fragmentedOpcode = 0;
    let fragmentedBytes = 0;

    const finish = (status: CodexManagedDaemonThreadStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore cleanup errors
      }
      resolve(status);
    };

    let sock: net.Socket;
    try {
      sock = net.connect(sockPath);
    } catch {
      resolve("unknown");
      return;
    }

    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    timer.unref?.();

    const wsKey = randomBytes(16).toString("base64");

    sock.once("connect", () => {
      if (settled) return;
      const req = [
        "GET / HTTP/1.1",
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n");
      sock.write(req);
    });

    const handleTextMessage = (rawText: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        finish("unknown");
        return;
      }
      if (!parsed || typeof parsed !== "object") {
        finish("unknown");
        return;
      }
      if (!("id" in parsed)) return;
      if (parsed.id === 1 && !initialized) {
        if ("error" in parsed || !("result" in parsed) || !parsed.result) {
          finish("unknown");
          return;
        }
        initialized = true;
        try {
          sock.write(
            encodeClientTextFrame(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "thread/read",
                params: { threadId: trimmedId, includeTurns: false },
              }),
            ),
          );
        } catch {
          finish("unknown");
        }
      } else if (parsed.id === 2 && initialized) {
        finish(classifyCodexThreadReadResponse(parsed, trimmedId));
      }
    };

    const processFrames = () => {
      while (!settled && buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
            finish("unknown");
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_FRAME_BYTES) {
          finish("unknown");
          return;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
          }
          payload = unmasked;
        }
        buffer = buffer.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) {
          finish("unknown");
          return;
        }
        if (opcode === 0x9) {
          try {
            sock.write(encodeClientPongFrame(payload));
          } catch {
            // Ignore write errors
          }
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }

        const continuation = opcode === 0;
        const expectingContinuation = fragmentedOpcode !== 0;
        if (continuation !== expectingContinuation) {
          finish("unknown");
          return;
        }
        fragmentedBytes += payloadLen;
        if (fragmentedBytes > MAX_WS_FRAME_BYTES) {
          finish("unknown");
          return;
        }
        if (fin) fragmentedBytes = 0;
        if (!continuation) {
          fragmentedOpcode = opcode;
          fragmentedParts = [Buffer.from(payload)];
        } else {
          fragmentedParts.push(Buffer.from(payload));
        }

        if (fin && fragmentedOpcode === 0x1) {
          const full =
            fragmentedParts.length === 1
              ? fragmentedParts[0]!
              : Buffer.concat(fragmentedParts);
          fragmentedParts = [];
          fragmentedOpcode = 0;
          handleTextMessage(full.toString("utf8"));
        } else if (fin) {
          fragmentedParts = [];
          fragmentedOpcode = 0;
        }
      }
    };

    sock.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (buffer.length + chunk.length > MAX_WS_FRAME_BYTES) {
        finish("unknown");
        return;
      }
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);

      if (!upgraded) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("latin1");
        buffer = buffer.subarray(headerEnd + 4);
        const accept = /^Sec-WebSocket-Accept:[ \t]*(\S+)[ \t]*$/im.exec(headerText)?.[1];
        const expected = createHash("sha1")
          .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        if (!/^HTTP\/1\.1\s+101\b/i.test(headerText) || accept !== expected) {
          finish("unknown");
          return;
        }
        upgraded = true;
        try {
          sock.write(
            encodeClientTextFrame(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  clientInfo: { name: "nexting-occupancy-probe", version: "0.1.0" },
                },
              }),
            ),
          );
        } catch {
          finish("unknown");
          return;
        }
      }

      processFrames();
    });

    sock.once("error", () => finish("unknown"));
    sock.once("close", () => finish("unknown"));
  });
}
