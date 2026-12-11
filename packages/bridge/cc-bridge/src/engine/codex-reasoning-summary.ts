/**
 * Official Codex reasoning.summary → phone rows.
 *
 * Source: app-server ThreadItem.type="reasoning" (codex 0.147 schema) and
 * rollout response_item.reasoning.summary[].text. Never invent copy. Never
 * surface content / encrypted_content (chain-of-thought).
 */

export type OfficialReasoningSummary = {
  itemId: string;
  summaryIndex: number;
  text: string;
};

export function officialReasoningSummaries(
  item: Record<string, unknown> | null | undefined,
): OfficialReasoningSummary[] {
  if (!item || item.type !== "reasoning") return [];
  const itemId = typeof item.id === "string" && item.id.trim() ? item.id : "";
  const raw = item.summary;
  if (!Array.isArray(raw)) return [];
  const out: OfficialReasoningSummary[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const part = raw[i];
    let text = "";
    if (typeof part === "string") text = part;
    else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      text = (part as { text: string }).text;
    }
    const trimmed = text.trim();
    if (!trimmed) continue;
    out.push({
      itemId: itemId || `reasoning:${i}`,
      summaryIndex: i,
      text: trimmed,
    });
  }
  return out;
}

export function reasoningSummaryKey(
  itemId: string,
  summaryIndex: number,
): string {
  return `${itemId}:${summaryIndex}`;
}

/** Official Confirming is one live sentence that replaces in place. */
export function currentConfirming(
  summaries: OfficialReasoningSummary[],
): OfficialReasoningSummary | undefined {
  if (summaries.length === 0) return undefined;
  return summaries[summaries.length - 1];
}

export function reasoningSummaryFrame(
  summary: OfficialReasoningSummary,
  streaming: boolean,
): {
  type: "event";
  kind: "reasoning_summary";
  payload: {
    id: string;
    summaryIndex: number;
    text: string;
    streaming: boolean;
  };
} {
  return {
    type: "event",
    kind: "reasoning_summary",
    payload: {
      id: summary.itemId,
      summaryIndex: summary.summaryIndex,
      text: summary.text,
      streaming,
    },
  };
}

export function reasoningSummaryEntry(
  summary: OfficialReasoningSummary,
  timestamp?: string | null,
): {
  kind: "reasoning_summary";
  uuid: string;
  text: string;
  timestamp?: string | null;
} {
  return {
    kind: "reasoning_summary",
    uuid: reasoningSummaryKey(summary.itemId, summary.summaryIndex),
    text: summary.text,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}
