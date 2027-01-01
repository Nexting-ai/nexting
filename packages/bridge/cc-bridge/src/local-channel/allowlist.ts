const ALLOWED = new Set([
  "cc_send", "cc_create_turn", "cc_term_start", "cc_term_input", "cc_interrupt",
  "cc_term_prompt_answer", "cc_answer", "cc_deny", "cc_watch",
]);
// cc_unwatch is excluded: watch state is shared with the phone, so a local
// unwatch would tear down the phone's follower (slice 2 adds per-client
// refcounting).

const MODE_SUFFIX = /mode$/i;

export function sanitizeLocalCommand(
  msg: unknown,
): { ok: true; msg: Record<string, unknown> } | { ok: false; error: "invalid" | "not_allowed" } {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { ok: false, error: "invalid" };
  const record = msg as Record<string, unknown>;
  if (typeof record.type !== "string") return { ok: false, error: "invalid" };
  if (!ALLOWED.has(record.type)) return { ok: false, error: "not_allowed" };
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!MODE_SUFFIX.test(key)) {
      cleaned[key] = value;
    }
  }
  // Clients never choose a mode, but a missing mode is the most permissive
  // in this codebase (Codex: never + danger-full-access). Set the safe one:
  // Codex asks on request inside the workspace sandbox. CC cc_term_start is
  // resolved by the bridge from localOrigin.
  if (cleaned.type === "cc_create_turn" || cleaned.type === "cc_send") cleaned.approvalMode = "on-request";
  cleaned.localOrigin = "nexting-shell";
  return { ok: true, msg: cleaned };
}
