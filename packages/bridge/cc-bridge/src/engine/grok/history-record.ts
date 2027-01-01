import path from "node:path";
import {
  grokToolTextUpdate,
  mergeGrokToolText,
  mergeGrokPartialToolText,
  type GrokToolTextUpdate,
  type GrokToolTextMode,
} from "./tool-text.js";
import { grokAcpProjectUpdate, grokAcpUpdateText } from "./acp-update.js";
import {
  grokFilenameFromUri,
  grokResolveLocalPath,
} from "./history-path.js";
import {
  extractCursorImageFileMedia,
  extractMarkdownImageMedia,
} from "../../image-refs.js";
import {
  mediaFromImageBlock,
  mediaFromLocalPath,
} from "../../media-hydrator.js";
import type { TranscriptMedia } from "../../types.js";

export type GrokHistoryTurnKind =
  | "user"
  | "thought"
  | "text"
  | "tool_call"
  | "plan"
  | "error"
  | "unavailable";

export type GrokAttachmentReason =
  | "source_missing"
  | "unsupported"
  | "transfer_failed"
  | "decode_failed";

export type GrokHistoryMedia = TranscriptMedia & {
  state?: "pending" | "ready" | "unavailable";
  reason?: GrokAttachmentReason;
  ref?: string;
};

export type GrokHistoryIssue = {
  code: "record_unreadable" | "unsupported_record";
  retryable: boolean;
};

export type GrokHistoryTurn = {
  kind: GrokHistoryTurnKind;
  text: string;
  media?: GrokHistoryMedia[];
  issue?: GrokHistoryIssue;
  incomplete?: boolean;
  id?: string;
  toolTextMode?: GrokToolTextMode;
  // Local presentation hints. Never infer a successful read from output text.
  readTool?: boolean;
  toolOutcome?: "completed" | "failed";
};

export type GrokFoldOpts = {
  epoch?: string;
  baseOffset?: number;
  knownToolIds?: ReadonlySet<string>;
  openTurn?: GrokHistoryTurn;
  toolTurns?: Map<string, GrokHistoryTurn>;
  emitOutsideToolUpdates?: boolean;
  limit?: number;
};

export function grokRecordId(
  epoch: string,
  startByte: number,
  sub = 0,
): string {
  return `${epoch}:${startByte}:${sub}`;
}

export function grokMediaRef(recordId: string, attachmentIndex: number): string {
  return `${recordId}:${attachmentIndex}`;
}

function stampTurn(
  turn: GrokHistoryTurn,
  epoch: string | undefined,
  startByte: number,
  sub = 0,
): GrokHistoryTurn {
  if (!epoch) return turn;
  const id = turn.id ?? grokRecordId(epoch, startByte, sub);
  const media = turn.media?.map((item, index) => ({
    ...item,
    ref: item.ref ?? grokMediaRef(id, index),
  }));
  return media?.length ? { ...turn, id, media } : { ...turn, id };
}

function mergeTurnContent(
  previous: GrokHistoryTurn,
  incoming: GrokHistoryTurn,
): GrokHistoryTurn {
  const media = incoming.media ?? previous.media;
  return {
    ...previous,
    ...incoming,
    text: incoming.text,
    media,
    id: previous.id ?? incoming.id,
  };
}

export function mergeGrokHistoryTurns(
  existing: GrokHistoryTurn[],
  incoming: GrokHistoryTurn[],
): GrokHistoryTurn[] {
  const out = existing.slice();
  const indexById = new Map<string, number>();
  for (let i = 0; i < out.length; i += 1) {
    const id = out[i]?.id;
    if (id) indexById.set(id, i);
  }
  for (const turn of incoming) {
    if (turn.id && indexById.has(turn.id)) {
      const index = indexById.get(turn.id)!;
      out[index] = mergeTurnContent(out[index]!, turn);
      continue;
    }
    if (turn.id) indexById.set(turn.id, out.length);
    out.push(turn);
  }
  return out;
}

const IGNORED_SESSION_UPDATES = new Set([
  "task_backgrounded",
  "task_completed",
  "background_tasks",
  "memory_flush_started",
  "memory_flush_completed",
  // Official background memory maintenance; result/path are not chat content.
  "memory_dream_queued",
  "memory_dream_started",
  "memory_dream_completed",
  "hook_execution",
  "image_dropped",
  "image_compressed",
  "session_recap",
  // Official context compaction; token counts are not chat content.
  "auto_compact_started",
  "compaction_checkpoint",
  "auto_compact_completed",
]);

const SOFT_IGNORED_SESSION_UPDATES = new Set([
  "retry_state",
  "turn_completed",
]);

const IGNORED_HISTORY_TYPES = new Set(["system", "tool_result"]);

const MERGEABLE_KINDS = new Set<GrokHistoryTurnKind>([
  "user",
  "thought",
  "text",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function contentBlocks(content: unknown): unknown[] {
  if (content === undefined || content === null) return [];
  return Array.isArray(content) ? content : [content];
}

function looksTruncatedJson(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

export function grokUnreadableTurn(): GrokHistoryTurn {
  return {
    kind: "unavailable",
    text: "",
    issue: { code: "record_unreadable", retryable: true },
  };
}

function unreadablePlaceholder(): GrokHistoryTurn {
  return grokUnreadableTurn();
}

function unsupportedPlaceholder(text = ""): GrokHistoryTurn {
  return {
    kind: "unavailable",
    text,
    issue: { code: "unsupported_record", retryable: false },
  };
}

function stringField(
  rec: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = rec[key];
  return typeof value === "string" ? value : undefined;
}

function grokBlockUri(block: Record<string, unknown>): string | undefined {
  const source = isRecord(block.source) ? block.source : {};
  const imageUrl = isRecord(block.image_url) ? block.image_url : undefined;
  return (
    stringField(block, "url") ??
    stringField(source, "url") ??
    stringField(block, "uri") ??
    stringField(block, "image_url") ??
    (imageUrl ? stringField(imageUrl, "url") : undefined) ??
    stringField(block, "path") ??
    stringField(block, "filePath") ??
    stringField(source, "path") ??
    stringField(source, "uri")
  );
}

function pendingMedia(media: TranscriptMedia): GrokHistoryMedia {
  return { ...media, state: "pending" };
}

function mediaFromGrokBlock(block: Record<string, unknown>): GrokHistoryMedia {
  const uri = grokBlockUri(block);
  const mimeType =
    stringField(block, "mimeType") ??
    stringField(block, "mime_type") ??
    (isRecord(block.source) ? stringField(block.source, "mimeType") : undefined);
  if (uri && (uri.startsWith("file:") || path.isAbsolute(uri))) {
    const resolved = grokResolveLocalPath(uri);
    if (resolved.ok) {
      const local = mediaFromLocalPath(resolved.path);
      if (local) return pendingMedia(local);
      return {
        state: "unavailable",
        reason: "unsupported",
        localPath: resolved.path,
        filename: path.basename(resolved.path),
        mimeType,
      };
    }
    const dataFallback = mediaFromImageBlock({
      type: "image",
      data: block.data,
      mimeType,
    });
    if (dataFallback) return pendingMedia(dataFallback);
    return {
      state: "unavailable",
      reason: resolved.reason,
      filename: grokFilenameFromUri(uri),
      mimeType,
    };
  }
  const fromBlock = mediaFromImageBlock(block);
  if (fromBlock) return pendingMedia(fromBlock);
  return {
    state: "unavailable",
    reason: "unsupported",
    filename: stringField(block, "filename") ?? (uri ? grokFilenameFromUri(uri) : undefined),
    mimeType,
  };
}

function isImageLike(block: Record<string, unknown>): boolean {
  const type = String(block.type ?? "");
  if (type === "image" || type === "input_image") return true;
  return Boolean(grokBlockUri(block) || block.data);
}

export function extractGrokContent(content: unknown): {
  text: string;
  media: GrokHistoryMedia[];
} {
  const texts: string[] = [];
  const media: GrokHistoryMedia[] = [];
  for (const block of contentBlocks(content)) {
    if (typeof block === "string") {
      texts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = String(block.type ?? "");
    if (type === "text" && typeof block.text === "string") {
      texts.push(block.text);
      for (const item of [
        ...extractMarkdownImageMedia(block.text),
        ...extractCursorImageFileMedia(block.text),
      ]) {
        media.push(pendingMedia(item));
      }
      continue;
    }
    if (isImageLike(block)) {
      media.push(mediaFromGrokBlock(block));
      continue;
    }
    if (typeof block.text === "string" && block.text) {
      texts.push(block.text);
      continue;
    }
    media.push({
      state: "unavailable",
      reason: "unsupported",
      filename: stringField(block, "filename"),
    });
  }
  return { text: texts.join("\n"), media };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { type?: string; text?: string };
    if (typeof rec.text === "string") parts.push(rec.text);
  }
  return parts.join("\n").trim();
}

function extractUserQuery(content: unknown): string {
  const raw = textFromContent(content);
  if (!raw) return "";
  const tagged = raw.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (tagged?.[1]) return tagged[1].trim();
  if (raw.startsWith("<system-reminder")) return "";
  return raw;
}

function updateEntriesText(update: Record<string, unknown>): string {
  if (!Array.isArray(update.entries)) return "";
  return update.entries
    .map((entry) => {
      if (!entry || typeof entry !== "object") return "";
      return String((entry as { content?: unknown }).content ?? "").trim();
    })
    .filter(Boolean)
    .join("\n");
}

export type GrokLineClass =
  | { status: "empty" }
  | { status: "hold" }
  | { status: "ignore" }
  | { status: "unreadable" }
  | { status: "turn"; turn: GrokHistoryTurn; mergeable: boolean; toolCallId?: string }
  | { status: "tool_update"; toolCallId: string; text: string; toolText: GrokToolTextUpdate; hints?: GrokToolHints };

function withMedia(
  turn: GrokHistoryTurn,
  media: GrokHistoryMedia[],
): GrokHistoryTurn {
  return media.length ? { ...turn, media } : turn;
}

type GrokToolHints = Pick<GrokHistoryTurn, "readTool" | "toolOutcome">;

// ACP frequently supplies the kind and final status in separate updates.
function grokToolHints(update: Record<string, unknown>): GrokToolHints {
  const hints: GrokToolHints = {};
  if (typeof update.kind === "string") hints.readTool = update.kind === "read";
  if (update.status === "completed" || update.status === "failed") hints.toolOutcome = update.status;
  return hints;
}

export function decodeGrokUpdatesRecord(
  rec: Record<string, unknown>,
): GrokLineClass {
  const params = isRecord(rec.params) ? rec.params : {};
  const update = isRecord(params.update) ? params.update : params;
  const kind = String(update.sessionUpdate ?? "").trim();
  const projected = grokAcpProjectUpdate(update);
  const extracted = extractGrokContent(update.content);
  const toolCallId = String(update.toolCallId ?? "").trim();

  if (kind === "user_message_chunk") {
    if (!extracted.text && extracted.media.length === 0) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: true,
      turn: withMedia({ kind: "user", text: extracted.text }, extracted.media),
    };
  }
  if (kind === "agent_thought_chunk") {
    if (!extracted.text) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: true,
      turn: { kind: "thought", text: extracted.text },
    };
  }
  if (kind === "agent_message_chunk") {
    if (!extracted.text && extracted.media.length === 0) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: true,
      turn: withMedia({ kind: "text", text: extracted.text }, extracted.media),
    };
  }
  if (kind === "tool_call") {
    const text = mergeGrokToolText("", grokToolTextUpdate(update)) || "tool";
    return {
      status: "turn",
      mergeable: false,
      toolCallId: toolCallId || undefined,
      turn: { kind: "tool_call", text, ...grokToolHints(update) },
    };
  }
  if (kind === "tool_call_update") {
    const toolText = grokToolTextUpdate(update);
    return {
      status: "tool_update",
      toolCallId,
      text: mergeGrokToolText("", toolText),
      toolText,
      hints: grokToolHints(update),
    };
  }
  if (kind === "plan") {
    const text =
      extracted.text || grokAcpUpdateText(update) || updateEntriesText(update);
    if (!text) return { status: "ignore" };
    return { status: "turn", mergeable: false, turn: { kind: "plan", text } };
  }
  if (projected.kind === "error" && projected.text) {
    return {
      status: "turn",
      mergeable: false,
      turn: { kind: "error", text: projected.text },
    };
  }
  if (IGNORED_SESSION_UPDATES.has(kind) || SOFT_IGNORED_SESSION_UPDATES.has(kind)) {
    return { status: "ignore" };
  }
  if (!kind) return { status: "ignore" };
  const safe = extracted.text || grokAcpUpdateText(update);
  if (!safe && extracted.media.length === 0) return { status: "ignore" };
  return {
    status: "turn",
    mergeable: false,
    turn: unsupportedPlaceholder(safe),
  };
}

export function decodeGrokHistoryRecord(
  rec: Record<string, unknown>,
): GrokLineClass {
  const type = String(rec.type ?? "");
  if (type === "user") {
    const extracted = extractGrokContent(rec.content);
    const text = extractUserQuery(rec.content);
    if (!text && extracted.media.length === 0) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: false,
      turn: withMedia({ kind: "user", text }, extracted.media),
    };
  }
  if (type === "reasoning") {
    const summary = rec.summary;
    const first = Array.isArray(summary) ? summary[0] : null;
    const text =
      first && typeof first === "object"
        ? String((first as { text?: string }).text ?? "")
        : "";
    if (!text.trim()) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: false,
      turn: { kind: "thought", text: text.trim() },
    };
  }
  if (type === "assistant" || type === "message") {
    const extracted = extractGrokContent(rec.content);
    const text = textFromContent(rec.content);
    if (!text && extracted.media.length === 0) return { status: "ignore" };
    return {
      status: "turn",
      mergeable: false,
      turn: withMedia({ kind: "text", text }, extracted.media),
    };
  }
  if (IGNORED_HISTORY_TYPES.has(type) || !type) return { status: "ignore" };
  const extracted = extractGrokContent(rec.content);
  const safe = extracted.text || textFromContent(rec.content);
  return {
    status: "turn",
    mergeable: false,
    turn: unsupportedPlaceholder(safe),
  };
}

export function classifyGrokJsonlLine(
  line: string,
  decodeRecord: (rec: Record<string, unknown>) => GrokLineClass,
  terminated = false,
): GrokLineClass {
  if (!line.trim()) return { status: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    if (!terminated && looksTruncatedJson(line)) return { status: "hold" };
    return { status: "unreadable" };
  }
  if (!isRecord(parsed)) return { status: "unreadable" };
  return decodeRecord(parsed);
}

export function classifyGrokUpdatesLine(
  line: string,
  terminated = false,
): GrokLineClass {
  return classifyGrokJsonlLine(line, decodeGrokUpdatesRecord, terminated);
}

function applyClassifiedLine(
  turns: GrokHistoryTurn[],
  toolIndex: Map<string, number>,
  classified: GrokLineClass,
  opts: GrokFoldOpts | undefined,
  startByte: number,
  open: { turn?: GrokHistoryTurn },
): void {
  if (
    classified.status === "empty" ||
    classified.status === "hold" ||
    classified.status === "ignore"
  ) {
    return;
  }
  if (classified.status === "unreadable") {
    turns.push(stampTurn(unreadablePlaceholder(), opts?.epoch, startByte));
    open.turn = undefined;
    return;
  }
  if (classified.status === "tool_update") {
    const idx = classified.toolCallId
      ? toolIndex.get(classified.toolCallId)
      : undefined;
    if (idx !== undefined && idx >= 0 && turns[idx]) {
      Object.assign(turns[idx]!, classified.hints);
      turns[idx]!.text = mergeGrokToolText(turns[idx]!.text, classified.toolText);
      return;
    }
    const outside = classified.toolCallId
      ? opts?.toolTurns?.get(classified.toolCallId)
      : undefined;
    if (outside) {
      Object.assign(outside, classified.hints);
      if (outside.toolTextMode || !outside.text) {
        Object.assign(outside, mergeGrokPartialToolText(outside.text, outside.toolTextMode ?? "none", classified.toolText));
      } else {
        outside.text = mergeGrokToolText(outside.text, classified.toolText);
      }
      if (opts?.emitOutsideToolUpdates && !turns.includes(outside)) {
        turns.push(outside);
      }
      return;
    }
    if (
      idx !== undefined ||
      (classified.toolCallId && opts?.knownToolIds?.has(classified.toolCallId))
    ) {
      return;
    }
    turns.push(
      stampTurn(
        {
          kind: "unavailable",
          text: classified.text,
          issue: { code: "unsupported_record", retryable: true },
          incomplete: true,
        },
        opts?.epoch,
        startByte,
      ),
    );
    open.turn = undefined;
    return;
  }
  const last = turns[turns.length - 1] ?? open.turn;
  if (
    classified.mergeable &&
    last &&
    last.kind === classified.turn.kind &&
    !last.issue &&
    MERGEABLE_KINDS.has(classified.turn.kind)
  ) {
    if (classified.turn.text) last.text += classified.turn.text;
    if (classified.turn.media?.length) {
      const base = last.media?.length ?? 0;
      const stamped = classified.turn.media.map((item, index) =>
        last.id
          ? { ...item, ref: grokMediaRef(last.id, base + index) }
          : item,
      );
      last.media = [...(last.media ?? []), ...stamped];
    }
    if (turns[turns.length - 1] !== last) turns.push(last);
    open.turn = last;
    return;
  }
  const stamped = stampTurn(classified.turn, opts?.epoch, startByte);
  turns.push(stamped);
  open.turn = classified.mergeable ? stamped : undefined;
  if (classified.turn.kind === "tool_call" && classified.toolCallId) {
    toolIndex.set(classified.toolCallId, turns.length - 1);
    opts?.toolTurns?.set(classified.toolCallId, stamped);
  }
}

function foldGrokJsonl(
  raw: string,
  decodeRecord: (rec: Record<string, unknown>) => GrokLineClass,
  opts?: GrokFoldOpts,
): GrokHistoryTurn[] {
  const turns: GrokHistoryTurn[] = [];
  const toolIndex = new Map<string, number>();
  if (opts?.knownToolIds) {
    for (const id of opts.knownToolIds) {
      if (!toolIndex.has(id)) toolIndex.set(id, -1);
    }
  }
  const open = { turn: opts?.openTurn };
  const endedWithNewline = raw.endsWith("\n");
  const parts = raw.split("\n");
  let offset = opts?.baseOffset ?? 0;
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i] ?? "";
    const terminated = i !== parts.length - 1 || endedWithNewline;
    applyClassifiedLine(
      turns,
      toolIndex,
      classifyGrokJsonlLine(line, decodeRecord, terminated),
      opts,
      offset,
      open,
    );
    offset += Buffer.byteLength(line, "utf8");
    if (i < parts.length - 1) offset += 1;
  }
  return turns;
}

export function extractGrokUpdatesTurns(
  raw: string,
  opts?: GrokFoldOpts,
): GrokHistoryTurn[] {
  return foldGrokJsonl(raw, decodeGrokUpdatesRecord, opts);
}

export function extractGrokHistoryTurns(
  raw: string,
  limit = 0,
  opts?: GrokFoldOpts,
): GrokHistoryTurn[] {
  const turns = foldGrokJsonl(raw, decodeGrokHistoryRecord, opts);
  const cap = limit > 0 ? limit : opts?.limit ?? 0;
  if (cap > 0 && turns.length > cap) return turns.slice(-cap);
  return turns;
}

export function extractGrokSessionTurns(
  raw: string,
  filePath?: string,
  opts?: GrokFoldOpts,
): GrokHistoryTurn[] {
  if (filePath?.endsWith("updates.jsonl")) {
    return extractGrokUpdatesTurns(raw, opts);
  }
  return extractGrokHistoryTurns(raw, opts?.limit ?? 0, opts);
}
