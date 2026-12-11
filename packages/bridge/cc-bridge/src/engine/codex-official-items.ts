import { projectedItemFrames, codexToolOutputText } from "./codex-item-projection.js";
import { withoutComputerUsePixels } from "./codex-computer-use-privacy.js";
import type { TranscriptEntry } from "../types.js";
import type { TranslatedFrame } from "../stream-translate.js";

export type OfficialItemPhase = "started" | "completed";

type TodoItem = { text: string; completed: boolean };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function itemId(item: Record<string, unknown>): string {
  return typeof item.id === "string" && item.id.trim() ? item.id : "";
}

function todoItems(item: Record<string, unknown>): TodoItem[] {
  const raw = Array.isArray(item.items)
    ? item.items
    : Array.isArray(item.todos)
      ? item.todos
      : [];
  return raw.flatMap((row) => {
    const rec = asRecord(row);
    if (!rec) return [];
    const text =
      typeof rec.text === "string"
        ? rec.text
        : typeof rec.title === "string"
          ? rec.title
          : "";
    if (!text.trim()) return [];
    return [
      {
        text: text.trim(),
        completed: rec.completed === true || rec.status === "completed",
      },
    ];
  });
}

function searchQuery(item: Record<string, unknown>): string {
  if (typeof item.query === "string") return item.query;
  if (typeof item.q === "string") return item.q;
  return "";
}

function mcpServer(item: Record<string, unknown>): string {
  return typeof item.server === "string"
    ? item.server
    : typeof item.serverName === "string"
      ? item.serverName
      : "";
}

function mcpTool(item: Record<string, unknown>): string {
  return typeof item.tool === "string"
    ? item.tool
    : typeof item.toolName === "string"
      ? item.toolName
      : "";
}

function mcpArguments(item: Record<string, unknown>): Record<string, unknown> {
  const args = asRecord(item.arguments) ?? asRecord(item.args);
  return args ?? {};
}

function mcpFailed(item: Record<string, unknown>): boolean {
  if (item.isError === true || item.error) return true;
  const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
  return status === "failed" || status === "error";
}

function toolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
): TranslatedFrame {
  return {
    type: "event",
    kind: "tool_use",
    payload: { id, name, input },
  };
}

export function officialItemActivity(
  item: Record<string, unknown>,
): { phase: string; extra?: Record<string, unknown> } | null {
  const type = typeof item.type === "string" ? item.type : "";
  if (type === "todoList") {
    return { phase: "thinking", extra: { count: todoItems(item).length } };
  }
  if (type === "webSearch") {
    return { phase: "searching", extra: { summary: searchQuery(item) } };
  }
  if (type === "mcpToolCall" || type === "McpToolCall") {
    const label = [mcpServer(item), mcpTool(item)].filter(Boolean).join("/");
    return { phase: "working", extra: label ? { summary: label } : {} };
  }
  return null;
}

export function mapOfficialCodexItem(input: {
  phase: OfficialItemPhase;
  item: Record<string, unknown>;
}): TranslatedFrame[] {
  const item = withoutComputerUsePixels(input.item);
  const type = typeof item.type === "string" ? item.type : "";
  const id = itemId(item);

  if (type === "todoList") {
    return [toolUse(id, "todo_list", { items: todoItems(item) })];
  }

  if (type === "webSearch") {
    return [toolUse(id, "web_search", { query: searchQuery(item) })];
  }

  if (type === "mcpToolCall" || type === "McpToolCall") {
    const frames: TranslatedFrame[] = [
      toolUse(id, "mcp_tool", {
        ...mcpArguments(item),
        server: mcpServer(item),
        tool: mcpTool(item),
        arguments: mcpArguments(item),
      }),
    ];
    if (input.phase === "completed") {
      const result = item.result ?? item.output ?? item.content ?? "";
      frames.push({
        type: "event",
        kind: "tool_result",
        payload: {
          tool_use_id: id,
          content: codexToolOutputText(result),
          is_error: mcpFailed(item) || asRecord(result)?.isError === true,
        },
      });
    }
    return frames;
  }

  if (type === "commandExecution") return []; // managed adapter owns this family
  return projectedItemFrames({ ...item, status: item.status ?? (input.phase === "started" ? "inProgress" : "completed") });
}

export function officialItemTranscriptEntry(
  payload: Record<string, unknown>,
  timestamp?: string | null,
): TranscriptEntry | null {
  const type = typeof payload.type === "string" ? payload.type : "";
  const id = itemId(payload);
  const ts = timestamp ?? undefined;
  if (type === "todoList") {
    return {
      kind: "tool_use",
      uuid: id || undefined,
      timestamp: ts,
      name: "todo_list",
      inputJson: JSON.stringify({ items: todoItems(payload) }),
    };
  }
  if (type === "webSearch") {
    return {
      kind: "tool_use",
      uuid: id || undefined,
      timestamp: ts,
      name: "web_search",
      inputJson: JSON.stringify({ query: searchQuery(payload) }),
    };
  }
  if (type === "mcpToolCall" || type === "McpToolCall") {
    return {
      kind: "tool_use",
      uuid: id || undefined,
      timestamp: ts,
      name: "mcp_tool",
      inputJson: JSON.stringify({
        ...mcpArguments(payload),
        server: mcpServer(payload),
        tool: mcpTool(payload),
        arguments: mcpArguments(payload),
      }),
    };
  }
  return null;
}

export function officialToolTitle(input: {
  toolName?: string | null;
  text?: string | null;
  isZh: boolean;
}): string | null {
  const name = (input.toolName ?? "").trim();
  const parsed = parseOfficialToolInput(input.text);
  if (name === "todo_list") {
    const count = Array.isArray(parsed.items) ? parsed.items.length : 0;
    if (input.isZh) {
      return count > 0 ? `更新计划 · ${count} 项` : "更新计划";
    }
    return count > 0 ? `Updated plan · ${count} items` : "Updated plan";
  }
  if (name === "web_search") {
    const query = typeof parsed.query === "string" ? parsed.query.trim() : "";
    if (input.isZh) {
      return query ? `搜索网页 · ${query}` : "搜索网页";
    }
    return query ? `Searched web · ${query}` : "Searched web";
  }
  if (name === "mcp_tool") {
    const server = typeof parsed.server === "string" ? parsed.server.trim() : "";
    const tool = typeof parsed.tool === "string" ? parsed.tool.trim() : "";
    const label = [server, tool].filter(Boolean).join("/");
    if (input.isZh) {
      return label ? `调用工具 · ${label}` : "调用工具";
    }
    return label ? `Called tool · ${label}` : "Called tool";
  }
  return null;
}

function parseOfficialToolInput(text?: string | null): Record<string, unknown> {
  const raw = (text ?? "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}
