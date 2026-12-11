import type { SessionLifecycleEvent } from "../snapshot.js";
import type { LifecycleMapContext } from "./claude-code.js";

type Json = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const asObject = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);
const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function userMessageText(item: unknown): string | undefined {
  const body = asObject(item);
  if (body?.type !== "UserMessage" || !Array.isArray(body.content)) return undefined;
  const text = body.content.map(part => str(asObject(part)?.text) ?? "").filter(Boolean).join("\n");
  return text || undefined;
}

const APPROVAL_EVENTS = new Set(["exec_approval_request", "apply_patch_approval_request", "request_user_input"]);

export type CodexRolloutMapper = {
  /** Maps one rollout JSONL row (raw line or parsed object). Returns null when the row does not change the lifecycle. */
  map(row: unknown): SessionLifecycleEvent | null;
  /** The Codex process for this rollout exited (observed by the caller, not written to the rollout). */
  processExited(at?: number): SessionLifecycleEvent | null;
  readonly sessionId: string | undefined;
};

/**
 * Stateful mapper over one Codex rollout file: `session_meta` supplies the session id and cwd that later
 * `event_msg` rows (task_started, approval requests, task_complete, turn_aborted) do not repeat.
 */
export function createCodexRolloutMapper(ctx: LifecycleMapContext & { sessionId?: string; workspaceDir?: string }): CodexRolloutMapper {
  let sessionId = ctx.sessionId, workspaceDir = ctx.workspaceDir, turnId: string | undefined, contextTokens: number | undefined;
  const stampOf = (row: Json): { at?: number } => {
    const parsed = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
    return Number.isFinite(parsed) ? { at: parsed } : ctx.at !== undefined ? { at: ctx.at } : {};
  };
  return {
    get sessionId() { return sessionId; },
    map(input) {
      let row: Json | null;
      if (typeof input === "string") {
        try { row = asObject(JSON.parse(input)); } catch { return null; }
      } else row = asObject(input);
      if (!row) return null;
      const payload = asObject(row.payload);
      if (row.type === "session_meta" && payload) {
        sessionId = str(payload.id) ?? sessionId; workspaceDir = str(payload.cwd) ?? workspaceDir;
        return null;
      }
      if (row.type !== "event_msg" || !payload || !sessionId) return null;
      const at = stampOf(row), kind = str(payload.type), rowTurn = str(payload.turn_id);
      const turn = (id: string | undefined) => (id ? { turnId: id } : {});
      switch (kind) {
        case "task_started":
          turnId = rowTurn; contextTokens = undefined;
          return {
            type: "turn_started", sessionId, engine: "codex", computerId: ctx.computerId,
            ...(workspaceDir ? { workspaceDir } : {}), ...turn(turnId), ...at,
          };
        case "user_message":
        case "item_completed": {
          // The prompt row follows task_started; re-announcing the same turn only records the message.
          const message = kind === "user_message" ? str(payload.message) : userMessageText(payload.item);
          return turnId && message !== undefined && (rowTurn === undefined || rowTurn === turnId) ? {
            type: "turn_started", sessionId, engine: "codex", computerId: ctx.computerId,
            ...(workspaceDir ? { workspaceDir } : {}), turnId, humanMessage: message, ...at,
          } : null;
        }
        case "token_count": {
          const info = asObject(payload.info), last = asObject(info?.last_token_usage);
          contextTokens = nonNegInt(last?.input_tokens) ?? contextTokens;
          return null;
        }
        default:
          if (kind && APPROVAL_EVENTS.has(kind)) return { type: "waiting_user", sessionId, ...turn(rowTurn ?? turnId), ...at };
          if (kind === "task_complete" || kind === "turn_aborted") {
            const done = rowTurn ?? turnId;
            turnId = undefined;
            return { type: "turn_completed", sessionId, ...turn(done), ...(contextTokens !== undefined ? { contextTokens } : {}), ...at };
          }
          return null;
      }
    },
    processExited(at = ctx.at) {
      if (!sessionId) return null;
      turnId = undefined;
      return { type: "process_exited", sessionId, ...(at !== undefined ? { at } : {}) };
    },
  };
}

/** Convenience: map a whole rollout (lines in file order) and append the process exit when known. */
export function mapCodexRollout(
  lines: Iterable<unknown>, ctx: LifecycleMapContext & { sessionId?: string; workspaceDir?: string; exitedAt?: number },
): SessionLifecycleEvent[] {
  const mapper = createCodexRolloutMapper(ctx), out: SessionLifecycleEvent[] = [];
  for (const line of lines) {
    if (typeof line === "string" && !line.trim()) continue;
    const event = mapper.map(line);
    if (event) out.push(event);
  }
  if (ctx.exitedAt !== undefined) {
    const exit = mapper.processExited(ctx.exitedAt);
    if (exit) out.push(exit);
  }
  return out;
}
