import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import { createCodexDesktopStateSpawn } from "./codex-thread-source.js";
import { CODEX_CLIENT_NAME } from "./scanner.js";
import { resolveCodexQueryBin } from "./engine/codex-adapter.js";
import type { ChildLike, SpawnFn } from "./session-runner.js";
import type { CodexSessionMutationAction } from "./protocol.js";

export type CodexSidebarActionErrorCode =
  | "invalid_request"
  | "session_not_found"
  | "native_write_failed"
  | "native_timeout";

export class CodexSidebarActionError extends Error {
  readonly code: CodexSidebarActionErrorCode;
  constructor(code: CodexSidebarActionErrorCode, message?: string) {
    super(message ?? code);
    this.name = "CodexSidebarActionError";
    this.code = code;
  }
}

type Options = {
  codexBin?: string;
  spawn?: SpawnFn;
  homedir?: string;
  timeoutMs?: number;
};

const THREAD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = new Set<CodexSessionMutationAction>([
  "archive",
  "unarchive",
  "pin",
  "unpin",
]);

function assertThreadId(value: string): void {
  if (!THREAD_ID.test(value))
    throw new CodexSidebarActionError("session_not_found");
}

function unsupportedPinMutation(): never {
  // Desktop's authoritative set-thread-pinned action is private Electron IPC.
  // Rewriting its whole global-state file races the Desktop's in-memory store and
  // can erase unrelated sidebar state, so external pin writes must fail closed.
  throw new CodexSidebarActionError(
    "native_write_failed",
    "Codex Desktop does not expose an external pin mutation API",
  );
}

async function runThreadMutation(
  spawnFn: SpawnFn,
  codexBin: string,
  home: string,
  sessionId: string,
  action: "archive" | "unarchive",
  timeoutMs: number,
): Promise<void> {
  // Archive RPCs require an acknowledged native app-server write. Keep this
  // child one-shot instead of widening the long-lived thread/list child beyond
  // its read-only contract; kill it immediately after the one mutation settles.
  let child: ChildLike;
  try {
    child = spawnFn(codexBin, ["app-server"], { cwd: home });
  } catch (error) {
    throw new CodexSidebarActionError(
      "native_write_failed",
      error instanceof Error ? error.message : "spawn failed",
    );
  }
  const deadline = Date.now() + timeoutMs;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let nextId = 0;
  let closed = false;
  const pending = new Map<
    number,
    { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  const fail = (error: Error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  child.stdout.on("data", (chunk) => {
    buffer +=
      typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          continue;
        message = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      if (
        typeof message.id !== "number" ||
        (!("result" in message) && !("error" in message))
      )
        continue;
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const rpc =
          typeof message.error === "object" && message.error !== null
            ? (message.error as { message?: unknown })
            : {};
        request.reject(
          new CodexSidebarActionError(
            "session_not_found",
            String(rpc.message ?? "Codex rejected the mutation"),
          ),
        );
      } else request.resolve();
    }
  });
  child.on("error", (error: Error) => {
    if (!closed)
      fail(new CodexSidebarActionError("native_write_failed", error.message));
  });
  child.on("exit", () => {
    if (!closed)
      fail(
        new CodexSidebarActionError(
          "native_write_failed",
          "app-server exited before acknowledgement",
        ),
      );
  });
  const request = (method: string, params: unknown): Promise<void> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const remaining = Math.max(1, deadline - Date.now());
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new CodexSidebarActionError(
            "native_timeout",
            `${method} exceeded ${timeoutMs}ms`,
          ),
        );
      }, remaining);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(
          new CodexSidebarActionError(
            "native_write_failed",
            error instanceof Error ? error.message : "write failed",
          ),
        );
      }
    });
  };
  try {
    await request("initialize", {
      clientInfo: {
        name: `${CODEX_CLIENT_NAME}-sidebar-writer`,
        title: "Nexting Agent Control",
        version: "1.0.0",
      },
      capabilities: { experimentalApi: true },
    });
    await request(`thread/${action}`, { threadId: sessionId });
  } finally {
    closed = true;
    fail(new CodexSidebarActionError("native_write_failed"));
    try {
      child.kill();
    } catch {
      /* already exited */
    }
  }
}

export function createCodexSidebarActionWriter(options: Options = {}): {
  mutate(input: {
    sessionId: string;
    action: CodexSessionMutationAction;
  }): Promise<void>;
} {
  const spawnFn = options.spawn ?? createCodexDesktopStateSpawn();
  const home = options.homedir ?? os.homedir();
  const timeoutMs = options.timeoutMs ?? 10_000;
  let mutationTail = Promise.resolve();
  return {
    async mutate(input) {
      if (!ACTIONS.has(input.action))
        throw new CodexSidebarActionError("invalid_request");
      assertThreadId(input.sessionId);
      const mutation = mutationTail.then(async () => {
        if (input.action === "pin" || input.action === "unpin") {
          unsupportedPinMutation();
        } else {
          await runThreadMutation(
            spawnFn,
            options.codexBin ?? resolveCodexQueryBin(),
            home,
            input.sessionId,
            input.action,
            timeoutMs,
          );
        }
      });
      mutationTail = mutation.catch(() => undefined);
      await mutation;
    },
  };
}
