import { RequestError } from "@agentclientprotocol/sdk";

/**
 * The Cursor CLI answered `session/prompt` with a JSON-RPC error: the turn is
 * over and the CLI said why. That is a verdict, not an ambiguous handoff — the
 * phone must show the reason and let the user send again,
 * and later messages in the session must not stay blocked.
 *
 * Only a real error response from the CLI qualifies. A closed connection, a
 * local timeout or a malformed response stays `unknown` and is never replayed.
 */
export type CursorPromptVerdict =
  | { kind: "refused"; code: CursorPromptRefusalCode }
  | { kind: "cancelled" };

export const CURSOR_PROMPT_REFUSAL_CODES = [
  "cursor_prompt_login_required",
  "cursor_prompt_rate_limited",
  "cursor_prompt_usage_limit",
  "cursor_prompt_model_unavailable",
  "cursor_prompt_engine_error",
] as const;
export type CursorPromptRefusalCode = (typeof CURSOR_PROMPT_REFUSAL_CODES)[number];

function detailText(error: RequestError): string {
  let data = "";
  try {
    data = error.data === undefined ? "" : JSON.stringify(error.data);
  } catch {
    data = "";
  }
  return `${error.message} ${data}`.toLowerCase();
}

export function classifyCursorPromptError(error: unknown): CursorPromptVerdict | null {
  if (!(error instanceof RequestError)) return null;
  // Parse error / invalid response: the CLI's answer was not understood.
  if (error.code === -32700 || error.code === -32600) return null;
  if (error.code === -32800) return { kind: "cancelled" };
  const text = detailText(error);
  // Classify by the CLI's words, not the code: -32000 is both ACP's
  // "Authentication required" and the generic JSON-RPC server-error code.
  // Limits first, so "rate limit ... sign in to raise it" is not a login.
  if (/rate.?limit|too many requests|\b429\b|throttl/.test(text))
    return { kind: "refused", code: "cursor_prompt_rate_limited" };
  if (/quota|usage limit|out of credits|insufficient credits|billing|subscription|upgrade your plan|plan limit|\b402\b/.test(text))
    return { kind: "refused", code: "cursor_prompt_usage_limit" };
  if (/\bauth(entication|orization)?\b|log ?in|sign ?in|unauthori[sz]ed|credential|token (has )?(expired|invalid|revoked)|\b401\b/.test(text))
    return { kind: "refused", code: "cursor_prompt_login_required" };
  if (/\bmodel\b/.test(text) && /not (found|available|supported)|unavailable|unsupported|invalid|unknown|no longer/.test(text))
    return { kind: "refused", code: "cursor_prompt_model_unavailable" };
  return { kind: "refused", code: "cursor_prompt_engine_error" };
}
