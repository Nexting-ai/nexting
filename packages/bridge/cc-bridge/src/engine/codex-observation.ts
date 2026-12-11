import { codexConversationTurns, codexWindowTurns } from "./codex-conversation-turns.js";
import type { TranslatedFrame } from "../stream-translate.js";
import type { RolloutTurn } from "./codex-rollout-turn.js";
import { codexWorkDisplay, type CodexWorkDisplay } from "./codex-work-display.js";

export type CodexObservation = {
  observationState: "observing" | "reconnecting" | "unavailable";
  generationId: string;
  connectionEpoch: number;
  ownerId?: string;
  activeTurnId?: string;
  turnId?: string;
  status:
    "running" | "completed" | "interrupted" | "failed" | "idle" | "unknown";
  activeFlags?: string[];
  turnStartedAt?: string;
  workDisplay?: CodexWorkDisplay;
};
export type CodexSubagentActivity = {
  id: string;
  kind: "started" | "interacted" | "completed" | "interrupted";
  parentThreadId: string;
  parentTurnId: string;
  agentThreadId: string;
  agentPath?: string;
  itemIndex?: number;
  afterMessageId?: string;
  beforeMessageId?: string;
};
export function observationProjection(
  state: Record<string, unknown> | null,
  identity: Pick<
    CodexObservation,
    "generationId" | "connectionEpoch" | "ownerId"
  >,
  sourceLocale?: string,
): CodexObservation {
  const base = {
    generationId: identity.generationId,
    connectionEpoch: identity.connectionEpoch,
    ...(typeof identity.ownerId === "string" ? { ownerId: identity.ownerId } : {}),
  };
  if (!state)
    return { ...base, observationState: "reconnecting", status: "unknown" };
  const turns = codexConversationTurns(state);
  const turn = turns.at(-1);
  const runtime = state.threadRuntimeStatus;
  const runtimeRecord =
    runtime && typeof runtime === "object"
      ? (runtime as Record<string, unknown>)
      : {};
  const turnId =
    typeof turn?.turnId === "string"
      ? turn.turnId
      : typeof turn?.id === "string"
        ? turn.id
        : undefined;
  const raw = turn?.status;
  const runtimeActive = runtimeRecord.type === "active" || runtime === "active";
  const identifiedRunning = raw === "inProgress" || raw === "in_progress";
  const transitioning = runtimeActive && !identifiedRunning;
  const status: CodexObservation["status"] = transitioning
    ? "running"
    : raw === "interrupted" || raw === "cancelled"
      ? "interrupted"
      : raw === "completed"
        ? turn?.error ? "failed" : "completed"
        : raw === "failed"
          ? "failed"
          : raw === "inProgress" ||
              raw === "in_progress" ||
              runtimeRecord.type === "active" ||
              runtime === "active"
            ? "running"
            : turns.length === 0
              ? "idle"
              : "unknown";
  const started = turn?.turnStartedAtMs;
  const activeFlags = Array.isArray(runtimeRecord.activeFlags)
    ? runtimeRecord.activeFlags.filter((v): v is string => typeof v === "string") : [];
  return {
    ...base,
    observationState: "observing",
    status,
    workDisplay: codexWorkDisplay(turn?.items, status === "running" && !transitioning, activeFlags, sourceLocale),
    ...(turnId && !transitioning
      ? { turnId, ...(identifiedRunning ? { activeTurnId: turnId } : {}) }
      : {}),
    ...(!transitioning &&
    typeof started === "number" &&
    Number.isFinite(started) &&
    Math.abs(started) < 8.64e15
      ? { turnStartedAt: new Date(started).toISOString() }
      : {}),
    ...(Array.isArray(runtimeRecord.activeFlags) ? { activeFlags } : {}),
  };
}
/** Desktop's live stream is unavailable, but the rollout written by the
 * running app-server proves the turn boundary. Never claims an interruptible
 * active turn (no `activeTurnId`): the phone shows work without a stop target. */
export function rolloutObservation(
  identity: Pick<CodexObservation, "generationId" | "connectionEpoch">,
  turn: RolloutTurn,
): CodexObservation {
  return {
    ...identity,
    observationState: "observing",
    status: turn.status,
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
    ...(turn.status === "running" && turn.startedAt ? { turnStartedAt: turn.startedAt } : {}),
  };
}
export function subagentActivities(
  state: Record<string, unknown> | null,
  parentThreadId: string,
  maxItems = Infinity,
): CodexSubagentActivity[] {
  const out: CodexSubagentActivity[] = [];
  for (const {turn, startIndex} of codexWindowTurns(state, maxItems)) {
    const parentTurnId =
      typeof turn.turnId === "string"
        ? turn.turnId
        : typeof turn.id === "string"
          ? turn.id
          : undefined;
    if (!parentTurnId) continue;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const nextMessages: (string | undefined)[] = [];
    let nextMessage: string | undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      nextMessages[i] = nextMessage;
      const item = items[i];
      if (item?.type === "agentMessage" && typeof item.id === "string")
        nextMessage = item.id;
    }
    let afterMessageId: string | undefined;
    for (const [itemIndex, item] of items.entries()) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      if (a.type === "agentMessage" && typeof a.id === "string")
        afterMessageId = a.id;
      if (itemIndex < startIndex || a.type !== "subAgentActivity") continue;
      if (
        typeof a.id !== "string" ||
        typeof a.agentThreadId !== "string" ||
        !["started", "interacted", "completed", "interrupted"].includes(
          String(a.kind),
        )
      )
        continue;
      out.push({
        id: a.id,
        kind: a.kind as CodexSubagentActivity["kind"],
        parentThreadId,
        parentTurnId,
        agentThreadId: a.agentThreadId,
        itemIndex,
        ...(afterMessageId ? { afterMessageId } : {}),
        ...(nextMessages[itemIndex] ? { beforeMessageId: nextMessages[itemIndex] } : {}),
        ...(typeof a.agentPath === "string" ? { agentPath: a.agentPath } : {}),
      });
    }
  }
  return out;
}
export function observationFrames(
  state: Record<string, unknown> | null,
  sessionId: string,
  identity: Pick<
    CodexObservation,
    "generationId" | "connectionEpoch" | "ownerId"
  >,
  sourceLocale?: string,
  maxItems = Infinity,
): TranslatedFrame[] {
  return [
    {
      type: "event",
      kind: "codex_observation",
      payload: observationProjection(state, identity, sourceLocale),
    },
    ...subagentActivities(state, sessionId, maxItems).map((payload) => ({
      type: "event" as const,
      kind: "codex_subagent_activity",
      payload,
    })),
  ];
}
