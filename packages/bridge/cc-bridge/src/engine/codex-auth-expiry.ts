/**
 * Codex credential-death detection: a turn can die at
 * birth because OpenAI revoked the account's refresh token — the app-server
 * reports HTTP 401 `token_revoked` during MCP startup and the rollout's
 * `task_complete` carries "refresh token was revoked … log in again". Neither
 * is a transient stream hiccup: every retry fails the same way until the user
 * re-logs-in. The adapter turns these two pieces of evidence into ONE
 * `auth_expired` frame so Cloud ends mac_agent_wait immediately and the phone
 * shows 「Codex 账号登录已失效 · 重新登录」 instead of a mystery timeout.
 *
 * Patterns stay tight on purpose: a loose matcher (bare "401", "token",
 * "refresh") would brand a network blip as an account problem and send the
 * user through a needless re-login.
 */

const AUTH_EXPIRY_PATTERNS: readonly RegExp[] = [
  /token_revoked/i,
  /invalidated oauth token/i,
  /refresh token was revoked/i,
  /refresh token has been revoked/i,
  /could not be refreshed because/i,
  /log out and log in again/i,
  // Long-lived app-server keeps a ChatGPT credential the workspace router
  // rejects. A bare "401" stays a network blip; this sentence does not.
  /workspace routing discovery unauthorized/i,
];

/** True when free-form engine/MCP error text is credential-death evidence. */
export function isCodexAuthExpiryText(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return AUTH_EXPIRY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Extract auth-expiry evidence from a turn/completed | turn/failed params
 * object. The app-server schema has drifted across versions, so check the
 * known homes of the error text instead of one pinned field.
 */
export function codexAuthExpiryFromTurn(params: unknown, markerOnly = false): string | null {
  if (!params || typeof params !== "object") return null;
  const record = params as Record<string, unknown>;
  const turn = (record.turn ?? record) as Record<string, unknown>;
  const candidates: unknown[] = [
    turn.error,
    (turn.error as Record<string, unknown> | undefined)?.message,
    turn.message,
    record.error,
    (record.error as Record<string, unknown> | undefined)?.message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    for (const pattern of AUTH_EXPIRY_PATTERNS) {
      const match = pattern.exec(candidate);
      if (match) return markerOnly ? match[0] : candidate;
    }
  }
  return null;
}
