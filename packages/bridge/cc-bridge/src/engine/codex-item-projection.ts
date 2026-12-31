import { withoutComputerUsePixels } from "./codex-computer-use-privacy.js";
/** Codex-only forward-compatible public item projection. Never transports raw
 * unknown objects: the source fingerprint allows replay against the local
 * canonical record, while the phone receives only explicitly public fields. */
import { createHash } from "node:crypto";
import path from "node:path";
import type { TranscriptEntry } from "../types.js";
import type { TranslatedFrame } from "../stream-translate.js";
import { codexShellCommand } from "./codex-shell-command.js";
import { codexGeneratedImageEntries, isCodexImageGenerationItem } from "./codex-generated-image.js";
import { fileURLToPath } from "node:url";
import { mediaFromImageBlock } from "../media-hydrator.js";

export const CODEX_PROJECTION_VERSION = 2;
const TEXT_LIMIT = 16 * 1024;
const HIDDEN = new Set([
  "message", "agentMessage", "userMessage", "reasoning", "Reasoning",
  "AgentMessage", "UserMessage", "turn_context", "token_count",
  "contextCompaction", "ContextCompaction", "fileChange", "FileChange",
  "subAgentActivity", "collabAgentToolCall", "plan", "enteredReviewMode", "exitedReviewMode",
]);
/** Agents usually write to each other in records only Codex can read. The rows
 * for their activity already show that work; a readable message stays. */
function isEncryptedAgentMessage(item: Record<string, unknown>): boolean {
  return item.type === "agent_message" && Array.isArray(item.content)
    && item.content.some(block => (block as { type?: unknown } | null)?.type === "encrypted_content");
}
const TOOLS = new Set(["custom_tool_call", "function_call", "dynamicToolCall", "mcpToolCall", "McpToolCall", "commandExecution", "CommandExecution", "todoList", "webSearch"]);
type ProjectionContext = { timestamp?: string | null; turnId?: string; itemIndex?: number; beforeMessageId?: string; afterMessageId?: string };
type ShapeCount = { sourceType: string; disposition: "supported" | "fallback" | "hidden"; count: number; fields: string[] };
type ProjectionObserver = (item: Record<string, unknown>, fingerprint: string) => void;
let observer: ProjectionObserver | undefined;
export function observeCodexFallbacks(next: ProjectionObserver): () => void {
  observer = next;
  return () => { if (observer === next) observer = undefined; };
}
const shapes = new Map<string, ShapeCount>();
export function codexCompatibilityReport() {
  return { projectionVersion: CODEX_PROJECTION_VERSION, shapes: [...shapes.values()].map(row => ({ ...row, fields: [...row.fields] })) };
}
function note(item: Record<string, unknown>, disposition: ShapeCount["disposition"]) {
  const sourceType = string(item.type).slice(0, 96);
  const key = `${disposition}:${sourceType}`;
  const row = shapes.get(key);
  if (row) {
    row.count++;
    row.fields = [...new Set([...row.fields, ...Object.keys(item).filter(k => /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k))])].sort().slice(0, 32);
    return;
  }
  if (shapes.size >= 128) return;
  shapes.set(key, { sourceType, disposition, count: 1, fields: Object.keys(item).filter(k => /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k)).sort().slice(0, 32) });
  if (disposition === "fallback") console.warn(`[codex-compat] unadapted item type=${sourceType.replace(/[^a-zA-Z0-9_]/g, "_")} projection=${CODEX_PROJECTION_VERSION}`);
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function cap(value: string) { return value.slice(0, TEXT_LIMIT); }
function publicText(value: unknown): string {
  if (typeof value === "string") return cap(value);
  if (!Array.isArray(value)) return "";
  return cap(value.flatMap(block => {
    if (!block || typeof block !== "object") return [];
    const b = block as Record<string, unknown>;
    return ["text", "output_text", "input_text"].includes(string(b.type)) ? [string(b.text)] : [];
  }).join("\n"));
}
/** Decode only recognized content-block envelopes, never arbitrary JSON data.
 * Work on the source before display clipping so truncation cannot break JSON. */
export function codexToolOutputText(value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
  let decoded: unknown = value;
  if (typeof value === "string" && /^[\s]*[\[{]/.test(value)) {
    // A valid 8 MiB screenshot exceeds the old 1 MiB JSON parse budget. Raw
    // fallback would print its pixels. Bound structured output separately.
    if (value.length > 16 * 1024 * 1024) return "[Output truncated for display]";
    try { decoded = JSON.parse(value) as unknown; } catch {
      return /"type"\s*:\s*"(?:image|input_image|output_image)"/.test(value) ? "[image]" : raw;
    }
  }
  const blocks = Array.isArray(decoded) ? decoded
    : decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>).content : undefined;
  if (!Array.isArray(blocks) || blocks.length === 0) return raw;
  if (!blocks.every(block => block && typeof block === "object" && typeof block.type === "string")) return raw;
  const isText = (block: Record<string, unknown>) =>
    ["text", "input_text", "output_text"].includes(string(block.type)) && typeof block.text === "string";
  const isImage = (block: Record<string, unknown>) =>
    ["image", "input_image", "output_image"].includes(string(block.type));
  if (!blocks.some(isText) && !blocks.some(isImage)) return raw;
  // Rollout outputs can arrive without the matching call (paged history).
  // Binary image blocks are media, never printable JSON in the transcript.
  const texts = blocks.map(block => isText(block) ? String(block.text)
    : isImage(block) ? "[image]" : JSON.stringify(block));
  // Codex rollout prefixes tool content with this execution envelope. Desktop
  // MCP content has no such prefix; normalize both to the same visible result.
  if (texts.length > 1 && blocks[0].type === "input_text"
    && /^(?:Script completed\n)?Wall time:? [\d.]+ seconds\nOutput:\s*$/.test(texts[0])) texts.shift();
  return texts.join("\n");
}

const IMAGE_BLOCK_TYPES = new Set(["image", "input_image", "output_image"]);
const MAX_TOOL_IMAGES = 8;

/** Image blocks of an MCP result (`{content:[{type:"image", data, mimeType}]}`,
 * possibly serialized). Runs after the Computer Use privacy filter, so pixels
 * that belong to the private screen path never reach here. */
export function codexToolOutputImages(value: unknown): TranscriptEntry["media"][] {
  let decoded: unknown = value;
  if (typeof value === "string") {
    if (!/^[\s]*[\[{]/.test(value) || value.length > 16 * 1024 * 1024) return [];
    try { decoded = JSON.parse(value) as unknown; } catch { return []; }
  }
  const blocks = Array.isArray(decoded) ? decoded
    : decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>).content : undefined;
  if (!Array.isArray(blocks)) return [];
  const out: TranscriptEntry["media"][] = [];
  for (const block of blocks) {
    if (out.length >= MAX_TOOL_IMAGES) break;
    if (!block || typeof block !== "object" || !IMAGE_BLOCK_TYPES.has(string((block as Record<string, unknown>).type))) continue;
    const media = mediaFromImageBlock(block as Record<string, unknown>);
    // Only bytes the tool returned; a remote URL in a tool result is not fetched.
    if (media && media.source === "data_uri") out.push(media);
  }
  return out;
}

function inputText(value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? {});
  return cap(raw);
}
function id(item: Record<string, unknown>): string { return string(item.call_id) || string(item.id); }

/** Rollout-only item shapes Codex App renders natively: web search and a
 * model-viewed local image. Only the query / file name leave the Mac. */
function codexExtensionEntry(item: Record<string, unknown>, timestamp: string | null | undefined): TranscriptEntry | null {
  const type = string(item.type);
  const id = string(item.id);
  if (type === "Extension" && string(item.kind) === "web.search") {
    return { kind: "tool_use", ...(id ? { uuid: id } : {}), timestamp: timestamp ?? null, name: "web_search",
      inputJson: JSON.stringify({ query: cap(string(item.query)).slice(0, 500) }) };
  }
  return null;
}

/** `ImageView` (rollout) / `imageView` (app-server) carry `{id, path}`.
 * Codex App folds consecutive views into one collapsed "Viewed # images" row
 * and loads the pictures only when the user expands it, so the phone gets one
 * activity row per view (folded client-side) and the file is never uploaded. */
function codexImageViewEntry(item: Record<string, unknown>, timestamp: string | null | undefined): TranscriptEntry | null {
  const type = string(item.type);
  if (type !== "ImageView" && type !== "imageView") return null;
  const id = string(item.id);
  let file = string(item.path);
  try { if (file.startsWith("file:")) file = fileURLToPath(file); } catch { /* keep raw */ }
  const name = path.basename(file);
  return { kind: "tool_use", ...(id ? { uuid: id } : {}), timestamp: timestamp ?? null, name: "codex_activity",
    inputJson: JSON.stringify({ title: name ? `Viewed image · ${name.slice(0, 120)}` : "Viewed image",
      activity: "image_view", ...(name ? { file: name.slice(0, 120) } : {}) }) };
}

export function projectCodexItem(item: Record<string, unknown>, context: ProjectionContext = {}): TranscriptEntry[] {
  item = withoutComputerUsePixels(item);
  const type = string(item.type);
  const generated = codexGeneratedImageEntries(item, context.timestamp);
  if (generated) { note(item, "supported"); return generated; }
  const extension = codexExtensionEntry(item, context.timestamp);
  if (extension) { note(item, "supported"); return [extension]; }
  const viewed = codexImageViewEntry(item, context.timestamp);
  if (viewed) { note(item, "supported"); return [viewed]; }
  if (!type || HIDDEN.has(type) || isEncryptedAgentMessage(item) || item.role === "system" || item.role === "developer") {
    note(item, "hidden"); return [];
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(item)).digest("hex");
  const sourceId = id(item) || `source-${fingerprint}`;
  if (type === "custom_tool_call_output" || type === "function_call_output") {
    note(item, "supported");
    const raw = codexToolOutputText(item.output);
    return [{ kind: "tool_result", uuid: `tool-result-${sourceId}`, timestamp: context.timestamp,
      text: cap(raw), isError: item.is_error === true,
      ...(raw.length > TEXT_LIMIT ? { truncatedChars: raw.length - TEXT_LIMIT } : {}) }];
  }
  if (type === "error" && typeof item.message === "string") {
    note(item, "supported");
    const terminal = item.willRetry === false;
    const rowId = terminal && context.turnId ? `codex-turn-error:${context.turnId}` : sourceId;
    return [{ kind: "tool_use", uuid: rowId, timestamp: context.timestamp, name: "codex_error",
      inputJson: JSON.stringify({ message: item.message, willRetry: item.willRetry === true,
        __codex: { projectionVersion: CODEX_PROJECTION_VERSION, sourceType: type, sourceId: rowId, nativeSourceId: sourceId,
          sourceFingerprint: fingerprint, ...context } }) }];
  }
  const known = TOOLS.has(type);
  note(item, known ? "supported" : "fallback");
  if (!known) observer?.(item, fingerprint);
  const status = string(item.status) || (type.endsWith("_call") ? "completed" : "unknown");
  const source = {
    projectionVersion: CODEX_PROJECTION_VERSION, sourceType: type, sourceId,
    sourceFingerprint: fingerprint, status, ...context,
  };
  let name = "codex_activity";
  let input: Record<string, unknown> = { ...source, title: cap(string(item.title)), text: publicText(item.text) || publicText(item.content), compatibility: "fallback" };
  if (known) {
    const mcpNamespace = type === "function_call" && string(item.namespace).startsWith("mcp__")
      ? string(item.namespace).slice(5) : "";
    name = type === "commandExecution" || type === "CommandExecution" ? "shell"
      : type === "mcpToolCall" || type === "McpToolCall" || mcpNamespace ? "mcp_tool" : string(item.name) || string(item.tool) || "tool";
    const raw = item.input ?? item.arguments ?? item.args;
    let args: Record<string, unknown> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw) && JSON.stringify(raw).length <= TEXT_LIMIT) args = raw as Record<string, unknown>;
    else if (typeof raw === "string" && raw.length <= TEXT_LIMIT) {
      try { const parsed: unknown = JSON.parse(raw); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>; else args = { input: raw }; }
      catch { args = { input: raw }; }
    } else if (raw != null) args = { input: inputText(raw), truncated: true };
    input = { ...args, ...(["commandExecution", "CommandExecution"].includes(type) ? { command: cap(codexShellCommand(item.command) ?? "") } : {}),
      ...(name === "mcp_tool" ? { server: string(item.server) || mcpNamespace, tool: string(item.tool) || string(item.name), arguments: args } : {}),
      __codex: source };
  }
  if (type === "webSearch") {
    name = "web_search";
    input = { query: cap(string(item.query) || string(item.q)), __codex: source };
  } else if (type === "todoList") {
    name = "todo_list";
    const rows = Array.isArray(item.items) ? item.items : Array.isArray(item.todos) ? item.todos : [];
    input = { items: rows.slice(0, 100).flatMap(row => {
      if (!row || typeof row !== "object") return [];
      const value = row as Record<string, unknown>;
      return [{ text: (string(value.text) || string(value.title)).slice(0, 160), completed: value.completed === true || value.status === "completed" }];
    }), __codex: source };
  }
  const entry: TranscriptEntry = { kind: "tool_use", uuid: sourceId, timestamp: context.timestamp, name, inputJson: JSON.stringify(input) };
  const entries = [entry];
  if (known && ["completed", "failed", "error", "cancelled"].includes(status) && !type.endsWith("_call") && type !== "todoList" && type !== "webSearch") {
    const output = item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.result ?? item.content ?? item.error;
    const raw = output == null ? "" : codexToolOutputText(output);
    const text = cap(raw);
    const exitCode = item.exitCode ?? item.exit_code;
    const failed = status === "failed" || status === "error" || item.isError === true || item.is_error === true || item.success === false
      || (item.result != null && typeof item.result === "object" && (item.result as Record<string, unknown>).isError === true)
      || (typeof exitCode === "number" && exitCode !== 0);
    entries.push({ kind: "tool_result", uuid: `tool-result-${sourceId}`, timestamp: context.timestamp,
      text, isError: failed,
      ...(raw.length > TEXT_LIMIT ? { truncatedChars: raw.length - TEXT_LIMIT } : {}) });
    // MCP image results are Agent output: show the pictures, not "[image]".
    // Rollout function/custom outputs carry no tool identity (they also echo
    // imagegen, view_image and Computer Use pixels), so only typed MCP items do.
    if (name === "mcp_tool" && type !== "function_call") {
      codexToolOutputImages(item.result ?? item.output ?? item.content).forEach((media, index) => {
        entries.push({ kind: "image", uuid: `tool-image-${sourceId}-${index}`, timestamp: context.timestamp, media });
      });
    }
  }
  return entries;
}

export function projectedItemFrames(item: Record<string, unknown>, context: ProjectionContext = {}): TranslatedFrame[] {
  // Generated images reach the phone only as rollout image rows (the rollout tail).
  if (isCodexImageGenerationItem(item)) return [];
  // Image rows (tool / viewed images) likewise arrive through the rollout tail.
  return projectCodexItem(item, context).filter(entry => entry.kind !== "image").map(entry => entry.kind === "tool_result"
    ? { type: "event", kind: "tool_result", payload: { tool_use_id: entry.uuid!.replace(/^tool-result-/, ""), content: entry.truncatedChars ? `${(entry.text ?? "").slice(0, TEXT_LIMIT - 80)}\n[Output truncated for display]` : entry.text ?? "", is_error: entry.isError ?? false } }
    : { type: "event", kind: "tool_use", payload: { id: entry.uuid, name: entry.name, input: JSON.parse(entry.inputJson!) as Record<string, unknown> } });
}
