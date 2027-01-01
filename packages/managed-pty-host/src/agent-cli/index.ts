import type { Readable, Writable } from "node:stream";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  actionCleanup,
  actionPost,
  actionRead,
  actionReadSession,
  actionResolve,
  actionScopes,
  actionSend,
  actionSkill,
  actionSpawn,
  actionStatus,
  actionStop,
  actionTree,
  actionWait,
  actionWake,
} from "./actions.js";
import {
  getBoolFlag,
  getStringFlag,
  parseAgentCliArgs,
  parseCsvList,
  parseNonNegativeInt,
  parsePositiveInt,
  parseSeqList,
} from "./args.js";
import { resolveAgentEnvConfig } from "./env.js";
import {
  formatCleanupResult,
  formatPostResult,
  formatReadResult,
  formatReadSessionResult,
  formatResolveResult,
  formatScopesResult,
  formatSkillResult,
  formatSpawnResult,
  formatStatusResult,
  formatStopResult,
  formatTreeResult,
  formatWaitResult,
  formatWakeSessionResult,
} from "./format.js";
import { serveMcpStdio } from "./mcp-server.js";

export * from "./actions.js";
export * from "./args.js";
export * from "./env.js";
export * from "./format.js";
export * from "./mcp-server.js";
export * from "./rpc-client.js";

export function formatAgentCliUsage(): string {
  return [
    "nexting-agent — Thin Nexting Multi-Agent Collaboration CLI & Stdio MCP",
    "",
    "Environment (auto-injected inside managed PTYs):",
    "  NEXTING_MEMBER_TOKEN      Scoped member token (never falls back to host root token)",
    "  NEXTING_MANAGED_PTY_ID    Current managed PTY ID",
    "  NEXTING_WORKSPACE_ID      Workspace ID (default scope: ws:<id>, else global-main)",
    "  NEXTING_MEMBER_HANDLE     Default handle (root fallback: coordinator)",
    "  NEXTING_ACCESS_PROFILE    read_only | workspace_write | full",
    "  NEXTING_MANAGED_PTY_DIR   Optional daemon state directory override",
    "  NEXTING_DAEMON_SOCKET     Optional daemon socket path override",
    "",
    "Commands:",
    "  spawn --engine <claude|codex|pi|kimi|opencode|gemini|shell> --cwd <dir>",
    "        [--handle <name>] [--isolation inherit|share|branch] [--base-ref <ref>]",
    "        [--branch <name>] [--access read_only|workspace_write|full] [--can-spawn-helpers]",
    "        [--brief <text>] [--scope <scopeId>] [--model <m>] [--command <cmd>] [--json]",
    "        A brief needs NEXTING_WORKSPACE_ID, --workspace-id <id>, or --scope ws:<id>.",
    "  post  --to <h1,h2> --summary <text> [--kind brief|msg|done|blocked]",
    "        [--body <text> | --body-file <path>] [--refs <#1,#2>] [--idempotency-key <key>]",
    "        [--scope <scopeId>] [--handle <name>] [--json]",
    "  read  [--since <seq>] [--seqs <1,2,3>] [--include-artifacts] [--limit <n>]",
    "        [--title <title> | --target <handle|ptyId>] [--engine <eng>] [--state active|paused|all]",
    "        [--lines <n>] [--max-bytes <n>] [--scope <scopeId>] [--json]",
    "  resolve --title <title> [--engine <eng>] [--state active|paused|all]",
    "        [--include-history] [--scope <scopeId>] [--json]",
    "  wake  (--title <title> | --target <handle|ptyId>) [--engine <eng>]",
    "        [--prompt <text>] [--kind brief|msg] [--refs <#1,#2>]",
    "        [--idempotency-key <key>] [--scope <scopeId>] [--json]",
    "  send  (--title <title> | --target <handle|ptyId>) --prompt <text>",
    "        [--engine <eng>] [--kind brief|msg] [--refs <#1,#2>]",
    "        [--idempotency-key <key>] [--scope <scopeId>] [--json]",
    "  wait  --since <seq> [--mentions-only true|false] [--timeout <ms>]",
    "        [--scope <scopeId>] [--handle <name>] [--json]",
    "  status [--include-history] [--scope <scopeId>] [--json]",
    "  tree   [--workspace-id <id>] [--json]",
    "  scopes [--account <key>] [--json]                                  (root only)",
    "  stop   <ptyId-or-handle> [--cleanup-workspace] [--force] [--signal <sig>] [--scope <scopeId>] [--json]",
    "  cleanup <workspaceIsolationId-or-ptyId> [--force] [--json]",
    "  skill  <status|install|uninstall> --target <codex|claude|pi|next> [--dry-run] [--root <dir>] [--home <dir>] [--force] [--json]",
    "  mcp                                                                Start JSON-RPC 2.0 stdio MCP server",
    "",
    "Global flags:",
    "  --dir <path>      Managed PTY daemon directory",
    "  --socket <path>   Daemon socket/pipe path override",
    "  --json            Emit machine-readable JSON output",
    "  --help, -h        Show help",
    "",
  ].join("\n");
}

export interface RunAgentCliOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: Writable;
  stderr?: Writable;
  stdin?: Readable;
}

export async function runAgentCli(
  argv: readonly string[],
  options: RunAgentCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;

  try {
    const parsed = parseAgentCliArgs(argv);
    const asJson = getBoolFlag(parsed.flags, "json") === true;

    if (
      parsed.command === "help" ||
      getBoolFlag(parsed.flags, "help") === true
    ) {
      stdout.write(formatAgentCliUsage());
      return 0;
    }

    const envConfig = resolveAgentEnvConfig(env, {
      dir: getStringFlag(parsed.flags, "dir"),
      socketPath: getStringFlag(parsed.flags, "socket"),
    });

    const emit = (data: unknown, formatText: () => string) => {
      if (asJson) {
        stdout.write(`${JSON.stringify(data)}\n`);
      } else {
        stdout.write(formatText());
      }
    };

    switch (parsed.command) {
      case "spawn": {
        const engine = getStringFlag(parsed.flags, "engine");
        const cwd = getStringFlag(parsed.flags, "cwd");
        if (!engine) {
          throw new ManagedPtyError("missing_args", "--engine is required for spawn");
        }
        if (!cwd) {
          throw new ManagedPtyError("missing_args", "--cwd is required for spawn");
        }
        const res = await actionSpawn(envConfig, {
          engine,
          cwd,
          handle: getStringFlag(parsed.flags, "handle"),
          isolation: getStringFlag(parsed.flags, "isolation") as
            | "inherit"
            | "share"
            | "branch"
            | undefined,
          baseRef: getStringFlag(parsed.flags, "base-ref"),
          branch: getStringFlag(parsed.flags, "branch"),
          access: getStringFlag(parsed.flags, "access") as
            | "read_only"
            | "workspace_write"
            | "full"
            | undefined,
          canSpawnHelpers: getBoolFlag(parsed.flags, "can-spawn-helpers"),
          brief: getStringFlag(parsed.flags, "brief"),
          scope: getStringFlag(parsed.flags, "scope"),
          workspaceId: getStringFlag(parsed.flags, "workspace-id"),
          model: getStringFlag(parsed.flags, "model"),
          command: getStringFlag(parsed.flags, "command"),
          ...(parsed.positional.length > 0 ? { args: [...parsed.positional] } : {}),
        });
        emit(res, () => formatSpawnResult(res));
        return 0;
      }

      case "post": {
        const rawTo = getStringFlag(parsed.flags, "to");
        const summary = getStringFlag(parsed.flags, "summary");
        if (!summary) {
          throw new ManagedPtyError("missing_args", "--summary <text> is required for post");
        }
        const to = rawTo !== undefined ? parseCsvList(rawTo) : [];
        const rawRefs = getStringFlag(parsed.flags, "refs");
        const refs = rawRefs !== undefined ? parseCsvList(rawRefs) : undefined;
        const res = await actionPost(envConfig, {
          to,
          summary,
          kind: getStringFlag(parsed.flags, "kind") as
            | "brief"
            | "msg"
            | "done"
            | "blocked"
            | undefined,
          body: getStringFlag(parsed.flags, "body"),
          bodyFile: getStringFlag(parsed.flags, "body-file"),
          refs,
          idempotencyKey: getStringFlag(parsed.flags, "idempotency-key"),
          scope: getStringFlag(parsed.flags, "scope"),
          handle: getStringFlag(parsed.flags, "handle"),
        });
        emit(res, () => formatPostResult(res));
        return 0;
      }

      case "read": {
        const title = getStringFlag(parsed.flags, "title");
        const target = getStringFlag(parsed.flags, "target");
        const rawSince = getStringFlag(parsed.flags, "since");
        const rawSeqs = getStringFlag(parsed.flags, "seqs");
        const rawLimit = getStringFlag(parsed.flags, "limit");
        if (title !== undefined || target !== undefined) {
          if (rawSince !== undefined || rawSeqs !== undefined) {
            throw new ManagedPtyError(
              "invalid_args",
              "--title/--target cannot be combined with board event flags --since/--seqs",
            );
          }
          const rawLines = getStringFlag(parsed.flags, "lines");
          const rawMaxBytes = getStringFlag(parsed.flags, "max-bytes");
          const res = await actionReadSession(envConfig, {
            title,
            target,
            engine: getStringFlag(parsed.flags, "engine"),
            state: getStringFlag(parsed.flags, "state") as "active" | "paused" | "all" | undefined,
            lines: rawLines !== undefined ? parsePositiveInt(rawLines, "--lines") : undefined,
            maxBytes:
              rawMaxBytes !== undefined ? parsePositiveInt(rawMaxBytes, "--max-bytes") : undefined,
            scope: getStringFlag(parsed.flags, "scope"),
          });
          emit(res, () => formatReadSessionResult(res));
          return 0;
        }
        const res = await actionRead(envConfig, {
          since: rawSince !== undefined ? parseNonNegativeInt(rawSince, "--since") : undefined,
          seqs: rawSeqs !== undefined ? parseSeqList(rawSeqs) : undefined,
          includeArtifacts: getBoolFlag(parsed.flags, "include-artifacts"),
          limit: rawLimit !== undefined ? parsePositiveInt(rawLimit, "--limit") : undefined,
          scope: getStringFlag(parsed.flags, "scope"),
        });
        emit(res, () => formatReadResult(res));
        return 0;
      }

      case "resolve": {
        const title = getStringFlag(parsed.flags, "title");
        if (!title) {
          throw new ManagedPtyError("missing_args", "--title <title> is required for resolve");
        }
        const res = await actionResolve(envConfig, {
          title,
          engine: getStringFlag(parsed.flags, "engine"),
          state: getStringFlag(parsed.flags, "state") as "active" | "paused" | "all" | undefined,
          includeHistory: getBoolFlag(parsed.flags, "include-history"),
          scope: getStringFlag(parsed.flags, "scope"),
        });
        emit(res, () => formatResolveResult(res));
        return 0;
      }

      case "wake": {
        const title = getStringFlag(parsed.flags, "title");
        const target = getStringFlag(parsed.flags, "target");
        if (!title && !target) {
          throw new ManagedPtyError(
            "missing_args",
            "--title <title> or --target <handle|ptyId> is required for wake",
          );
        }
        const rawRefs = getStringFlag(parsed.flags, "refs");
        const refs = rawRefs !== undefined ? parseCsvList(rawRefs) : undefined;
        const res = await actionWake(envConfig, {
          title,
          target,
          engine: getStringFlag(parsed.flags, "engine"),
          prompt: getStringFlag(parsed.flags, "prompt"),
          kind: getStringFlag(parsed.flags, "kind") as "brief" | "msg" | undefined,
          refs,
          idempotencyKey: getStringFlag(parsed.flags, "idempotency-key"),
          scope: getStringFlag(parsed.flags, "scope"),
        });
        emit(res, () => formatWakeSessionResult(res));
        return 0;
      }

      case "send": {
        const title = getStringFlag(parsed.flags, "title");
        const target = getStringFlag(parsed.flags, "target");
        const prompt = getStringFlag(parsed.flags, "prompt");
        if (!title && !target) {
          throw new ManagedPtyError(
            "missing_args",
            "--title <title> or --target <handle|ptyId> is required for send",
          );
        }
        if (!prompt) {
          throw new ManagedPtyError("missing_args", "--prompt <text> is required for send");
        }
        const rawRefs = getStringFlag(parsed.flags, "refs");
        const refs = rawRefs !== undefined ? parseCsvList(rawRefs) : undefined;
        const res = await actionSend(envConfig, {
          title,
          target,
          engine: getStringFlag(parsed.flags, "engine"),
          prompt,
          kind: getStringFlag(parsed.flags, "kind") as "brief" | "msg" | undefined,
          refs,
          idempotencyKey: getStringFlag(parsed.flags, "idempotency-key"),
          scope: getStringFlag(parsed.flags, "scope"),
        });
        emit(res, () => formatWakeSessionResult(res));
        return 0;
      }

      case "wait": {
        const rawSince = getStringFlag(parsed.flags, "since");
        if (rawSince === undefined) {
          throw new ManagedPtyError(
            "missing_args",
            "--since <seq> is required for wait (pass the highest #seq you have seen)",
          );
        }
        const rawTimeout = getStringFlag(parsed.flags, "timeout");
        const res = await actionWait(envConfig, {
          since: parseNonNegativeInt(rawSince, "--since"),
          mentionsOnly: getBoolFlag(parsed.flags, "mentions-only"),
          timeoutMs:
            rawTimeout !== undefined ? parseNonNegativeInt(rawTimeout, "--timeout") : undefined,
          scope: getStringFlag(parsed.flags, "scope"),
          handle: getStringFlag(parsed.flags, "handle"),
        });
        emit(res, () => formatWaitResult(res));
        return 0;
      }

      case "status": {
        const res = await actionStatus(envConfig, {
          scope: getStringFlag(parsed.flags, "scope"),
          includeHistory: getBoolFlag(parsed.flags, "include-history"),
        });
        emit(res, () => formatStatusResult(res));
        return 0;
      }

      case "tree": {
        const res = await actionTree(envConfig, {
          workspaceId: getStringFlag(parsed.flags, "workspace-id"),
        });
        emit(res, () => formatTreeResult(res));
        return 0;
      }

      case "scopes": {
        const res = await actionScopes(envConfig, {
          accountKey: getStringFlag(parsed.flags, "account"),
        });
        emit(res, () => formatScopesResult(res));
        return 0;
      }

      case "stop": {
        const target = parsed.positional[0];
        if (!target) {
          throw new ManagedPtyError(
            "missing_args",
            "Usage: nexting-agent stop <ptyId-or-handle> [--cleanup-workspace] [--force]",
          );
        }
        const res = await actionStop(envConfig, {
          target,
          cleanupWorkspace: getBoolFlag(parsed.flags, "cleanup-workspace"),
          force: getBoolFlag(parsed.flags, "force"),
          signal: getStringFlag(parsed.flags, "signal"),
          scope: getStringFlag(parsed.flags, "scope"),
        });
        emit(res, () => formatStopResult(res));
        return 0;
      }

      case "cleanup": {
        const target = parsed.positional[0];
        if (!target) {
          throw new ManagedPtyError(
            "missing_args",
            "Usage: nexting-agent cleanup <workspaceIsolationId-or-ptyId> [--force]",
          );
        }
        const res = await actionCleanup(envConfig, {
          target,
          force: getBoolFlag(parsed.flags, "force"),
        });
        emit(res, () => formatCleanupResult(res));
        return 0;
      }

      case "skill": {
        const sub = parsed.positional[0];
        const target = getStringFlag(parsed.flags, "target");
        if (!sub || (sub !== "status" && sub !== "install" && sub !== "uninstall")) {
          throw new ManagedPtyError(
            "missing_args",
            "Usage: nexting-agent skill <status|install|uninstall> --target <codex|claude|pi|next> [--dry-run] [--root <dir>]",
          );
        }
        if (!target) {
          throw new ManagedPtyError(
            "missing_args",
            "--target <codex|claude|pi|next> is required for skill command",
          );
        }
        const res = actionSkill({
          action: sub,
          target,
          dryRun: getBoolFlag(parsed.flags, "dry-run"),
          force: getBoolFlag(parsed.flags, "force"),
          targetRoot: getStringFlag(parsed.flags, "root"),
          homeDir: getStringFlag(parsed.flags, "home"),
        });
        emit(res, () => formatSkillResult(res));
        return 0;
      }

      case "mcp": {
        await serveMcpStdio({
          envConfig,
          input: options.stdin,
          output: stdout,
        });
        return 0;
      }

      default:
        throw new ManagedPtyError(
          "unknown_command",
          `Unknown command "${parsed.command}". Run "nexting-agent --help" for usage.`,
        );
    }
  } catch (err) {
    const code = err instanceof ManagedPtyError ? err.code : "operation_failed";
    const message = err instanceof Error ? err.message : String(err);
    const wantsJson = argv.includes("--json");
    if (wantsJson) {
      stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    } else {
      stderr.write(`[nexting-agent] error (${code}): ${message}\n`);
    }
    return 1;
  }
}
