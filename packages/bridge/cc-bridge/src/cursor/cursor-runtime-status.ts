export type CursorCatalogStatus = "running" | "pending" | "idle";

export type CursorRuntimeStatusInput = {
  current: CursorCatalogStatus;
  eventKind: string;
  eventState?: string;
  openControlCount: number;
  prompting: boolean;
};

/** Project official ACP events onto the existing Cursor catalog status. */
export function nextCursorCatalogStatus(
  input: CursorRuntimeStatusInput,
): CursorCatalogStatus {
  const kind = input.eventKind;
  const state = input.eventState;
  if (kind === "permission" || kind === "question" || kind === "plan") {
    return "pending";
  }
  if (kind === "activity") {
    if (state === "working") return "running";
    if (state === "needs_input") return "pending";
    if (input.openControlCount > 0) return "pending";
    return input.prompting ? "running" : "idle";
  }
  if (kind === "delivery" || kind === "cancel_result") {
    if (kind === "delivery" && ["queued", "handedOff", "acceptedByACP"].includes(state ?? "")) return input.openControlCount > 0 ? "pending" : "running";
    if (kind === "delivery" && state === "unknown") return "pending";
    return input.openControlCount > 0 ? "pending" : "idle";
  }
  if (kind === "control_receipt") {
    if (input.openControlCount > 0) return "pending";
    return input.prompting ? "running" : "idle";
  }
  if (kind === "prompt" || kind === "create_turn_receipt") {
    return input.openControlCount > 0 ? "pending" : "running";
  }
  return input.current;
}

export function applyOpenControls(
  open: Set<string>,
  eventKind: string,
  requestId: string,
): Set<string> {
  const next = new Set(open);
  if (
    (eventKind === "permission" ||
      eventKind === "question" ||
      eventKind === "plan") &&
    requestId
  ) {
    next.add(requestId);
  }
  if (eventKind === "control_receipt" && requestId) next.delete(requestId);
  return next;
}

export function promptingAfterEvent(
  prompting: boolean,
  eventKind: string,
  eventState?: string,
): boolean {
  if (eventKind === "prompt" || eventKind === "create_turn_receipt") return true;
  if (eventKind === "delivery" && ["queued", "handedOff", "acceptedByACP"].includes(eventState ?? "")) return true;
  if (eventKind === "delivery" || eventKind === "cancel_result") return false;
  return prompting;
}
