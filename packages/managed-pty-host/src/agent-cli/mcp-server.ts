import type { Readable, Writable } from "node:stream";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  actionCleanup,
  actionPost,
  actionRead,
  actionReadSession,
  actionResolve,
  actionSend,
  actionSpawn,
  actionStatus,
  actionStop,
  actionTree,
  actionWait,
  actionWake,
} from "./actions.js";
import type { AgentEnvConfig } from "./env.js";

const DEFAULT_MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_MCP_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_HEADER_BYTES = 16 * 1024;

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: McpToolAnnotations;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "nexting_spawn",
    description:
      "Spawn a helper agent or shell in a managed PTY with optional workspace isolation, access profile, and initial board brief.",
    annotations: {
      title: "Spawn Managed Helper Agent",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["engine", "cwd"],
      properties: {
        engine: {
          type: "string",
          enum: ["claude", "codex", "pi", "kimi", "opencode", "gemini", "shell"],
        },
        cwd: { type: "string", description: "Working directory for the spawned agent." },
        handle: { type: "string", description: "Unique handle for ownership tree and board." },
        isolation: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "Workspace isolation mode (default: inherit).",
        },
        baseRef: { type: "string", description: "Optional Git base ref for share/branch isolation." },
        branch: { type: "string", description: "Optional Git branch name for isolated workspace." },
        access: {
          type: "string",
          enum: ["read_only", "workspace_write", "full"],
          description: "Access profile cap enforced by Runtime.",
        },
        canSpawnHelpers: {
          type: "boolean",
          description: "Allow spawned agent to spawn its own helpers.",
        },
        brief: {
          type: "string",
          description: "Initial brief for this worker. Requires a workspace from the environment, workspaceId, or a matching ws:<id> scope.",
        },
        scope: { type: "string", description: "Optional board scope override." },
        workspaceId: { type: "string", description: "Optional workspace ID override." },
        model: { type: "string", description: "Optional model override." },
        command: { type: "string", description: "Optional command override." },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Optional arguments passed to a shell command.",
        },
      },
    },
  },
  {
    name: "nexting_post",
    description: "Post a structured event onto the workspace AOF+seq board.",
    annotations: {
      title: "Post Board Event",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["to", "summary"],
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description: "Target handles that must act next (or [] for log-only note).",
        },
        summary: { type: "string", description: "Concise one-line summary (<= 512 chars)." },
        kind: {
          type: "string",
          enum: ["brief", "msg", "done", "blocked"],
          description: "Event kind (default: msg).",
        },
        body: {
          type: "string",
          description: "Optional detailed body (>4KB auto-externalizes to board artifacts).",
        },
        bodyFile: {
          type: "string",
          description: "Optional path to UTF-8 file used as body (mutually exclusive with body).",
        },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Prior event refs such as ['#1', '#4'].",
        },
        idempotencyKey: {
          type: "string",
          description: "Optional deduplication key for retried posts.",
        },
        scope: { type: "string" },
        handle: { type: "string" },
      },
    },
  },
  {
    name: "nexting_read",
    description:
      "Read events from the AOF+seq board by sequence cursor/seqs, or read a bounded tail of a visible session's live screen / paused transcript by `title` or `target`.",
    annotations: {
      title: "Read Board Events or Session Tail",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        since: { type: "integer", minimum: 0 },
        seqs: { type: "array", items: { type: "integer", minimum: 1 } },
        includeArtifacts: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
        title: {
          type: "string",
          description: "Sidebar display title of a visible session to read read-only.",
        },
        target: {
          type: "string",
          description: "Member handle or ptyId of a visible session to read read-only.",
        },
        engine: {
          type: "string",
          description: "Optional engine filter (e.g. codex, claude, pi) when reading a session.",
        },
        state: {
          type: "string",
          enum: ["active", "paused", "all"],
          description: "Optional session state filter when reading a session (default: all).",
        },
        lines: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Max tail lines to return when reading a session (default: 80, max: 200).",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          maximum: 16384,
          description: "Max UTF-8 byte budget when reading a session (default/max: 16384).",
        },
        scope: { type: "string" },
      },
    },
  },
  {
    name: "nexting_resolve",
    description:
      "Deterministically resolve a visible workspace session by sidebar display title (fail-closed: returns ambiguous on multiple or fuzzy-only matches).",
    annotations: {
      title: "Resolve Session by Title",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: {
          type: "string",
          description: "Human-readable sidebar display title to resolve.",
        },
        engine: {
          type: "string",
          description: "Optional engine filter (e.g. codex, claude, pi).",
        },
        state: {
          type: "string",
          enum: ["active", "paused", "all"],
          description: "Optional state filter (default: all).",
        },
        includeHistory: {
          type: "boolean",
          description: "Include uncoalesced historical member records when true.",
        },
        scope: { type: "string" },
      },
    },
  },
  {
    name: "nexting_wait",
    description:
      "Race-free wait for new board events strictly after `since` (pass highest #seq you have seen).",
    annotations: {
      title: "Wait for Board Events",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["since"],
      properties: {
        since: {
          type: "integer",
          minimum: 0,
          description: "Highest #seq already seen by this agent.",
        },
        mentionsOnly: {
          type: "boolean",
          description: "Wake only on events targeting this agent handle or 'all'.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 0,
          maximum: 300000,
          description: "Maximum wait time in milliseconds.",
        },
        scope: { type: "string" },
        handle: { type: "string" },
      },
    },
  },
  {
    name: "nexting_status",
    description:
      "Inspect board scope status, coalesced visible sessions (with display titles & sidebar order), roster, cursors, and stalled flags.",
    annotations: {
      title: "Inspect Board Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        scope: { type: "string" },
        includeHistory: { type: "boolean" },
      },
    },
  },
  {
    name: "nexting_wake",
    description:
      "Safely wake a paused sibling or descendant session by sidebar title or target handle/ptyId (runs fail-closed occupancy check, reuses logical handle with a freshly minted token, and optionally sends an initial prompt).",
    annotations: {
      title: "Wake Paused Session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: {
          type: "string",
          description: "Sidebar display title of the target session to wake.",
        },
        target: {
          type: "string",
          description: "Member handle or ptyId of the target session to wake.",
        },
        engine: {
          type: "string",
          description: "Optional engine filter (e.g. codex, claude, pi).",
        },
        prompt: {
          type: "string",
          description: "Optional initial instruction to post & deliver after waking.",
        },
        kind: {
          type: "string",
          enum: ["brief", "msg"],
          description: "Optional board event kind when prompt is provided (default: msg).",
        },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Optional prior board event refs such as ['#1', '#4'].",
        },
        idempotencyKey: {
          type: "string",
          description: "Optional deduplication key for retried wake/send requests.",
        },
        reuseIfRunning: {
          type: "boolean",
          description: "When true (default), reuses the session if it is already running.",
        },
        scope: { type: "string" },
      },
    },
  },
  {
    name: "nexting_send",
    description:
      "Send an instruction to an active or paused sibling/descendant session by sidebar title or target handle/ptyId (reuses running session or safely wakes paused session after occupancy check; respects human_intervened).",
    annotations: {
      title: "Send Instruction to Session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        title: {
          type: "string",
          description: "Sidebar display title of the target session.",
        },
        target: {
          type: "string",
          description: "Member handle or ptyId of the target session.",
        },
        engine: {
          type: "string",
          description: "Optional engine filter (e.g. codex, claude, pi).",
        },
        prompt: {
          type: "string",
          description: "Instruction to post to the board and deliver to the target session.",
        },
        kind: {
          type: "string",
          enum: ["brief", "msg"],
          description: "Optional board event kind (default: msg).",
        },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Optional prior board event refs such as ['#1', '#4'].",
        },
        idempotencyKey: {
          type: "string",
          description: "Optional deduplication key for retried sends.",
        },
        scope: { type: "string" },
      },
    },
  },
  {
    name: "nexting_tree",
    description: "Inspect the Managed PTY ownership tree (owners, helpers, access profiles, states).",
    annotations: {
      title: "Inspect Ownership Tree",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        workspaceId: { type: "string" },
      },
    },
  },
  {
    name: "nexting_stop",
    description:
      "Stop a managed PTY by ptyId or handle (does not cascade-kill helpers; inspect orphanedHelperPtyIds).",
    annotations: {
      title: "Stop Managed PTY",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target"],
      properties: {
        target: { type: "string", description: "PTY ID (pty_...) or member handle." },
        cleanupWorkspace: { type: "boolean" },
        force: { type: "boolean" },
        signal: { type: "string" },
        scope: { type: "string" },
      },
    },
  },
  {
    name: "nexting_cleanup",
    description:
      "Clean up a provisioned isolated workspace by workspaceIsolationId or ptyId (refuses unlanded changes unless force=true).",
    annotations: {
      title: "Clean Up Isolated Workspace",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target"],
      properties: {
        target: { type: "string", description: "workspaceIsolationId or ptyId (pty_...)." },
        force: { type: "boolean" },
      },
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

type FramingMode = "ndjson" | "content-length";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") {
    throw new ManagedPtyError("invalid_args", `${key} must be a string`);
  }
  return v;
}

function asOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") {
    throw new ManagedPtyError("invalid_args", `${key} must be a boolean`);
  }
  return v;
}

function asOptionalInt(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new ManagedPtyError("invalid_args", `${key} must be an integer`);
  }
  return v;
}

function asOptionalStringArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
    throw new ManagedPtyError("invalid_args", `${key} must be an array of strings`);
  }
  return v;
}

function asOptionalIntArray(obj: Record<string, unknown>, key: string): number[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "number" && Number.isSafeInteger(item))) {
    throw new ManagedPtyError("invalid_args", `${key} must be an array of integers`);
  }
  return v;
}

async function dispatchMcpTool(
  envConfig: AgentEnvConfig,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    throw new ManagedPtyError("invalid_args", "Tool arguments must be an object");
  }

  switch (name) {
    case "nexting_spawn": {
      const engine = asOptionalString(args, "engine");
      const cwd = asOptionalString(args, "cwd");
      if (!engine || !cwd) {
        throw new ManagedPtyError("missing_args", "engine and cwd are required");
      }
      return actionSpawn(envConfig, {
        engine,
        cwd,
        handle: asOptionalString(args, "handle"),
        isolation: asOptionalString(args, "isolation") as "inherit" | "share" | "branch" | undefined,
        baseRef: asOptionalString(args, "baseRef"),
        branch: asOptionalString(args, "branch"),
        access: asOptionalString(args, "access") as
          | "read_only"
          | "workspace_write"
          | "full"
          | undefined,
        canSpawnHelpers: asOptionalBoolean(args, "canSpawnHelpers"),
        brief: asOptionalString(args, "brief"),
        scope: asOptionalString(args, "scope"),
        workspaceId: asOptionalString(args, "workspaceId"),
        model: asOptionalString(args, "model"),
        command: asOptionalString(args, "command"),
        args: asOptionalStringArray(args, "args"),
      });
    }

    case "nexting_post": {
      const to = asOptionalStringArray(args, "to");
      const summary = asOptionalString(args, "summary");
      if (!to || !summary) {
        throw new ManagedPtyError("missing_args", "to (string[]) and summary are required");
      }
      return actionPost(envConfig, {
        to,
        summary,
        kind: asOptionalString(args, "kind") as "brief" | "msg" | "done" | "blocked" | undefined,
        body: asOptionalString(args, "body"),
        bodyFile: asOptionalString(args, "bodyFile"),
        refs: asOptionalStringArray(args, "refs"),
        idempotencyKey: asOptionalString(args, "idempotencyKey"),
        scope: asOptionalString(args, "scope"),
        handle: asOptionalString(args, "handle"),
      });
    }

    case "nexting_read": {
      const title = asOptionalString(args, "title");
      const target = asOptionalString(args, "target");
      const since = asOptionalInt(args, "since");
      const seqs = asOptionalIntArray(args, "seqs");
      if (title !== undefined || target !== undefined) {
        if (since !== undefined || seqs !== undefined) {
          throw new ManagedPtyError(
            "invalid_args",
            "title/target cannot be combined with since/seqs",
          );
        }
        return actionReadSession(envConfig, {
          title,
          target,
          engine: asOptionalString(args, "engine"),
          state: asOptionalString(args, "state") as "active" | "paused" | "all" | undefined,
          lines: asOptionalInt(args, "lines"),
          maxBytes: asOptionalInt(args, "maxBytes"),
          scope: asOptionalString(args, "scope"),
        });
      }
      return actionRead(envConfig, {
        since,
        seqs,
        includeArtifacts: asOptionalBoolean(args, "includeArtifacts"),
        limit: asOptionalInt(args, "limit"),
        scope: asOptionalString(args, "scope"),
      });
    }

    case "nexting_resolve": {
      const title = asOptionalString(args, "title");
      if (!title) {
        throw new ManagedPtyError("missing_args", "title is required");
      }
      return actionResolve(envConfig, {
        title,
        engine: asOptionalString(args, "engine"),
        state: asOptionalString(args, "state") as "active" | "paused" | "all" | undefined,
        includeHistory: asOptionalBoolean(args, "includeHistory"),
        scope: asOptionalString(args, "scope"),
      });
    }

    case "nexting_wait": {
      const since = asOptionalInt(args, "since");
      if (since === undefined) {
        throw new ManagedPtyError("missing_args", "since is required");
      }
      return actionWait(envConfig, {
        since,
        mentionsOnly: asOptionalBoolean(args, "mentionsOnly"),
        timeoutMs: asOptionalInt(args, "timeoutMs"),
        scope: asOptionalString(args, "scope"),
        handle: asOptionalString(args, "handle"),
      });
    }

    case "nexting_status": {
      return actionStatus(envConfig, {
        scope: asOptionalString(args, "scope"),
        includeHistory: asOptionalBoolean(args, "includeHistory"),
      });
    }

    case "nexting_wake": {
      const title = asOptionalString(args, "title");
      const target = asOptionalString(args, "target");
      if (!title && !target) {
        throw new ManagedPtyError("missing_args", "title or target is required");
      }
      return actionWake(envConfig, {
        title,
        target,
        engine: asOptionalString(args, "engine"),
        prompt: asOptionalString(args, "prompt"),
        kind: asOptionalString(args, "kind") as "brief" | "msg" | undefined,
        refs: asOptionalStringArray(args, "refs"),
        idempotencyKey: asOptionalString(args, "idempotencyKey"),
        reuseIfRunning: asOptionalBoolean(args, "reuseIfRunning"),
        scope: asOptionalString(args, "scope"),
      });
    }

    case "nexting_send": {
      const title = asOptionalString(args, "title");
      const target = asOptionalString(args, "target");
      const prompt = asOptionalString(args, "prompt");
      if (!title && !target) {
        throw new ManagedPtyError("missing_args", "title or target is required");
      }
      if (!prompt) {
        throw new ManagedPtyError("missing_args", "prompt is required");
      }
      return actionSend(envConfig, {
        title,
        target,
        engine: asOptionalString(args, "engine"),
        prompt,
        kind: asOptionalString(args, "kind") as "brief" | "msg" | undefined,
        refs: asOptionalStringArray(args, "refs"),
        idempotencyKey: asOptionalString(args, "idempotencyKey"),
        scope: asOptionalString(args, "scope"),
      });
    }

    case "nexting_tree": {
      return actionTree(envConfig, {
        workspaceId: asOptionalString(args, "workspaceId"),
      });
    }

    case "nexting_stop": {
      const target = asOptionalString(args, "target");
      if (!target) {
        throw new ManagedPtyError("missing_args", "target is required");
      }
      return actionStop(envConfig, {
        target,
        cleanupWorkspace: asOptionalBoolean(args, "cleanupWorkspace"),
        force: asOptionalBoolean(args, "force"),
        signal: asOptionalString(args, "signal"),
        scope: asOptionalString(args, "scope"),
      });
    }

    case "nexting_cleanup": {
      const target = asOptionalString(args, "target");
      if (!target) {
        throw new ManagedPtyError("missing_args", "target is required");
      }
      return actionCleanup(envConfig, {
        target,
        force: asOptionalBoolean(args, "force"),
      });
    }

    default:
      throw new ManagedPtyError("unknown_tool", `Unknown MCP tool "${name}"`);
  }
}

export interface ServeMcpStdioOptions {
  envConfig: AgentEnvConfig;
  input?: Readable;
  output?: Writable;
  serverVersion?: string;
}

export function serveMcpStdio(options: ServeMcpStdioOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const serverVersion = options.serverVersion ?? "0.1.0";

  let buffer: Buffer = Buffer.alloc(0);
  let framing: FramingMode = "ndjson";
  const inFlight = new Set<Promise<void>>();

  const writeResponse = (payload: Record<string, unknown>, mode: FramingMode): void => {
    const json = JSON.stringify(payload);
    if (mode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const handleMessage = async (rawText: string, mode: FramingMode): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
        mode,
      );
      return;
    }

    if (!isPlainObject(parsed)) {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        },
        mode,
      );
      return;
    }

    const req = parsed as JsonRpcRequest;
    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
    const id = req.id ?? null;
    const method = typeof req.method === "string" ? req.method : "";

    // Notifications carry no `id` and expect no reply.
    if (!hasId) {
      return;
    }

    if (method === "initialize") {
      const params = isPlainObject(req.params) ? req.params : {};
      const protocolVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_MCP_PROTOCOL_VERSION;
      writeResponse(
        {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: "nexting-agent",
              version: serverVersion,
            },
          },
        },
        mode,
      );
      return;
    }

    if (method === "ping") {
      writeResponse({ jsonrpc: "2.0", id, result: {} }, mode);
      return;
    }

    if (method === "tools/list") {
      writeResponse(
        {
          jsonrpc: "2.0",
          id,
          result: {
            tools: MCP_TOOLS,
          },
        },
        mode,
      );
      return;
    }

    if (method === "tools/call") {
      const params = isPlainObject(req.params) ? req.params : null;
      const toolName = params && typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        writeResponse(
          {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: tools/call requires tool name" },
          },
          mode,
        );
        return;
      }
      if (!MCP_TOOLS.some((t) => t.name === toolName)) {
        writeResponse(
          {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          },
          mode,
        );
        return;
      }

      try {
        const data = await dispatchMcpTool(options.envConfig, toolName, params?.arguments);
        writeResponse(
          {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(data) }],
              structuredContent: data,
              isError: false,
            },
          },
          mode,
        );
      } catch (err) {
        const code = err instanceof ManagedPtyError ? err.code : "operation_failed";
        const message = err instanceof Error ? err.message : String(err);
        writeResponse(
          {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: { code, message } }),
                },
              ],
              isError: true,
            },
          },
          mode,
        );
      }
      return;
    }

    writeResponse(
      {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
      mode,
    );
  };

  const enqueueMessage = (rawText: string, mode: FramingMode): void => {
    const task = handleMessage(rawText, mode).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // Skip leading blank CR/LF lines between messages.
      let skip = 0;
      while (skip < buffer.length && (buffer[skip] === 0x0a || buffer[skip] === 0x0d)) {
        skip += 1;
      }
      if (skip > 0) {
        buffer = buffer.subarray(skip);
      }
      if (buffer.length === 0) break;

      const firstByte = buffer[0];
      const headAscii = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
      const looksLikeHeader =
        firstByte !== 0x7b && // '{'
        firstByte !== 0x5b && // '['
        /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(headAscii);
      if (looksLikeHeader) {
        const sepCrlf = buffer.indexOf("\r\n\r\n");
        const sepLf = sepCrlf < 0 ? buffer.indexOf("\n\n") : -1;
        const headerEnd = sepCrlf >= 0 ? sepCrlf : sepLf;
        const sepLen = sepCrlf >= 0 ? 4 : 2;
        if (headerEnd < 0) {
          if (buffer.length > MAX_MCP_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "MCP header exceeds maximum byte limit" },
              },
              "content-length",
            );
          }
          break;
        }
        if (headerEnd > MAX_MCP_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "MCP header exceeds maximum byte limit" },
            },
            "content-length",
          );
          break;
        }

        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /^content-length\s*:\s*(\d+)\s*$/im.exec(headerText);
        const contentLen = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_MCP_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Invalid Content-Length header" },
            },
            "content-length",
          );
          break;
        }
        const totalLen = headerEnd + sepLen + contentLen;
        if (buffer.length < totalLen) break;

        const body = buffer.subarray(headerEnd + sepLen, totalLen).toString("utf8");
        buffer = buffer.subarray(totalLen);
        framing = "content-length";
        enqueueMessage(body, "content-length");
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx < 0) {
        if (buffer.length > MAX_MCP_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Message exceeds maximum byte limit" },
            },
            framing,
          );
        }
        break;
      }

      const line = buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line.length > 0) {
        framing = "ndjson";
        enqueueMessage(line, "ndjson");
      }
    }
  };

  return new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
      drainBuffer();
    };

    const onEnd = () => {
      // Flush any trailing unterminated NDJSON line on EOF.
      const trailing = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (
        trailing.length > 0 &&
        !/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(trailing.slice(0, 64))
      ) {
        enqueueMessage(trailing, "ndjson");
      }
      void Promise.allSettled([...inFlight]).then(() => resolve());
    };

    const onError = (err: Error) => {
      reject(err);
    };

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    input.resume();
  });
}
