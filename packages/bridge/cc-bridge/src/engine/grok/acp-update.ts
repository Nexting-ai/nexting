import type { GbEventKind } from "./protocol.js";

const UPDATE_KIND: Record<string, GbEventKind> = {
  user_message_chunk: "user",
  agent_message_chunk: "text",
  agent_thought_chunk: "thought",
  tool_call: "tool_call",
  tool_call_update: "tool_call_update",
  plan: "plan",
};

export function grokAcpUpdateText(update: Record<string, unknown>): string {
  const content = update.content as { text?: unknown } | undefined;
  if (typeof content?.text === "string" && content.text) return content.text;
  if (typeof update.text === "string" && update.text) return update.text;
  if (typeof update.title === "string" && update.title) return update.title;
  if (typeof update.message === "string" && update.message) return update.message;
  if (typeof update.agent_result === "string" && update.agent_result) {
    return update.agent_result;
  }
  if (typeof update.error === "string" && update.error) return update.error;
  return "";
}

export function grokAcpProjectUpdate(update: Record<string, unknown>): {
  kind: GbEventKind;
  text: string;
} {
  const sessionUpdate = String(update.sessionUpdate ?? "");
  const mapped = UPDATE_KIND[sessionUpdate];
  const text = grokAcpUpdateText(update);
  if (mapped) return { kind: mapped, text };
  if (sessionUpdate === "retry_state" && String(update.type ?? "") === "failed") {
    return { kind: "error", text };
  }
  if (sessionUpdate === "turn_completed") {
    const reason = String(
      update.stop_reason ?? update.stopReason ?? "",
    ).toLowerCase();
    if (reason === "error") return { kind: "error", text };
    if (reason === "cancelled" || reason === "canceled") {
      return { kind: "cancelled", text: text || "cancelled" };
    }
    return { kind: "turn_completed", text };
  }
  return { kind: "unknown", text };
}

export function grokAcpIsSessionUpdate(method: string): boolean {
  return method === "session/update" || method === "_x.ai/session/update";
}
