/** Native rollout delivery/terminal evidence, never assistant prose or an idle heuristic.
 * Called only for newly appended lines; attaching to history must not call it.
 * Cloud still requires an explicitly registered user intent for this native turn.
 */
export function codexNotificationTerminals(lines: string[]): Record<string, unknown>[] {
  return lines.flatMap<Record<string, unknown>>(line => {
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
    return codexNotificationRow(row);
  });
}

export function codexNotificationRow(row: Record<string, unknown>): Record<string, unknown>[] {
  if (!row || row.type !== "event_msg" || typeof row.timestamp !== "string") return [];
  const payload = row.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload.turn_id !== "string" || !payload.turn_id) return [];
  const occurredAt = Date.parse(row.timestamp);
  if (!Number.isFinite(occurredAt)) return [];
  const item = payload.item as Record<string, unknown> | undefined;
  if (payload.type === "item_completed" && item?.type === "UserMessage" && typeof item.client_id === "string" && item.client_id) {
    // Codex persists the caller's clientUserMessageId with the native turn.
    // This is exact request evidence even if the RPC response arrives late.
    return [
      { type: "cc_event", kind: "send_receipt", payload: { requestId: item.client_id, ok: true, turnId: payload.turn_id } },
      { type: "cc_event", kind: "term_turn", payload: { requestId: item.client_id, running: true, turnId: payload.turn_id, occurredAt } },
    ];
  }
  const outcome = payload.type === "task_complete"
    ? (payload.error ? "failed" : "completed")
    : payload.type === "turn_aborted" ? "cancelled" : null;
  if (!outcome) return [];
  return [{ type: "cc_event", kind: "term_turn", payload: {
    running: false, turnId: payload.turn_id, outcome, occurredAt,
  } }];
}
