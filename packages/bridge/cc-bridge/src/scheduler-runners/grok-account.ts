import { membership, record, type Membership } from "./quota-membership.js";
import type { QuotaSnapshot, QuotaVendorRequest } from "./types.js";

type Subject = { userId: string; principalId: string; principalType: string; teamId?: string };
export type GrokLogin = { token?: string; error?: string; subject?: Subject; tier?: number };
type Evidence = Membership & Pick<QuotaSnapshot, "error" | "retryAfterMs">;

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,200}$/.test(value);
}

function tokenClaims(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return {};
  try { return record(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))); }
  catch { return {}; }
}

// Claims only correlate the selected CLI entry. The credits request must
// succeed with this same bearer before grokMembership uses any of them.
export function grokCredentials(entry: Record<string, unknown>, token: string, now: number): GrokLogin {
  if (entry.auth_mode == null && entry.oidc_issuer == null && token.split(".").length !== 3) return { token };
  const claims = tokenClaims(token);
  const { sub, principal_id, principal_type, team_id, exp, tier } = claims;
  if ((entry.auth_mode != null && entry.auth_mode !== "oidc") || claims.iss !== "https://auth.x.ai" ||
      !identifier(claims.client_id) || !identifier(sub) || !identifier(principal_id) ||
      !identifier(principal_type) || (team_id != null && !identifier(team_id)) ||
      typeof exp !== "number" || !Number.isSafeInteger(exp)) return { error: "quota_config_unreadable" };
  const expiresAt = entry.expires_at == null ? exp * 1000 :
    typeof entry.expires_at === "string" ? Date.parse(entry.expires_at) : NaN;
  if (!Number.isFinite(expiresAt)) return { error: "quota_config_unreadable" };
  if (exp * 1000 <= now || expiresAt <= now) return { error: "token_expired" };
  if (entry.user_id !== sub || (entry.oidc_issuer != null && entry.oidc_issuer !== claims.iss) ||
      (entry.oidc_client_id != null && entry.oidc_client_id !== claims.client_id) ||
      (entry.principal_id != null && entry.principal_id !== principal_id) ||
      (entry.principal_type != null && entry.principal_type !== principal_type) ||
      (entry.team_id != null && entry.team_id !== team_id)) return { error: "account_changed" };
  return {
    token, subject: { userId: sub, principalId: principal_id, principalType: principal_type, ...(team_id ? { teamId: team_id } : {}) },
    // Grok Build currently defines numeric codes 0 through 7 in
    // xai-grok-shell/src/agent/mvp_agent/mod.rs. Keep only known codes.
    ...(typeof tier === "number" && Number.isInteger(tier) && tier >= 0 && tier <= 7 ? { tier } : {}),
  };
}

function matchesSubject(subject: Subject, user: Record<string, unknown>): boolean {
  if (user.userId !== subject.userId ||
      (user.principalId != null && user.principalId !== subject.principalId) ||
      (user.principalType != null && user.principalType !== subject.principalType)) return false;
  // Personal tokens can contain a default team that /user leaves null.
  if (subject.principalType === "User") return user.teamId == null || user.teamId === subject.teamId;
  return !!subject.teamId && user.teamId === subject.teamId && user.principalId === subject.principalId;
}

// Use the provider's explicit label. A numeric JWT tier may predate a
// subscription change or a product rename and is not a current plan name.
const plans = new Set([
  "Free", "SuperGrok", "SuperGrokPro", "SuperGrokPlus", "SuperGrokLite", "SuperGrokHeavy",
  "SuperGrok Pro", "SuperGrok Plus", "SuperGrok Lite", "SuperGrok Heavy",
  "XBasic", "XPremium", "XPremiumPlus", "X Basic", "X Premium", "X Premium+",
]);

export async function grokMembership(login: GrokLogin, payload: unknown, request: QuotaVendorRequest): Promise<Evidence> {
  const root = record(payload), config = record(root.config ?? root);
  const info: Membership = { ...membership(root), ...membership(config) };
  if (typeof config.isUnifiedBillingUser === "boolean") info.billingModel = config.isUnifiedBillingUser ? "unified" : "legacy";
  if (!login.subject || !login.token) return info;

  // xai-org/grok-build, xai-grok-shell/src/agent/subscription_check.rs
  // uses this read-only lookup. Only a non-Free tier confirms active access.
  const result = await request("grok", "https://cli-chat-proxy.grok.com/v1/user?include=subscription", {
    headers: { Authorization: "Bearer " + login.token, Accept: "application/json", "User-Agent": "grok-cli", "X-XAI-Token-Auth": "xai-grok-cli" },
  });
  if (login.tier !== undefined) info.planTier = login.tier;
  if (!result.ok) {
    if (result.error === "http_401" || result.error === "http_403") return { error: result.error };
    const limited = result.error === "http_429";
    const delay = result.retryAfterMs ?? (limited ? 300_000 : undefined);
    return { ...info, identitySource: "cache", subscriptionIssue: limited ? "rate_limited" : "unavailable",
      ...(delay ? { retryAfterMs: delay } : {}) };
  }

  const user = record(result.body);
  if (user.userId == null && user.principalId == null && user.principalType == null && user.teamId == null) {
    return { ...info, identitySource: "cache", subscriptionIssue: "not_reported" };
  }
  if (!matchesSubject(login.subject, user)) return { error: "account_changed" };
  info.identitySource = "provider";
  const tier = user.subscriptionTier;
  if (typeof tier === "string" && plans.has(tier)) {
    info.plan = tier;
    info.planSource = "account";
    if (tier !== "Free") info.subscriptionStatus ??= "active";
  } else if (!info.plan) info.subscriptionIssue = "not_reported";
  return info;
}
