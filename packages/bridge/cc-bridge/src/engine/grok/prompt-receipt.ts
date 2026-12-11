/** ACP accepted the prompt. Billing / model errors are turn errors, not misses. */
export function grokPromptEventAccepts(kind: string): boolean {
  return (
    kind === "user" ||
    kind === "thought" ||
    kind === "text" ||
    kind === "tool_call" ||
    kind === "activity_status" ||
    kind === "error"
  );
}

export function grokPromptLooksUnloaded(error: string): boolean {
  const raw = error.toLowerCase();
  return (
    raw.includes("not found") ||
    raw.includes("unknown session") ||
    raw.includes("not loaded") ||
    raw.includes("no such session") ||
    raw.includes("session does not exist")
  );
}

export function grokPromptLooksTurnError(error: string): boolean {
  const raw = error.toLowerCase();
  return (
    raw.includes("402") ||
    raw.includes("payment required") ||
    raw.includes("balance exhausted") ||
    raw.includes("quota") ||
    raw.includes("rate limit") ||
    raw.includes("usage balance")
  );
}

export type GrokPromptReceipt =
  | { ok: true; turnError?: string }
  | { ok: false; error: string };

export function grokPromptReceipt(input: {
  accepted: boolean;
  error?: string;
}): GrokPromptReceipt {
  if (!input.error) return { ok: true };
  if (input.accepted || grokPromptLooksTurnError(input.error)) {
    return { ok: true, turnError: input.error };
  }
  return { ok: false, error: input.error };
}
