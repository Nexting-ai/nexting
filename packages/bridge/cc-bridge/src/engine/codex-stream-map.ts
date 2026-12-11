import { codexAssistantText, codexUserMessageText } from "../codex-user-message.js";
import { projectedItemFrames } from "./codex-item-projection.js";
// Pure translation of the desktop Codex `thread-stream-state-changed` broadcast
// (snapshot + Immer-style JSON patches) into the bridge's existing Codex stream
// frames that iOS already renders (see codex-adapter.ts for the frame shapes we
// reuse verbatim). This is the ONLY file that touches the drift-prone broadcast
// schema; it is heavily unit-tested against a captured fixture. No I/O.
//
// Verified against codex-cli 0.142.5 and 0.149.0-alpha.4.1 stream captures.

import { asyncQuestionFrame, panelAsyncQuestions, resolvedAsyncQuestionControlIds } from "./codex-async-questions.js";
import type { TranslatedFrame } from "../stream-translate.js";
import {
  codexDesktopControlRequestId,
  normalizeCodexControlRequest,
  type CodexControlMethod,
  type CodexServerRequest,
} from "./codex-control.js";
import {
  currentConfirming,
  officialReasoningSummaries,
  reasoningSummaryFrame,
  reasoningSummaryKey,
  type OfficialReasoningSummary,
} from "./codex-reasoning-summary.js";
import {
  deriveDesktopActivity,
  nextActivityFrame,
} from "./codex-activity.js";
import { codexConversationTurns } from "./codex-conversation-turns.js";

// Observed desktop broadcast schema version — 8, verified live in the captured
// fixture (codex-cli 0.142.5 / Codex.app 26.623; ref repos saw 5 and 6 on older
// builds). Kept in ONE place; a mismatch warns once and we best-effort parse
// anyway — the submit path is the stable version:1 core, this broadcast shape is
// the churny part.
export const CODEX_STREAM_VERSION = 8;

let versionWarned = false;
/** Test hook: reset the once-only version-drift warning. */
export function resetStreamVersionWarning(): void {
  versionWarned = false;
}

// ---------------------------------------------------------------------------
// State reconstruction (snapshot replace + JSON patch apply)
// ---------------------------------------------------------------------------

/** A conversationState is drift-prone and only partially typed here; we validate
 * only the fields we actually read. */
export type ConversationState = Record<string, any>;

export type StreamChange =
  | { type: "snapshot"; revision: number; conversationState: ConversationState }
  | {
      type: "patches";
      baseRevision: number;
      revision: number;
      patches: JsonPatchOp[];
    };

export type JsonPatchOp = {
  op: "add" | "replace" | "remove";
  path: Array<string | number>;
  value?: unknown;
};

export type ReconstructState = {
  conversationState: ConversationState | null;
  revision: number;
};

export type ApplyChangeResult = ReconstructState & {
  /** True when a patch could not be applied against the current revision (gap or
   * no base snapshot yet) — the caller must await a fresh snapshot. */
  needsResync: boolean;
};

function isNumericIndex(seg: string | number): boolean {
  if (typeof seg === "number") return Number.isInteger(seg);
  return /^\d+$/.test(seg);
}

/** Apply a single RFC6902-style op to `doc` (mutating). Tolerant: an op against
 * a missing container is skipped rather than thrown. */
function applyOp(doc: ConversationState, op: JsonPatchOp): void {
  const path = op.path;
  if (path.length === 0) return;
  let parent: any = doc;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i];
    if (parent == null || typeof parent !== "object") return;
    const key = Array.isArray(parent) ? Number(seg) : seg;
    const child = parent[key];
    if (child == null || typeof child !== "object") return;
    // Copy only this patch's path, sharing untouched history. This also keeps
    // subsequent edits from mutating a value supplied by an earlier patch.
    const copy = Array.isArray(child) ? child.slice() : { ...child };
    parent[key] = copy;
    parent = copy;
  }
  if (parent == null || typeof parent !== "object") return;
  const last = path[path.length - 1];

  if (Array.isArray(parent)) {
    const idx = last === "-" ? parent.length : Number(last);
    switch (op.op) {
      case "add":
        parent.splice(idx, 0, op.value);
        return;
      case "replace":
        parent[idx] = op.value;
        return;
      case "remove":
        parent.splice(idx, 1);
        return;
    }
    return;
  }

  switch (op.op) {
    case "add":
    case "replace":
      parent[last as string] = op.value;
      return;
    case "remove":
      delete parent[last as string];
      return;
  }
}

/** Reconstruct the next conversationState from a change. A snapshot replaces the
 * whole state; patches are applied only when their `baseRevision` matches the
 * current revision (else `needsResync`). Pure — never mutates the input state. */
export function applyChange(
  prev: ReconstructState,
  change: StreamChange,
): ApplyChangeResult {
  if (change.type === "snapshot") {
    return {
      conversationState: change.conversationState,
      revision: change.revision,
      needsResync: false,
    };
  }
  // patches
  if (prev.conversationState == null || prev.revision !== change.baseRevision) {
    // Gap: we have no base, or the base we hold is not the one these patches
    // were computed against. Signal resync; keep prior state untouched.
    return {
      conversationState: prev.conversationState,
      revision: prev.revision,
      needsResync: true,
    };
  }
  const next = { ...prev.conversationState };
  for (const op of change.patches) applyOp(next, op);
  return {
    conversationState: next,
    revision: change.revision,
    needsResync: false,
  };
}

// ---------------------------------------------------------------------------
// Assistant text extraction
// ---------------------------------------------------------------------------

/** Concatenate every `agentMessage.text` item in a turn (default: the latest).
 * Returns "" when the state/turn/items are absent. */
export function extractAssistantText(
  state: ConversationState | null,
  turnIndex?: number,
): string {
  const turns = codexConversationTurns(state);
  if (turns.length === 0) return "";
  const idx = turnIndex ?? turns.length - 1;
  const turn = turns[idx];
  if (!turn || !Array.isArray(turn.items)) return "";
  let out = "";
  for (const item of turn.items) {
    if (item && item.type === "agentMessage" && typeof item.text === "string") {
      out += item.text;
    }
  }
  return out;
}

/** Latest-turn messages are full upserts: identity, ordering and rewrites survive
 * reconnect. A legacy schema without identities keeps its original delta path. */
function identifiedDesktopMessages(state: ConversationState | null) {
  const turn = codexConversationTurns(state).at(-1);
  const turnId = turn?.turnId ?? turn?.id;
  if (typeof turnId !== "string" || !Array.isArray(turn?.items)) return undefined;
  const items = turn.items;
  const messages = items.filter(item => item?.type === "agentMessage");
  if (!messages.length || messages.some(item => typeof item.id !== "string")) return undefined;
  return { turn, turnId, items };
}

export function desktopMessageUpserts(state: ConversationState | null, maxItems = Infinity): TranslatedFrame[] {
  const identified = identifiedDesktopMessages(state);
  if (!identified) return [];
  const { turn, turnId, items } = identified;
  // Desktop marks only the last work item in an active turn as streaming.
  // Agent messages have no item status; a later command/reasoning item ends
  // the previous text cursor even while the overall turn continues.
  const workItems = items.map((item, index) => ({ item, index })).filter(({ item }) =>
    item && !["userMessage", "hookPrompt", "steeringUserMessage", "steered"].includes(item.type),
  );
  const activeItemIndex = turn.status === "inProgress" ? workItems.at(-1)?.index : undefined;
  return items.flatMap((item, index) => {
    if (index < items.length - maxItems || item?.type !== "agentMessage" || typeof item.id !== "string" || typeof item.text !== "string") return [];
    const streaming = index === activeItemIndex;
    const text = codexAssistantText(item.text, streaming);
    // An envelope reduced to nothing is not a bubble; raw empty items keep their slot.
    return text || !item.text ? [{ type: "event" as const, kind: "stream_text_delta", payload: {
      index, itemId: item.id, turnId, replace: true, text, streaming,
    } }] : [];
  });
}

function runtimeActivity(
  state: ConversationState | null,
): "running" | "idle" | undefined {
  const type = state?.threadRuntimeStatus?.type;
  if (type === "active") return "running";
  if (type === "idle") return "idle";
  return undefined;
}

export type DesktopSidebarState = {
  status: "running" | "idle";
  activeFlags: string[];
  hasUnreadTurn: boolean;
};

/** Native Codex sidebar status fields from the reconstructed Desktop state.
 * Keep this next to the rest of the drift-prone schema projection so the
 * bridge never invents approval/input state from UI heuristics. */
export function desktopSidebarState(
  state: ConversationState | null,
): DesktopSidebarState | undefined {
  const type = state?.threadRuntimeStatus?.type;
  if (type !== "active" && type !== "idle") return undefined;
  const rawFlags = state?.threadRuntimeStatus?.activeFlags;
  const activeFlags = Array.isArray(rawFlags)
    ? rawFlags.filter((value): value is string => typeof value === "string")
    : [];
  return {
    status: type === "active" ? "running" : "idle",
    activeFlags,
    hasUnreadTurn: state?.hasUnreadTurn === true,
  };
}

// ---------------------------------------------------------------------------
// Broadcast → bridge frames
// ---------------------------------------------------------------------------

export type StreamMapState = {
  conversationState: ConversationState | null;
  revision: number;
  /** Assistant text already emitted for `emittedTurnIndex`. */
  emittedText: string;
  emittedTurnIndex: number;
  /** Last activity phase we emitted (official command/file phase or idle). */
  activityPhase: string | null;
  /** Dedupes activity_status so file A → file B still ships. */
  activityKey: string | null;
  /** Coarse Desktop runtime used for status/term_turn, not the working-row copy. */
  activityRuntime: "running" | "idle" | null;
  /** Deterministic IDs for the server requests present in the prior snapshot. */
  openControlRequestIds: string[];
  /** Official reasoning.summary text already emitted for the latest turn. */
  emittedSummaries: Record<string, string>;
  /** Current Confirming sentence (one live row, replaced in place). */
  emittedConfirmingKey: string | null;
  emittedConfirmingText: string;
  emittedConfirmingStreaming: boolean | null;
  /** Last Desktop-typed user message emitted for the latest turn. */
  emittedUserId: string | null;
  emittedUserText: string;
};

export function initialStreamMapState(): StreamMapState {
  return {
    conversationState: null,
    revision: -1,
    emittedText: "",
    emittedTurnIndex: -1,
    activityPhase: null,
    activityKey: null,
    activityRuntime: null,
    openControlRequestIds: [],
    emittedSummaries: {},
    emittedConfirmingKey: null,
    emittedConfirmingText: "",
    emittedConfirmingStreaming: null,
    emittedUserId: null,
    emittedUserText: "",
  };
}

function latestTurnUserMessage(
  conversationState: ConversationState | null,
): { id: string; text: string } | undefined {
  const turns = codexConversationTurns(conversationState);
  if (turns.length === 0) return undefined;
  const turn = turns[turns.length - 1];
  if (!turn || !Array.isArray(turn.items)) return undefined;
  for (let i = turn.items.length - 1; i >= 0; i -= 1) {
    const item = turn.items[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "userMessage") continue;
    const text = codexUserMessageText(
      typeof rec.text === "string" && rec.text.trim() ? rec.text : rec.content,
    ).trim();
    if (!text) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id : "user";
    return { id, text };
  }
  return undefined;
}

export function latestTurnReasoningSummaries(
  conversationState: ConversationState | null,
): OfficialReasoningSummary[] {
  const turns = codexConversationTurns(conversationState);
  if (turns.length === 0) return [];
  const turn = turns[turns.length - 1];
  if (!turn || !Array.isArray(turn.items)) return [];
  const out: OfficialReasoningSummary[] = [];
  for (const item of turn.items) {
    if (!item || typeof item !== "object") continue;
    out.push(...officialReasoningSummaries(item as Record<string, unknown>));
  }
  return out;
}

export type StreamMapResult = {
  next: StreamMapState;
  frames: TranslatedFrame[];
  activity: "running" | "idle" | undefined;
  /** Surfaced so the driver can trigger a resync/reopen if a patch gap occurred. */
  needsResync: boolean;
};

function maybeWarnVersion(version: unknown): void {
  if (version === undefined || version === CODEX_STREAM_VERSION) return;
  if (versionWarned) return;
  versionWarned = true;
  console.warn(
    `[codex-desktop] stream version drift: got ${String(version)} expected ${CODEX_STREAM_VERSION}`,
  );
}

/** Map one `thread-stream-state-changed` broadcast's params to the next map
 * state + the bridge frames to emit. Emits only the NEW assistant-text suffix as
 * `stream_text_delta` and an `activity_status`/`status` pair on a running↔idle
 * transition — the exact shapes codex-adapter.ts already produces. */
export function mapStreamState(
  prev: StreamMapState | null,
  broadcastParams: {
    change: StreamChange;
    version?: unknown;
    [k: string]: unknown;
  },
  sourceLocale?: string,
  isAsyncQuestionClosed: (id: string) => boolean = () => false,
  wasAsyncQuestionOpen: (id: string) => boolean = () => false,
  maxObserverItems = Infinity,
): StreamMapResult {
  const state = prev ?? initialStreamMapState();
  maybeWarnVersion(broadcastParams.version);

  const applied = applyChange(
    { conversationState: state.conversationState, revision: state.revision },
    broadcastParams.change,
  );
  if (applied.needsResync) {
    // Hold prior state; the driver awaits a fresh snapshot.
    return {
      next: state,
      frames: [],
      activity: undefined,
      needsResync: true,
    };
  }

  const conversationState = applied.conversationState;
  const turnIndex = codexConversationTurns(conversationState).length - 1;
  const assistantText = extractAssistantText(conversationState, undefined);
  const terminalTurn = codexConversationTurns(conversationState).at(-1);
  const turnIdentity = terminalTurn?.turnId ?? terminalTurn?.id;
  const nativeTurnId = typeof turnIdentity === "string" ? turnIdentity : undefined;
  const nativeOutcome = terminalTurn?.status === "completed" ? "completed" : terminalTurn?.status === "failed" ? "failed" : terminalTurn?.status === "interrupted" ? "cancelled" : undefined;

  const frames: TranslatedFrame[] = [];

  // ---- official Desktop server requests ----
  // Desktop exposes app-server requests inside conversationState.requests
  // rather than on our stdio stream. Diff the reconstructed snapshots so an
  // unchanged request is never replayed, and disappearance clears the phone UI.
  const priorControlIds = new Set(state.openControlRequestIds);
  const openControlRequestIds: string[] = [];
  const requests = Array.isArray(conversationState?.requests)
    ? conversationState!.requests
    : [];
  for (const value of requests) {
    if (!value || typeof value !== "object") continue;
    const request = value as CodexServerRequest;
    if (
      typeof request.method !== "string" ||
      (typeof request.id !== "string" && typeof request.id !== "number")
    ) {
      continue;
    }
    let controlRequestId: string;
    try {
      controlRequestId = codexDesktopControlRequestId(
        request.method as CodexControlMethod,
        request.id,
      );
      const frame = normalizeCodexControlRequest(request, controlRequestId);
      openControlRequestIds.push(controlRequestId);
      if (!priorControlIds.has(controlRequestId)) frames.push(frame);
    } catch {
      // Unsupported Desktop request methods stay local to the official client;
      // never expose a phone prompt we cannot answer.
    }
  }
  const threadId = typeof broadcastParams.conversationId === "string"
    ? broadcastParams.conversationId
    : typeof conversationState?.id === "string" ? conversationState.id : "";
  if (threadId) for (const control of panelAsyncQuestions(conversationState, threadId, id => priorControlIds.has(id) || wasAsyncQuestionOpen(id))) {
    if (isAsyncQuestionClosed(control.controlRequestId)) {
      // Reconcile a lost terminal frame after a process restart. The local
      // journal is authoritative only for accepted answers/local dismissals.
      if (broadcastParams.change.type === "snapshot") frames.push({ type: "control_cancel", controlRequestId: control.controlRequestId });
      continue;
    }
    openControlRequestIds.push(control.controlRequestId);
    if (!priorControlIds.has(control.controlRequestId)) frames.push(asyncQuestionFrame(control));
  }
  // Reconcile missed closes even when a fresh follower has no prior open IDs.
  if (threadId && broadcastParams.change.type === "snapshot") {
    for (const id of resolvedAsyncQuestionControlIds(conversationState, threadId)) priorControlIds.add(id);
  }
  const currentControlIds = new Set(openControlRequestIds);
  for (const controlRequestId of priorControlIds) {
    if (!currentControlIds.has(controlRequestId)) {
      frames.push({ type: "control_cancel", controlRequestId });
    }
  }

  // ---- activity / status transition ----
  const activity = runtimeActivity(conversationState);
  const running = activity === "running";
  const derived = deriveDesktopActivity(conversationState);
  let activityPhase = state.activityPhase;
  let activityKey = state.activityKey;
  let activityRuntime = state.activityRuntime;
  if (derived) {
    const next = nextActivityFrame(
      activityKey,
      derived,
      undefined,
      sourceLocale,
    );
    activityKey = next.key;
    activityPhase = derived.phase;
    frames.push(...next.frames);
  }
  if (activity !== undefined && activity !== state.activityRuntime) {
    const wasWorking = state.activityRuntime === "running";
    activityRuntime = activity;
    frames.push({
      type: "event",
      kind: "status",
      payload: { state: running ? "running" : "idle" },
    });
    // Push-driving frames (mirrors codex-adapter's term_turn on turn
    // started/completed). Desktop-IPC-followed turns never pass through
    // codex-adapter, so without these a desktop-App-driven Codex reply produced
    // ZERO APNs pushes: the cloud codex-push coalescer opens on term_turn(true),
    // flushes on term_turn(false), and reads the preview body from a
    // transcript_append{assistant_text}. iOS ignores that transcript_append
    // (its handler requires a startIndex); the phone renders from the deltas.
    if (running) {
      frames.push({
        type: "event",
        kind: "term_turn",
        payload: { running: true, ...(nativeTurnId ? { turnId: nativeTurnId } : {}) },
      });
    } else if (wasWorking) {
      // Only a REAL working→idle transition (a turn we actually observed
      // finishing) fires the push — never the initial follow snapshot of an
      // already-idle session, which would push a stale reply.
      const pushText = codexAssistantText(assistantText);
      if (pushText) {
        frames.push({
          type: "event",
          kind: "transcript_append",
          payload: {
            entries: [{ kind: "assistant_text", text: pushText }],
          },
        });
      }
      frames.push({
        type: "event",
        kind: "term_turn",
        payload: { running: false, ...(nativeTurnId ? { turnId: nativeTurnId } : {}), ...(nativeOutcome ? { outcome: nativeOutcome } : {}) },
      });
    }
  }

  // Preserve Desktop item boundaries. Compare full identities/positions so an
  // unchanged replay is silent and a rewrite replaces exactly one message.
  const messageFrames = desktopMessageUpserts(conversationState, maxObserverItems);
  if (messageFrames.length) {
    const previous = new Set(desktopMessageUpserts(state.conversationState, maxObserverItems).map(frame => JSON.stringify(frame)));
    frames.push(...messageFrames.filter(frame => !previous.has(JSON.stringify(frame))));
  } else if (!identifiedDesktopMessages(conversationState)) {
    // Older snapshots have no source IDs. Retain their append-only protocol.
    const baseEmitted = turnIndex === state.emittedTurnIndex ? state.emittedText : "";
    const suffix = assistantText === baseEmitted ? "" : assistantText.startsWith(baseEmitted)
      ? assistantText.slice(baseEmitted.length) : assistantText;
    if (suffix) frames.push({ type: "event", kind: "stream_text_delta", payload: { index: 0, text: suffix, ...(nativeTurnId ? { turnId: nativeTurnId } : {}) } });
  }

  // Official gray-box: one live Confirming sentence that replaces in place.
  // First idle snapshot seeds without emitting so history stays on jsonl.
  const isFirst = state.conversationState == null;
  const sameTurn = turnIndex === state.emittedTurnIndex;
  const currentSummaries = latestTurnReasoningSummaries(conversationState);
  const confirming = currentConfirming(currentSummaries);
  let emittedConfirmingKey = sameTurn ? state.emittedConfirmingKey : null;
  let emittedConfirmingText = sameTurn ? state.emittedConfirmingText : "";
  let emittedConfirmingStreaming = sameTurn
    ? state.emittedConfirmingStreaming
    : null;
  if (confirming && !(isFirst && !running)) {
    const key = reasoningSummaryKey(confirming.itemId, confirming.summaryIndex);
    if (
      key !== emittedConfirmingKey ||
      confirming.text !== emittedConfirmingText ||
      running !== emittedConfirmingStreaming
    ) {
      frames.push(reasoningSummaryFrame(confirming, running));
    }
    emittedConfirmingKey = key;
    emittedConfirmingText = confirming.text;
    emittedConfirmingStreaming = running;
  } else if (!confirming) {
    emittedConfirmingKey = null;
    emittedConfirmingText = "";
    emittedConfirmingStreaming = null;
  }

  // Desktop-typed user turns. Idle attach leaves history to jsonl.
  const user = latestTurnUserMessage(conversationState);
  let emittedUserId = sameTurn ? state.emittedUserId : null;
  let emittedUserText = sameTurn ? state.emittedUserText : "";
  if (user && !(isFirst && !running)) {
    if (user.id !== emittedUserId || user.text !== emittedUserText) {
      frames.push({
        type: "event",
        kind: "user",
        payload: { uuid: user.id, text: user.text },
      });
    }
    emittedUserId = user.id;
    emittedUserText = user.text;
  }

  // Project every public non-message item, including unknown future variants.
  // Compare current snapshots instead of append-only IDs: a completion updates
  // the same tool and delivers its result; replaying the same snapshot is inert.
  const itemFrames = (value: ConversationState | null): TranslatedFrame[] => {
    const turns = codexConversationTurns(value);
    const turn = turns[turns.length - 1];
    if (!turn || !Array.isArray(turn.items)) return [];
    const items = turn.items as Record<string, unknown>[];
    const beforeIds: (string | undefined)[] = [];
    const messageId = (item: Record<string, unknown> | undefined) =>
      (item?.type === "agentMessage" || item?.type === "userMessage") && typeof item.id === "string" ? item.id : undefined;
    let beforeId: string | undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      beforeIds[i] = beforeId;
      beforeId = messageId(items[i]) ?? beforeId;
    }
    let afterId: string | undefined;
    return items.flatMap((item, itemIndex) => {
      if (!item || typeof item !== "object") return [];
      if (itemIndex < items.length - maxObserverItems) {
        afterId = messageId(item) ?? afterId;
        return [];
      }
      const result = projectedItemFrames(item, { turnId: String(turn.id ?? turn.turnId ?? ""), itemIndex,
        ...(beforeIds[itemIndex] ? { beforeMessageId: beforeIds[itemIndex] } : {}),
        ...(afterId ? { afterMessageId: afterId } : {}) });
      afterId = messageId(item) ?? afterId;
      return result;
    });
  };
  const previousItems = new Set(itemFrames(state.conversationState).map(frame => JSON.stringify(frame)));
  frames.push(...itemFrames(conversationState).filter(frame => !previousItems.has(JSON.stringify(frame))));

  const next: StreamMapState = {
    conversationState,
    revision: applied.revision,
    emittedText: assistantText,
    emittedTurnIndex: turnIndex,
    activityPhase,
    activityKey,
    activityRuntime,
    openControlRequestIds,
    emittedSummaries: state.emittedSummaries,
    emittedConfirmingKey,
    emittedConfirmingText,
    emittedConfirmingStreaming,
    emittedUserId,
    emittedUserText,
  };
  return { next, frames, activity, needsResync: false };
}
