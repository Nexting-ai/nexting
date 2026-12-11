import { createHash } from "node:crypto";
import { buildCursorContinuationContext } from "./cursor-continuation-context.js";
import { withCursorNativeSnapshot } from "./cursor-native-history.js";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";

// Native histories include tool outputs absent from the paper projection.
// Bound the complete export, never truncate it to the display window.
const MAX_NATIVE_CONTEXT_BYTES = 512 * 1024;
const MAX_NATIVE_SOURCE_BYTES = 1024 * 1024;

function imageBlocks(bubble: RecordValue): RecordValue[] {
  if (bubble.images !== undefined && !Array.isArray(bubble.images)) {
    throw new Error("cursor_context_attachment_unavailable");
  }
  const selected = record(bubble.context) && Array.isArray(bubble.context.selectedImages)
    ? bubble.context.selectedImages : [];
  return (bubble.images ?? []).map((image: unknown) => {
    if (!record(image)) throw new Error("cursor_context_attachment_unavailable");
    // The UUID belongs to this bubble; never search other conversations or
    // guess a file by name. Cursor retains its local path in selectedImages.
    const matches = selected.filter((candidate): candidate is RecordValue =>
      record(candidate) && !!text(image.uuid) && candidate.uuid === image.uuid);
    const filename = text(image.path) || (matches.length === 1 ? text(matches[0].path) : "");
    if (!filename) throw new Error("cursor_context_attachment_unavailable");
    return { type: "image", path: filename };
  });
}

function bubbleRecord(bubble: RecordValue): RecordValue | undefined {
  if (bubble.isSimulatedMsg === true) return;
  const content: RecordValue[] = [];
  if (bubble.text !== undefined && typeof bubble.text !== "string") {
    throw new Error("cursor_context_incomplete");
  }
  if (text(bubble.text)) content.push({ type: "text", text: bubble.text });
  content.push(...imageBlocks(bubble));
  if (bubble.toolFormerData !== undefined) {
    if (!record(bubble.toolFormerData)) throw new Error("cursor_context_incomplete");
    const tool = bubble.toolFormerData;
    const name = text(tool.name);
    if (!name) throw new Error("cursor_context_incomplete");
    const id = text(tool.toolCallId) || `cursor-native:${text(bubble.bubbleId)}`;
    const args = tool.params ?? tool.rawArgs ?? {};
    let input: unknown = args;
    if (typeof args === "string") {
      try { input = args.trim() ? JSON.parse(args) : {}; }
      catch { throw new Error("cursor_context_incomplete"); }
    }
    content.push({ type: "tool_use", id, name, input });
    // Export only the tool's persisted public result, not conversationState,
    // binary calls, model metadata, context injections or private reasoning.
    const result = Object.fromEntries(["status", "result", "error", "additionalData"]
      .filter(key => tool[key] !== undefined).map(key => [key, tool[key]]));
    if (Object.keys(result).length) content.push({
      type: "tool_result", tool_use_id: id, content: JSON.stringify(result),
    });
  }
  // Empty native placeholders and private thought-only bubbles are not prompts.
  if (!content.length) return;
  return { role: bubble.type === 1 ? "user" : "assistant", message: { content } };
}

/** Freeze the selected composer's complete public transcript in one read-only
 * SQLite transaction. Reuse raw-context image checks after releasing the DB. */
export async function readCursorNativeContinuationContext(nativeId: string, file?: string) {
  let source: string;
  try {
    source = withCursorNativeSnapshot(nativeId, file, ({ composer, headers, readBubble }) => {
      if (["running", "generating"].includes(text(composer.status))) {
        throw new Error("cursor_context_source_running");
      }
      const lines: string[] = [];
      let size = 0;
      for (let index = 0; index < headers.length; index++) {
        const row = bubbleRecord(readBubble(index, true));
        if (!row) continue;
        const line = JSON.stringify(row) + "\n";
        size += Buffer.byteLength(line);
        if (size > MAX_NATIVE_SOURCE_BYTES) throw new Error("cursor_context_scope_required");
        lines.push(line);
      }
      return lines.join("");
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code.startsWith("cursor_context_")) throw error;
    if (code === "cursor_desktop_history_missing" || code === "no such table: cursorDiskKV") {
      throw new Error("cursor_context_unavailable", { cause: error });
    }
    if (code === "cursor_desktop_history_too_large") throw new Error("cursor_context_scope_required", { cause: error });
    throw new Error("cursor_context_incomplete", { cause: error });
  }
  const identity = createHash("sha256").update(nativeId).digest("hex");
  return buildCursorContinuationContext(source, `sqlite:${identity}`, MAX_NATIVE_CONTEXT_BYTES);
}
