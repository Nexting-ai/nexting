import type { SessionLifecycleEvent } from "../snapshot.js";

export type LifecycleMapContext = {
  computerId: string;
  /** Receipt time in epoch ms; hook payloads carry no timestamp of their own. */
  at?: number;
};

type Json = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const asObject = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);

/** Notification types and messages that mean the turn is blocked on a human decision. */
const APPROVAL_NOTIFICATION_TYPES = new Set(["permission_prompt", "elicitation_dialog"]);
const APPROVAL_MESSAGE_RE = /\b(?:permission|approv\w*)\b/i;

/**
 * Maps one Claude Code hook payload (the JSON a hook command receives on stdin) to a lifecycle event.
 * Returns null for hooks that do not change the lifecycle (tool hooks, idle reminders, session start).
 */
export function mapClaudeCodeHookPayload(payload: unknown, ctx: LifecycleMapContext): SessionLifecycleEvent | null {
  const body = asObject(payload);
  const sessionId = str(body?.session_id);
  const hook = str(body?.hook_event_name);
  if (!body || !sessionId || !hook) return null;
  const at = ctx.at !== undefined ? { at: ctx.at } : {};
  // prompt_id identifies the turn on UserPromptSubmit, PermissionRequest and Stop, which keeps stale hooks from rewinding a newer turn.
  const promptId = str(body.prompt_id), turn = promptId ? { turnId: promptId } : {};
  switch (hook) {
    case "UserPromptSubmit": {
      const cwd = str(body.cwd);
      return {
        type: "turn_started", sessionId, engine: "cc", computerId: ctx.computerId,
        ...(cwd ? { workspaceDir: cwd } : {}), ...turn, humanMessage: str(body.prompt) ?? null, ...at,
      };
    }
    case "PermissionRequest":
      return { type: "waiting_user", sessionId, ...turn, ...at };
    case "Notification": {
      const kind = str(body.notification_type);
      const approval = kind ? APPROVAL_NOTIFICATION_TYPES.has(kind) : APPROVAL_MESSAGE_RE.test(str(body.message) ?? "");
      return approval ? { type: "waiting_user", sessionId, ...turn, ...at } : null;
    }
    case "Stop":
    case "StopFailure":
      return { type: "turn_completed", sessionId, ...turn, ...at };
    case "SessionEnd":
      return { type: "process_exited", sessionId, ...at };
    default:
      return null;
  }
}
