import fs from "node:fs";
import { grokToolTextUpdate, mergeGrokToolText } from "./tool-text.js";
import {
  grokAcpIsSessionUpdate,
  grokAcpProjectUpdate,
} from "./acp-update.js";
import { GB_EVENT, type GbEvent } from "./protocol.js";
import { grokTuiStatusLine } from "./event-phase.js";
import { grokEditTextFromUpdate } from "./edit-diff.js";
import type { GrokWorkPhase } from "./occupancy.js";
import {
  extractGrokUpdatesTurns,
  grokRecordId,
  grokUnreadableTurn,
  type GrokHistoryTurn,
  type GrokHistoryTurnKind,
} from "./history-record.js";
import {
  grokFollowResumeContext,
  readGrokByteRange,
  type GrokHistoryFailure,
  type GrokSourceDescriptor,
} from "./history.js";

const PHASE_TO_WORK: Record<string, GrokWorkPhase> = {
  waiting_for_model: "responding",
  streaming_reasoning: "thinking",
  streaming_text: "responding",
  tool_execution: "working",
  permission_prompt: "working",
};

export type GrokDiskFollowState = {
  remainder: string;
  lastPhase: string;
  nativeTurnId?: string;
  epoch?: string;
  remainderOffset?: number;
  openTurn?: GrokHistoryTurn;
  lastKind?: GrokHistoryTurnKind | null;
  toolTurns?: Map<string, GrokHistoryTurn>;
  partialTools?: Set<string>;
};

export type GrokWatchCursor = {
  epoch: string;
  revision: number;
  path: string;
};

/** Official ledger is updates.jsonl. ACP load must not stop the tail. */
export function grokFollowsUpdatesJsonl(_loadedSession: boolean): boolean {
  return true;
}

const DISK_TRANSCRIPT_KINDS = new Set([
  "user",
  "thought",
  "text",
  "tool_call",
  "tool_call_update",
  "plan",
  "error",
]);

/** ACP session/update for these kinds is the same ledger; disk follow emits them. */
export function grokAcpTranscriptKindFollowedOnDisk(kind: string): boolean {
  return DISK_TRANSCRIPT_KINDS.has(kind);
}

export function freshGrokDiskFollowState(): GrokDiskFollowState {
  return { remainder: "", lastPhase: "" };
}

function asRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseGrokUpdateLine(
  raw: string,
  fallbackSessionId = "",
  tools?: Map<string, GrokHistoryTurn>,
  recordId?: string,
  partialTools?: Set<string>,
): GbEvent | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const method = String(rec.method ?? "");
  if (!grokAcpIsSessionUpdate(method)) {
    return null;
  }
  const params = (rec.params ?? {}) as Record<string, unknown>;
  const update = (params.update ?? params) as Record<string, unknown>;
  const projected = grokAcpProjectUpdate(update);
  if (projected.kind === "unknown") return null;
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
  const isTool = projected.kind === "tool_call" || projected.kind === "tool_call_update";
  const previous = toolCallId ? tools?.get(toolCallId) : undefined;
  const toolText = isTool ? grokToolTextUpdate(update) : {};
  if (projected.kind === "tool_call" && toolCallId) partialTools?.delete(toolCallId);
  const partial = isTool && toolCallId && partialTools?.has(toolCallId);
  const toolTextMode = toolText.formatted || (toolText.header && toolText.body) ? "full"
    : toolText.header ? "header" : toolText.body ? "body" : "none";
  const text = isTool
    ? mergeGrokToolText(partial ? "" : previous?.text ?? "", toolText)
    : (grokEditTextFromUpdate(update) ?? projected.text);
  if (isTool && toolCallId && tools) {
    tools.set(toolCallId, { ...previous, id: previous?.id ?? recordId, kind: "tool_call", text });
  }
  const id = previous?.id ?? recordId;
  const title = typeof update.title === "string" ? update.title : "";
  return {
    type: GB_EVENT,
    sessionId: String(params.sessionId ?? fallbackSessionId),
    kind: projected.kind,
    payload: {
      text,
      ...(partial ? { toolTextMode } : {}),
      ...(id ? { id } : {}),
      ...(isTool && toolCallId ? { toolCallId } : {}),
      ...(projected.kind === "error" ? { error: text } : {}),
      content: { text },
      ...(title ? { title } : {}),
    },
  };
}

export function parseGrokEventLine(
  raw: string,
  fallbackSessionId = "",
  lastPhase = "",
): { frame: GbEvent | null; phase: string } {
  const rec = asRecord(raw);
  if (!rec) return { frame: null, phase: lastPhase };
  const type = String(rec.type ?? "");
  const ts = typeof rec.ts === "string" ? rec.ts : undefined;
  const sessionId = String(rec.session_id ?? fallbackSessionId);
  if (type === "turn_ended") {
    const reason = String(rec.stop_reason ?? rec.stopReason ?? rec.reason ?? "").toLowerCase();
    const outcome = ["end_turn", "completed", "success"].includes(reason) ? "completed"
      : ["error", "failed"].includes(reason) ? "failed"
      : ["cancelled", "canceled", "aborted"].includes(reason) ? "cancelled" : undefined;
    return {
      phase: "",
      frame: {
        type: GB_EVENT,
        sessionId,
        kind: "activity_status",
        payload: { active: false, startedAt: ts, ...(outcome ? { outcome } : {}) },
      },
    };
  }
  if (type === "turn_started") {
    return {
      phase: "waiting_for_model",
      frame: {
        type: GB_EVENT,
        sessionId,
        kind: "activity_status",
        payload: {
          active: true,
          tuiPhase: "waiting_for_model",
          startedAt: ts,
          label: grokTuiStatusLine("waiting_for_model"),
        },
      },
    };
  }
  if (type !== "phase_changed") return { frame: null, phase: lastPhase };
  const phase = String(rec.phase ?? "").trim();
  const mapped = PHASE_TO_WORK[phase];
  if (!mapped || phase === lastPhase) return { frame: null, phase: lastPhase || phase };
  return {
    phase,
    frame: {
      type: GB_EVENT,
      sessionId,
      kind: "activity_status",
      payload: {
        active: true,
        phase: mapped,
        tuiPhase: phase,
        startedAt: ts,
        label: grokTuiStatusLine(phase),
      },
    },
  };
}

export function grokDiskFollowFrames(
  state: GrokDiskFollowState,
  chunk: string,
  source: "updates" | "events",
  sessionId: string,
): { frames: GbEvent[] } {
  const buf = `${state.remainder}${chunk}`;
  const lastNl = buf.lastIndexOf("\n");
  if (lastNl < 0) {
    state.remainder = buf;
    return { frames: [] };
  }
  const complete = buf.slice(0, lastNl);
  state.remainder = buf.slice(lastNl + 1);
  const frames: GbEvent[] = [];
  let offset = state.remainderOffset ?? 0;
  for (const line of complete.split("\n")) {
    const lineOffset = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (source === "updates") {
      state.toolTurns ??= new Map();
      state.partialTools ??= new Set([...state.toolTurns].filter(([, turn]) => !turn.text).map(([id]) => id));
      const frame = parseGrokUpdateLine(trimmed, sessionId, state.toolTurns,
        state.epoch ? grokRecordId(state.epoch, lineOffset) : undefined, state.partialTools);
      if (frame) {
        if (!frame.sessionId) frame.sessionId = sessionId;
        frames.push(frame);
      }
      continue;
    }
    const native = asRecord(trimmed);
    if(native?.type === 'turn_started') {
      const explicit = native.turn_id ?? native.turnId;
      state.nativeTurnId = typeof explicit === 'string' && explicit ? explicit
        : state.epoch ? grokRecordId(state.epoch,lineOffset) : undefined;
    }
    const parsed = parseGrokEventLine(trimmed, sessionId, state.lastPhase);
    state.lastPhase = parsed.phase;
    if (parsed.frame) {
      if (!parsed.frame.sessionId) parsed.frame.sessionId = sessionId;
      if(state.nativeTurnId && parsed.frame.payload && typeof parsed.frame.payload === "object") parsed.frame.payload = {...parsed.frame.payload, requestId:state.nativeTurnId};
      frames.push(parsed.frame);
    }
    if(native?.type === 'turn_ended') state.nativeTurnId=undefined;
  }
  state.remainderOffset = offset;
  return { frames };
}

export type GrokJsonlFollower = {
  stop: () => void;
};

/** Public shape of an image announced on the live stream. Same `ref` as the
 * history v2 item, so the phone loads it through `history-media`; no path,
 * bytes or filename travel on this frame. */
export type GrokLiveMedia = {
  ref: string;
  state: "pending" | "unavailable";
  mimeType?: string;
  reason?: string;
  retryable?: boolean;
};

const LIVE_MEDIA_SEEN_MAX = 64;

/** Images a user pastes into the TUI / desktop arrive as their own
 * `user_message_chunk` (no text) that canonical history merges into the
 * turn's first chunk. Announce every newly merged image of a user/text turn
 * with that turn's id and the canonical refs. `seen` counts what each turn
 * already announced and stays bounded to recent turns. */
export function grokLiveMediaFrames(
  seen: Map<string, number>,
  turns: GrokHistoryTurn[],
  sessionId: string,
): GbEvent[] {
  const frames: GbEvent[] = [];
  for (const turn of turns) {
    if (turn.kind !== "user" && turn.kind !== "text") continue;
    const id = turn.id;
    const media = turn.media ?? [];
    if (!id || media.length <= (seen.get(id) ?? 0)) continue;
    const items: GrokLiveMedia[] = [];
    for (const item of media) {
      if (!item.ref) continue;
      const unavailable = item.state === "unavailable";
      items.push({
        ref: item.ref,
        state: unavailable ? "unavailable" : "pending",
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        ...(unavailable && item.reason ? { reason: item.reason } : {}),
        ...(unavailable ? { retryable: item.reason !== "unsupported" } : {}),
      });
    }
    seen.delete(id);
    seen.set(id, media.length);
    while (seen.size > LIVE_MEDIA_SEEN_MAX) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
    if (!items.length) continue;
    frames.push({
      type: GB_EVENT,
      sessionId,
      kind: turn.kind,
      payload: { text: "", content: { text: "" }, mediaTurnId: id, media: items },
    });
  }
  return frames;
}

export function grokDiskFollowHistoryTurns(
  state: GrokDiskFollowState,
  chunk: string,
): { turns: GrokHistoryTurn[] } {
  const buf = `${state.remainder}${chunk}`;
  const lastNl = buf.lastIndexOf("\n");
  if (lastNl < 0) {
    state.remainder = buf;
    return { turns: [] };
  }
  const complete = buf.slice(0, lastNl + 1);
  state.remainder = buf.slice(lastNl + 1);
  const baseOffset = state.remainderOffset ?? 0;
  const completeBytes = Buffer.byteLength(complete, "utf8");
  const turns = extractGrokUpdatesTurns(complete, {
    epoch: state.epoch,
    baseOffset,
    openTurn: state.openTurn,
    toolTurns: state.toolTurns,
    knownToolIds: state.toolTurns
      ? new Set(state.toolTurns.keys())
      : undefined,
    emitOutsideToolUpdates: true,
  });
  state.remainderOffset = baseOffset + completeBytes;
  const last = turns[turns.length - 1];
  if (last && (last.kind === "user" || last.kind === "thought" || last.kind === "text") && !last.issue) {
    state.openTurn = last;
    state.lastKind = last.kind;
  } else if (last) {
    state.openTurn = undefined;
    state.lastKind = last.kind;
  }
  return { turns };
}

export async function grokWatchStartCursor(
  filePath: string,
  persistDir?: string,
): Promise<GrokWatchCursor> {
  const resume = await grokFollowResumeContext(filePath, persistDir);
  return {
    epoch: resume.source.epoch,
    revision: resume.source.revision,
    path: filePath,
  };
}

export async function openGrokDiskFollow(
  filePath: string,
  persistDir?: string,
  opts?: { offset?: number; maxLineBytes?: number },
): Promise<{
  cursor: GrokWatchCursor;
  state: GrokDiskFollowState;
  oversizedRanges: { start: number; end: number }[];
}> {
  const resume = await grokFollowResumeContext(
    filePath,
    persistDir,
    opts?.offset,
    opts?.maxLineBytes,
  );
  return {
    cursor: {
      epoch: resume.source.epoch,
      revision: resume.source.revision,
      path: filePath,
    },
    state: {
      remainder: resume.remainder,
      lastPhase: "",
      epoch: resume.source.epoch,
      remainderOffset: resume.remainderStart,
      openTurn: resume.openTurn,
      lastKind: resume.lastKind,
      toolTurns: resume.toolTurns,
    },
    oversizedRanges: resume.oversizedRanges,
  };
}

export async function fillGrokWatchGap(input: {
  filePath: string;
  epoch: string;
  fromRevision: number;
  toRevision: number;
  persistDir?: string;
  maxLineBytes?: number;
}): Promise<
  | { turns: GrokHistoryTurn[]; source: GrokSourceDescriptor }
  | { failure: GrokHistoryFailure }
> {
  const opened = await openGrokDiskFollow(input.filePath, input.persistDir, {
    offset: input.fromRevision,
    maxLineBytes: input.maxLineBytes,
  });
  if (opened.cursor.epoch !== input.epoch) {
    return { failure: { code: "source_changed", retryable: true } };
  }
  const from = input.fromRevision;
  const to = input.toRevision;
  const skips = opened.oversizedRanges
    .filter((range) => range.end > from && range.start < to)
    .sort((a, b) => a.start - b.start);
  const turns: GrokHistoryTurn[] = [];
  let cursor = from;
  const take = async (start: number, end: number) => {
    if (end <= start) return;
    const bytes = await readGrokByteRange(input.filePath, start, end);
    turns.push(...grokDiskFollowHistoryTurns(opened.state, bytes).turns);
  };
  for (const skip of skips) {
    const readTo = Math.min(skip.start, to);
    await take(cursor, readTo);
    if (skip.start >= from && skip.start < to) {
      turns.push(grokUnreadableTurn());
      opened.state.remainder = "";
      opened.state.remainderOffset = Math.min(skip.end, to);
      opened.state.openTurn = undefined;
    }
    cursor = Math.max(cursor, Math.min(skip.end, to));
  }
  await take(cursor, to);
  return {
    turns,
    source: {
      kind: input.filePath.endsWith("updates.jsonl") ? "updates" : "chat_history",
      epoch: opened.cursor.epoch,
      revision: input.toRevision,
      path: input.filePath,
    },
  };
}

export function followGrokJsonl(input: {
  filePath: string;
  onChunk: (chunk: string) => void;
  intervalMs?: number;
  startOffset?: number;
}): GrokJsonlFollower {
  let offset = 0;
  if (typeof input.startOffset === "number") {
    offset = Math.max(0, input.startOffset);
  } else {
    try {
      offset = fs.statSync(input.filePath).size;
    } catch {
      offset = 0;
    }
  }
  const readNew = () => {
    let size = 0;
    try {
      size = fs.statSync(input.filePath).size;
    } catch {
      return;
    }
    if (size < offset) offset = 0;
    if (size === offset) return;
    const fd = fs.openSync(input.filePath, "r");
    try {
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      if (buf.length) input.onChunk(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  };
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(input.filePath, readNew);
  } catch {
    /* file may appear on the next poll */
  }
  const timer = setInterval(readNew, input.intervalMs ?? 400);
  return {
    stop() {
      watcher?.close();
      clearInterval(timer);
    },
  };
}
