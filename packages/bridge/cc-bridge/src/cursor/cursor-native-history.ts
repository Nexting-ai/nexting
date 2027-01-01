import fs from "node:fs";
import { nativeStepReader, type NativeHeader } from "./cursor-native-protobuf.js";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { openTranscriptWindowBounds } from "../transcript-window-core.js";
import { cleanCursorUserText } from "./cursor-desktop-transcript.js";
import type { CursorProtectedEvent } from "./acp-events.js";
import type { CursorDesktopHistoryCursor } from "./cursor-desktop-transcript.js";
import { CURSOR_HISTORY_WINDOW_BYTES, preparedCursorHistoryEventBytes } from "./cursor-history-media.js";

type RecordValue = Record<string, unknown>;
type Header = NativeHeader;
export type CursorNativeHistory = {
  events: CursorProtectedEvent[];
  before: CursorDesktopHistoryCursor | null;
  start: number;
  end: number;
  total: number;
};
function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function decode(value: unknown): RecordValue {
  const text = typeof value === "string" ? value
    : value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : "";
  if (!text || Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("cursor_desktop_history_incomplete");
  const parsed: unknown = JSON.parse(text);
  if (!record(parsed)) throw new Error("cursor_desktop_history_incomplete");
  return parsed;
}
function text(value: unknown): string { return typeof value === "string" ? value : ""; }

export function cursorNativeHistoryPath(): string {
  return path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
}

export function cursorDesktopHistoryErrorKind(
  error: unknown,
): "missing" | "unsafe" | "too_large" | "transient" {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "cursor_desktop_history_missing") return "missing";
  if (message === "cursor_desktop_history_unsafe") return "unsafe";
  // Deterministic for the same content: report it at once, never retry.
  if (message === "cursor_desktop_history_too_large") return "too_large";
  return "transient";
}

export async function withCursorDesktopHistoryRetry<T>(
  read: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = 3,
): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await read();
    } catch (error) {
      last = error;
      if (cursorDesktopHistoryErrorKind(error) !== "transient" || attempt === attempts - 1) {
        throw error;
      }
      await sleep(50 * (attempt + 1));
    }
  }
  throw last;
}

export type CursorNativeSnapshot = {
  composer: RecordValue;
  headers: Header[];
  readBubble: (index: number, complete?: boolean) => RecordValue;
};

/** Share exact identity, validation and one SQLite snapshot across display and continuation. */
export function withCursorNativeSnapshot<T>(
  nativeId: string,
  file: string | undefined,
  consume: (snapshot: CursorNativeSnapshot) => T,
): T {
  if (!/^[0-9a-f-]{36}$/i.test(nativeId)) throw new Error("cursor_desktop_history_missing");
  const filename = file ?? cursorNativeHistoryPath();
  if (!fs.existsSync(filename)) throw new Error("cursor_desktop_history_missing");
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("cursor_desktop_history_unsafe");
  }
  const { DatabaseSync } = createRequire(process.execPath)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 250; PRAGMA query_only = ON; BEGIN");
    const query = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ? AND length(value) <= 8388608");
    let decodedBytes = 0;
    const read = (key: string) => {
      const row = query.get(key);
      if (row) {
        const value = row.value;
        if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new Error("cursor_desktop_history_incomplete");
        decodedBytes += typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
        if (decodedBytes > 32 * 1024 * 1024) throw new Error("cursor_desktop_history_too_large");
      }
      return row;
    };
    const stored = read(`composerData:${nativeId}`);
    if (!stored) throw new Error("cursor_desktop_history_missing");
    const composer = decode(stored.value);
    if (composer.composerId !== nativeId || !Array.isArray(composer.fullConversationHeadersOnly)) {
      throw new Error("cursor_desktop_history_incomplete");
    }
    const headers = composer.fullConversationHeadersOnly;
    if (headers.length > 100_000 || !headers.every(h => record(h) && typeof h.bubbleId === "string" && h.bubbleId.length > 0 && h.bubbleId.length <= 128 && (h.type === 1 || h.type === 2))) {
      throw new Error("cursor_desktop_history_incomplete");
    }
    const ordered = headers as Header[];
    if (new Set(ordered.map(h => h.bubbleId)).size !== ordered.length) throw new Error("cursor_desktop_history_incomplete");
    let readStep: ReturnType<typeof nativeStepReader> | undefined;
    return consume({ composer, headers: ordered, readBubble: (index, complete = false) => {
      const h = ordered[index];
      if (!h) throw new Error("cursor_desktop_history_incomplete");
      const row = read(`bubbleId:${nativeId}:${h.bubbleId}`);
      if (!row) {
        readStep ??= nativeStepReader(text(composer.conversationState), ordered, key => read(key)?.value);
        const bubble = readStep(index);
        // The protobuf display adapter only knows public tool labels/arguments.
        // Never mistake that lossy projection for a complete tool transcript.
        if (complete && bubble.toolFormerData) throw new Error("cursor_context_unsupported");
        return bubble;
      }
      const bubble = decode(row.value);
      if (bubble.bubbleId !== h.bubbleId || bubble.type !== h.type) throw new Error("cursor_desktop_history_incomplete");
      return bubble;
    } });
  } finally { db.close(); }
}

/** One read-only transaction, exact composer/bubble keys. Never used by catalog discovery.
 * Headers supply order and bounds; only the selected page's bodies are decoded.
 * Native metadata/context, credentials, tool results and thinking signatures never leave here. */
export async function readCursorNativeHistory(
  nativeId: string,
  options: {
    file?: string;
    before?: CursorDesktopHistoryCursor;
    windowBytes?: number;
    preservePromptLayout?: boolean;
    /** Live follow: keep the already-published window start (`null` = from
     * the first bubble) while the window from it still fits the budget, so
     * steady growth stays an append instead of a moved window. */
    followFrom?: CursorDesktopHistoryCursor | null;
  } = {},
): Promise<CursorNativeHistory> {
  return withCursorNativeSnapshot(nativeId, options.file, ({ headers: ordered, readBubble }) => {
    const end = options.before?.offset ?? ordered.length;
    if (!Number.isSafeInteger(end) || end < 0 || end > ordered.length) throw new Error("cursor_desktop_history_cursor_stale");
    // A page cursor names the exact prefix, so a native rewrite cannot splice unrelated history.
    const prefixIdentity = (count: number) => "sqlite:" + createHash("sha256")
      .update(nativeId).update(JSON.stringify(ordered.slice(0, count).map(h => h.bubbleId))).digest("hex");
    if (options.before && options.before.inode !== prefixIdentity(end)) throw new Error("cursor_desktop_history_cursor_stale");
    const followFrom = options.before || options.followFrom === undefined ? undefined
      : options.followFrom === null ? 0
      : Number.isSafeInteger(options.followFrom.offset) && options.followFrom.offset > 0 &&
        options.followFrom.offset <= end && options.followFrom.inode === prefixIdentity(options.followFrom.offset)
        ? options.followFrom.offset : undefined;
    const floor = options.before ? Math.max(0, end - 40)
      : followFrom ?? openTranscriptWindowBounds(end, ordered.flatMap((h, i) => h.type === 1 ? [i] : []), 2, 40, 240).start;
    // Read newest-first so an oversized window keeps its readable newest part:
    // the window (and the store read budget) stop at a whole bubble, and the
    // older-page cursor resumes exactly there. Only a newest bubble that cannot
    // fit on its own is an explicit failure.
    const budget = options.windowBytes ?? CURSOR_HISTORY_WINDOW_BYTES;
    const newestFirst: CursorProtectedEvent[][] = [];
    let start = end;
    let bytes = 2;
    for (let index = end - 1; index >= floor; index--) {
      let bubbleEvents: CursorProtectedEvent[];
      try {
        bubbleEvents = nativeBubbleEvents(nativeId, readBubble(index), options.preservePromptLayout);
      } catch (error) {
        const hasEvents = newestFirst.some(group => group.length > 0);
        if (hasEvents && error instanceof Error && error.message === "cursor_desktop_history_too_large") break;
        throw error;
      }
      const size = bubbleEvents.reduce((sum, event) => sum + preparedCursorHistoryEventBytes(event), 0);
      if (bytes + size > budget) {
        if (newestFirst.some(group => group.length > 0)) break;
        throw new Error("cursor_desktop_history_too_large");
      }
      bytes += size;
      newestFirst.push(bubbleEvents);
      start = index;
    }
    if (newestFirst.every(group => group.length === 0)) start = floor;
    const events = newestFirst.reverse().flat();
    return { events, start, end, total: ordered.length,
      before: start > 0 ? { inode: prefixIdentity(start), offset: start } : null };
  });
}

function nativeBubbleEvents(sessionId: string, bubble: RecordValue, preservePromptLayout = false): CursorProtectedEvent[] {
  if (bubble.isSimulatedMsg === true) return [];
  const events: CursorProtectedEvent[] = [];
  const id = `cursor-native:${text(bubble.bubbleId)}`;
  const add = (suffix: string, block: RecordValue) => events.push({
    v: 1, kind: "content", sessionId, block: { id: `${id}:${suffix}`, ...block, replace: true, historical: true },
  });
  const body = bubble.type === 1 ? cleanCursorUserText(text(bubble.text), preservePromptLayout) : text(bubble.text);
  if (body) add("text", { sessionUpdate: bubble.type === 1 ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: body } });
  if (bubble.type === 2 && record(bubble.thinking) && text(bubble.thinking.text)) {
    add("thought", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: bubble.thinking.text } });
  }
  if (Array.isArray(bubble.images)) {
    for (const [index, image] of bubble.images.entries()) {
      if (!record(image)) continue;
      // Native UUIDs are not public URLs. Keep an explicit unavailable image
      // tile until Cursor exposes a verifiable local media reference.
      add(`image:${text(image.uuid) || index}`, { sessionUpdate: bubble.type === 1 ? "user_message_chunk" : "agent_message_chunk",
        content: { type: "image", loading: false, failed: true } });
    }
  }
  if (bubble.type === 2 && record(bubble.toolFormerData)) {
    const tool = bubble.toolFormerData;
    let params: RecordValue = {};
    try { const parsed: unknown = JSON.parse(text(tool.params) || text(tool.rawArgs) || "{}"); if (record(parsed)) params = parsed; } catch { /* Keep the public tool name when native args are partial. */ }
    const name = text(tool.name);
    if (name) add("tool", { sessionUpdate: "tool_call", name, title: name,
      input: { path: text(params.targetFile) || text(params.path), command: text(params.command),
        old_string: text(params.old_string), new_string: text(params.new_string) } });
  }
  return events;
}
