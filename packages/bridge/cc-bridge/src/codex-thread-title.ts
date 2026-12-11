import { randomUUID } from "node:crypto";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import { createCodexDesktopStateSpawn } from "./codex-thread-source.js";
import { CODEX_CLIENT_NAME } from "./scanner.js";
import { resolveCodexQueryBin } from "./engine/codex-adapter.js";
import type { ChildLike, SpawnFn } from "./session-runner.js";
import {
  SessionTitleError,
  normalizeSessionTitle,
  type SessionTitleMutation,
} from "./session-title.js";

type CodexThreadTitleWriterOptions = {
  codexBin?: string;
  spawn?: SpawnFn;
  homedir?: string;
  timeoutMs?: number;
  now?: () => Date;
  newId?: () => string;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type JsonRpcError = {
  code?: unknown;
  message?: unknown;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const CODEX_THREAD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createCodexThreadTitleWriter(
  options: CodexThreadTitleWriterOptions = {},
): {
  rename(input: {
    sessionId: string;
    title: string;
    expectedTitleRevision?: string;
  }): Promise<SessionTitleMutation>;
} {
  const spawnFn: SpawnFn = options.spawn ?? createCodexDesktopStateSpawn();
  const home = options.homedir ?? os.homedir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? randomUUID;

  return {
    async rename(input) {
      if (!CODEX_THREAD_ID.test(input.sessionId))
        throw new SessionTitleError("session_not_found");
      const title = normalizeSessionTitle(input.title);

      let child: ChildLike;
      try {
        child = spawnFn(options.codexBin ?? resolveCodexQueryBin(), ["app-server"], { cwd: home });
      } catch (error) {
        throw new SessionTitleError(
          "native_write_failed",
          error instanceof Error ? error.message : "native_write_failed",
        );
      }

      let nextId = 0;
      let closed = false;
      const deadline = Date.now() + timeoutMs;
      const pending = new Map<number, PendingRequest>();

      const rejectPending = (error: Error) => {
        for (const request of pending.values()) {
          clearTimeout(request.timer);
          request.reject(error);
        }
        pending.clear();
      };

      const decoder = new StringDecoder("utf8");
      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer +=
          typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            continue;
          }
          const message = parsed as Record<string, unknown>;
          if (
            typeof message.id !== "number" ||
            (!("result" in message) && !("error" in message))
          ) {
            continue;
          }
          const request = pending.get(message.id);
          if (!request) continue;
          pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error) {
            const rpcError =
              typeof message.error === "object" && message.error !== null
                ? (message.error as JsonRpcError)
                : {};
            request.reject(
              new SessionTitleError(
                "native_write_failed",
                `rpc error ${String(rpcError.code ?? "unknown")}: ${String(rpcError.message ?? "unknown")}`,
              ),
            );
          } else {
            request.resolve(message.result);
          }
        }
      });
      child.on("error", (error: Error) => {
        if (!closed) rejectPending(error);
      });
      child.on("exit", () => {
        if (!closed)
          rejectPending(
            new SessionTitleError(
              "native_write_failed",
              "app-server exited before rename acknowledgement",
            ),
          );
      });

      const request = (method: string, params: unknown): Promise<unknown> => {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          const remainingMs = Math.max(1, deadline - Date.now());
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(
              new SessionTitleError(
                "native_timeout",
                `${method} exceeded the ${timeoutMs}ms rename deadline`,
              ),
            );
          }, remainingMs);
          pending.set(id, { resolve, reject, timer });
          try {
            child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
          } catch (error) {
            clearTimeout(timer);
            pending.delete(id);
            reject(
              new SessionTitleError(
                "native_write_failed",
                error instanceof Error ? error.message : "native_write_failed",
              ),
            );
          }
        });
      };

      try {
        await request("initialize", {
          clientInfo: {
            name: `${CODEX_CLIENT_NAME}-title-writer`,
            title: "Nexting Agent Control",
            version: "1.0.0",
          },
          capabilities: { experimentalApi: true },
        });
        await request("thread/name/set", {
          threadId: input.sessionId,
          name: title,
        });
        const titleUpdatedAt = now().toISOString();
        return {
          sessionId: input.sessionId,
          title,
          nameSource: "app-title",
          titleRevision: newId(),
          titleUpdatedAt,
        };
      } catch (error) {
        if (error instanceof SessionTitleError) throw error;
        throw new SessionTitleError(
          "native_write_failed",
          error instanceof Error ? error.message : "native_write_failed",
        );
      } finally {
        closed = true;
        rejectPending(new SessionTitleError("native_write_failed"));
        try {
          child.kill();
        } catch {
          /* already exited */
        }
      }
    },
  };
}
