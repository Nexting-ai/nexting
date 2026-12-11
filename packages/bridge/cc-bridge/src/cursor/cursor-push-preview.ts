function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Last assistant prose from a Desktop / ACP content event. User and tool
 *  chunks stay out of the lock-screen preview. */
export function cursorAssistantTextFromEvent(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const block = isRecord(payload.block) ? payload.block : payload;
  if (String(block.sessionUpdate ?? "") !== "agent_message_chunk") return "";
  const content = isRecord(block.content) ? block.content : null;
  const text =
    typeof content?.text === "string"
      ? content.text
      : typeof block.text === "string"
        ? block.text
        : "";
  return text.trim();
}

export type CursorLiveCompletionMeta = {
  activityState?: "completed";
  deliveryCompleted?: true;
};

/** Envelope metadata for a live turn end. History refresh / paper replay must
 *  pass live=false so old turn_ended lines cannot fire APNs. */
export function cursorLiveCompletionMeta(
  kind: string,
  payload: unknown,
  live: boolean,
): CursorLiveCompletionMeta {
  if (!live || !isRecord(payload)) return {};
  if (kind === "activity" && payload.state === "completed") {
    return { activityState: "completed" };
  }
  if (kind === "delivery" && payload.state === "completed") {
    return { deliveryCompleted: true };
  }
  return {};
}

export function cursorShouldAnnounceCompletion(
  meta: CursorLiveCompletionMeta,
  preview: string,
): boolean {
  return Boolean((meta.activityState || meta.deliveryCompleted) && preview.trim());
}

export function clipCursorPushPreview(text: string): string {
  const chars = Array.from(text.trim());
  if (chars.length <= 140) return chars.join("");
  return chars.slice(0, 140).join("");
}
