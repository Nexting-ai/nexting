import { officialReasoningSummaries } from "./codex-reasoning-summary.js";

/** Native thinking placeholder only. Tools, answers and requests own their UI.
 * Missing projection means unobserved, not a request for a phone-made spinner. */
export type CodexWorkDisplay = {
  visible: boolean;
  title?: string;
  itemId?: string;
};

const finished = new Set(["completed", "failed", "cancelled", "interrupted"]);
const nonActivity = new Set([
  "userMessage", "steeringUserMessage", "steered", "hookPrompt", "turnDiff",
  "tokenUsage", "subAgentActivity",
]);

/** Desktop 26.901: the last non-comment public summary line supplies the
 * heading. Strip emphasis wrappers, never read reasoning.content. */
export function publicReasoningHeading(text: string): string | undefined {
  const line = text.replace(/<!--[\s\S]*?-->/g, "").trim().split(/\r?\n/)
    .reverse().find(value => value.trim());
  if (!line) return undefined;
  return line.trim().replace(/^#{1,6}\s+/, "")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, "$1$2").trim() || undefined;
}

/** Mirrors the native thinking-placeholder selection, not runtime liveness.
 * A completed reasoning item may still supply the heading between tools. */
export function codexWorkDisplay(
  rawItems: unknown,
  inProgress: boolean,
  activeFlags: readonly string[] = [],
  sourceLocale?: string,
): CodexWorkDisplay {
  if (!inProgress || activeFlags.some(flag =>
    /waiting(?:On|For)(?:Approval|UserInput)/.test(flag))) return { visible: false };
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .filter(item => !nonActivity.has(String(item.type)));
  const complete = (item: Record<string, unknown>) => item.completed === true || finished.has(String(item.status));
  const latest = items.at(-1);
  if (latest?.type === "agentMessage" && latest.phase === "final_answer" &&
    (hasMessageContent(latest) || complete(latest))) return { visible: false };
  if (items.some(item => item.type !== "reasoning" && item.type !== "agentMessage" && !complete(item)))
    return { visible: false };
  for (let i = items.length - 1; i >= 0; i--) {
    const summary = officialReasoningSummaries(items[i]).at(-1);
    const title = summary && publicReasoningHeading(summary.text);
    if (title) return { visible: true, title, itemId: summary!.itemId };
  }
  return { visible: true, title: sourceLocale?.startsWith("zh") ? "正在思考" : "Thinking" };
}

/** Current-turn public item metadata for managed RPC. The same selector handles
 * snapshot attach and incremental events; tool output and private reasoning are
 * never retained here. */
export function createManagedWorkDisplay(sourceLocale?: string) {
  let turnId: string | null = null;
  const items = new Map<string, Record<string, unknown>>();
  function remember(item: Record<string, unknown>, completed?: boolean) {
    if (typeof item.id !== "string" || nonActivity.has(String(item.type))) return;
    const previous = items.get(item.id);
    items.set(item.id, { id: item.id, type: item.type, phase: item.phase,
      status: completed === undefined ? item.status : completed ? "completed" : "inProgress",
      completed: completed ?? item.completed,
      ...(item.type === "agentMessage" ? { hasContent: hasMessageContent(item) || previous?.hasContent === true } : {}),
      ...(item.type === "reasoning" ? { summary: item.summary ?? previous?.summary ?? [] } : {}),
    });
  }
  return (raw: unknown, currentTurnId: string | null, running: boolean, blocked = false): CodexWorkDisplay => {
    if (currentTurnId !== turnId) {
      turnId = currentTurnId;
      items.clear();
    }
    const message = asRecord(raw);
    const params = asRecord(message?.params);
    const result = asRecord(message?.result);
    const thread = asRecord(result?.thread ?? params?.thread);
    const snapshot = (Array.isArray(thread?.turns) ? thread.turns : [])
      .map(asRecord).find(turn => turn?.id === turnId) ?? asRecord(result?.turn ?? params?.turn);
    if (snapshot?.id === turnId && Array.isArray(snapshot.items)) {
      items.clear();
      for (const value of snapshot.items) { const item = asRecord(value); if (item) remember(item); }
    }
    const method = message?.method;
    if (params && (!params.turnId || params.turnId === turnId)) {
      const item = asRecord(params.item);
      if (item && (method === "item/started" || method === "item/completed")) {
        remember(item, method === "item/completed");
      } else if (method === "item/agentMessage/delta" && typeof params.delta === "string" && params.delta.trim()) {
        const previous = typeof params.itemId === "string" ? items.get(params.itemId) : undefined;
        if (previous) items.set(String(previous.id), { ...previous, hasContent: true });
      } else if (method === "item/reasoning/summaryTextDelta" && typeof params.delta === "string") {
        const id = typeof params.itemId === "string" ? params.itemId : "reasoning";
        const previous = items.get(id);
        const summary = Array.isArray(previous?.summary) ? [...previous.summary] : [];
        const index = typeof params.summaryIndex === "number" && Number.isInteger(params.summaryIndex)
          && params.summaryIndex >= 0 && params.summaryIndex < 1024 ? params.summaryIndex : 0;
        const part = summary[index];
        summary[index] = (typeof part === "string" ? part : asRecord(part)?.text ?? "") + params.delta;
        remember({ type: "reasoning", id, summary });
      }
    }
    return codexWorkDisplay([...items.values()], running && !!turnId,
      blocked ? ["waitingOnUserInput"] : [], sourceLocale);
  };
}

function hasMessageContent(item: Record<string, unknown>): boolean {
  const text = item.text ?? item.content;
  return item.hasContent === true || item.structuredOutput != null || (typeof text === "string" && text.trim().length > 0);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
