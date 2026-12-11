import { createHash } from "node:crypto";
import { resolveCliForLaunch } from "../cli-paths.js";
// Claude Code engine adapter. Wraps the existing (unchanged) claude stdin-encode +
// stream-translate + stream-json spawn flags. Behavior identical to the pre-refactor
// hardcoded path — covered by the existing session-runner / translate / encode tests.

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { EngineAdapter, AdapterIO } from "./adapter.js";
import {
  buildInitializeLine,
  buildUserMessageLine,
  buildControlAllowLine,
  buildControlDenyLine,
  buildSetModelLine,
} from "../stdin-encode.js";
import { translateChildEvent } from "../stream-translate.js";
import { providerLaunchForResume } from "../claude-harness-command.js";
import type { ClaudeProviderLaunch } from "../harness-env.js";

type ClaudeBinaryResolverOptions = {
  home: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
  nativeVersions?: string[];
  platform?: NodeJS.Platform;
};

export function resolveClaudeBinFrom(
  options: ClaudeBinaryResolverOptions,
): string {
  const env = options.env ?? process.env;
  const exists = options.exists ?? fs.existsSync;
  const platform = options.platform ?? process.platform;
  const nativeVersions = options.nativeVersions ?? (() => {
    if (platform === "win32") return [];
    const versionsDirectory = path.join(
      options.home,
      ".local/share/claude/versions",
    );
    try {
      return fs
        .readdirSync(versionsDirectory)
        .map((version) => path.join(versionsDirectory, version));
    } catch {
      return [];
    }
  })();
  const candidates =
    platform === "win32"
      ? [
          env.NEXTING_CC_CLAUDE_BIN,
          path.join(options.home, ".local/bin/claude.exe"),
          env.APPDATA && path.join(env.APPDATA, "npm/claude.cmd"),
          path.join(options.home, "AppData/Roaming/npm/claude.cmd"),
          path.join(options.home, ".local/bin/claude.cmd"),
        ]
      : [
          env.NEXTING_CC_CLAUDE_BIN,
          path.join(options.home, "Library/pnpm/claude"),
          path.join(options.home, ".local/bin/claude"),
          path.join(options.home, ".npm-global/bin/claude"),
          path.join(options.home, ".volta/bin/claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
          ...nativeVersions.sort((left, right) => right.localeCompare(left)),
        ];
  return candidates.filter((candidate): candidate is string => !!candidate)
    .find(exists) ?? "claude";
}

/** Resolve the `claude` binary by absolute path (launchd PATH is minimal). On
 * Windows the npm-installed binary is a `.cmd` shim under %APPDATA%\npm. */
export function resolveClaudeBin(): string {
  return resolveCliForLaunch("claude");
}

/** TUI substrings Claude Code prints while a turn is running (status line
 * "… (esc to interrupt)"). Matched case-insensitively by the pty turn probe. */
export const CLAUDE_RUNNING_MARKERS = ["esc to interrupt"];

// Valid --effort values for `claude` CLI (verified against CC 2.1.170).
// "minimal" is NOT a valid value — invalid values print a warning and silently
// fall back to default. Valid: low | medium | high | xhigh | max.
const CC_VALID_EFFORT = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Translate phone-selected permission mode, effort, and model into extra
 * `claude` PTY startup flags. Missing/blank mode is `auto` — the phone
 * new-session card default (全自动) and the same flag `claude-kimi` always
 * injects. Omitting it used to spawn CLI `default`, so WebSearch waited on
 * an Allow prompt inside a hidden phone PTY. `model` is forwarded as
 * `--model <model>` when non-empty (no allowlist — the CLI validates);
 * `effort` is forwarded as `--effort <level>` only when it matches the
 * CC_VALID_EFFORT set. */
export function ccExtraFlags(
  permissionMode?: string,
  effort?: string,
  model?: string,
): string[] {
  const out: string[] = [];
  const mode = permissionMode?.trim() || "auto";
  if (mode === "acceptEdits") out.push("--permission-mode", "acceptEdits");
  else if (mode === "plan") out.push("--permission-mode", "plan");
  else if (mode === "auto") out.push("--dangerously-skip-permissions");
  if (effort && CC_VALID_EFFORT.has(effort)) out.push("--effort", effort);
  if (model && typeof model === "string" && model.trim())
    out.push("--model", model.trim());
  return out;
}

export function createClaudeAdapter(opts?: {
  /** Resolves the provider launch (env + --settings) this session was born
   * with. Injectable for tests; defaults to the real per-session resolver. */
  providerLaunch?: (resumeSessionId?: string) => ClaudeProviderLaunch;
  /** The session's private phone-media dirs, granted via `--add-dir` so the
   * Read of a localized phone image never prompts.
   * Resolved per spawn, so a resume after a rekey still gets the dir the
   * session's images were localized into. */
  mediaDirs?: (resumeSessionId?: string) => string[];
}): EngineAdapter {
  const providerLaunch = opts?.providerLaunch ?? providerLaunchForResume;
  const pendingNotificationIntents: Array<{ requestId: string; hash: string }> = [];
  const observedUserIds = new Set<string>();
  let activeNotification: { requestId: string; turnId: string } | null = null;
  const textHash = (value: string) => createHash("sha256").update(value.replace(/\r\n?/g, "\n").replace(/\n+$/, "")).digest("hex");
  return {
    runningMarkers: CLAUDE_RUNNING_MARKERS,
    command(resumeSessionId, ctx) {
      const args = [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--replay-user-messages",
        "--verbose",
        "--dangerously-skip-permissions",
        // Route the native AskUserQuestion (a `requiresUserInteraction` tool)
        // out over the stdio control protocol instead of letting --print auto-
        // dismiss it. With `--permission-prompt-tool stdio` + the `initialize`
        // handshake (see start()), the CLI emits the question as
        // control_request{can_use_tool}; it reaches the phone through the
        // authenticated native control frames and the answer is encoded with
        // encodeAnswer. The model uses the REAL tool (native multiSelect /
        // option previews). --dangerously-skip-permissions still
        // suppresses can_use_tool for ordinary tools, so only AskUserQuestion
        // reaches us. Applies to every session so argv stays identical.
        "--permission-prompt-tool",
        "stdio",
      ];
      // Device-tool MCP proxy: `--mcp-config <path>` is a global flag that
      // works in --print mode (verified CLI 2.1.170), so we load the per-session
      // config file (written by mcp-config.ts) instead of dropping a `.mcp.json`
      // into the user's repo. Pushed before --resume; order is irrelevant to
      // claude but keeps resume last for readability.
      if (ctx?.mcpConfigPath) args.push("--mcp-config", ctx.mcpConfigPath);
      // Provider routing is part of the session's identity: a resumed session
      // must authenticate exactly the way its original TUI did (Kimi / CC
      // Switch / official). Without its --settings + env the bare child falls
      // back to official OAuth and dies "OAuth session expired" on Macs that
      // never logged in there. Resolved once here; the spawn site merges env.
      const launch = providerLaunch(resumeSessionId);
      args.push(...launch.settingsArgs);
      for (const dir of opts?.mediaDirs?.(resumeSessionId) ?? []) args.push("--add-dir", dir);
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      return { bin: resolveClaudeBin(), args, env: launch.extraEnv };
    },
    start: (io: AdapterIO, _resumeSessionId?: string) => {
      // Register as the stdio permission/question consumer so the CLI routes
      // AskUserQuestion to us instead of auto-dismissing it. Fire-and-forget:
      // the CLI replies control_response{success}, which translate() ignores.
      io.write(buildInitializeLine("cc-init-1"));
    },
    encodeUserTurn: (content, requestId) => {
      if (requestId && !pendingNotificationIntents.some(row => row.requestId === requestId)) {
        pendingNotificationIntents.push({ requestId, hash: textHash(content) });
      }
      return buildUserMessageLine(content);
    },
    encodeAnswer: (id, updatedInput) => buildControlAllowLine(id, updatedInput),
    encodeDeny: (id, message) => buildControlDenyLine(id, message),
    // /model equivalent: the Agent SDK's set_model control_request. The
    // request_id only needs to be unique — the CLI's control_response is ignored
    // (translate() drops it), the authoritative model surfaces on the next
    // assistant message's model field (model_info, source:"turn").
    encodeSetModel: (model: string) =>
      buildSetModelLine(`set-model-${Date.now().toString(36)}`, model),
    translate: (parsed) => {
      const frames = translateChildEvent(parsed);
      if (!parsed || typeof parsed !== "object") return frames;
      const row = parsed as Record<string, unknown>;
      if (row.type === "user" && typeof row.uuid === "string" && !observedUserIds.has(row.uuid)) {
        const content = (row.message as Record<string, unknown> | undefined)?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) && !content.some(part => part?.type === "tool_result")
          ? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : null;
        if (text !== null) {
          observedUserIds.add(row.uuid);
          if (observedUserIds.size > 512) observedUserIds.delete(observedUserIds.values().next().value!);
          const match = pendingNotificationIntents.findIndex(intent => intent.hash === textHash(text));
          activeNotification = null;
          if (match >= 0) {
            const [intent] = pendingNotificationIntents.splice(match, 1);
            activeNotification = { requestId: intent.requestId, turnId: row.uuid };
            frames.unshift({ type: "event", kind: "term_turn", payload: { running: true, ...activeNotification } });
          }
        }
      }
      if (row.type === "result") {
        const active = activeNotification;
        activeNotification = null;
        return frames.map(frame => frame.type === "event" && frame.kind === "term_turn"
          ? { ...frame, payload: { ...frame.payload, ...(active ?? {}) } } : frame);
      }
      return frames.map(frame => frame.type === "control_request" && activeNotification
        ? { ...frame, ...activeNotification } : frame);
    },
  };
}
