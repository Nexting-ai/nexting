import type { AccountEvidence, QuotaSnapshot } from "./types.js";

// Do not accept account names, e-mail addresses, URLs or identifiers as plan labels.
export function planLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const label = raw.trim();
  if (/^[\p{L}\d][\p{L}\d +_.()–-]{0,47}$/u.test(label) &&
      !/^(?:bearer |sk[-_]|eyJ)|[a-z0-9]{24}|[a-f0-9]{16}|[a-f0-9]{8}-[a-f0-9]{4}-/i.test(label)) return label;
}

/** Only project the fields a source actually reported. Dates are UTC epoch milliseconds. */
export function accountEvidence(input?: AccountEvidence): AccountEvidence {
  if (!input) return {};
  const out: AccountEvidence = {};
  const { identitySource, billingModel, planTier, subscriptionIssue } = input;
  if (subscriptionIssue && ["rate_limited", "unavailable", "not_reported"].includes(subscriptionIssue)) {
    out.subscriptionIssue = subscriptionIssue;
  }
  if (identitySource && ["provider", "cli", "cache"].includes(identitySource)) out.identitySource = identitySource;
  if (billingModel && ["unified", "legacy", "prepaid"].includes(billingModel)) out.billingModel = billingModel;
  if (typeof planTier === "number" && Number.isSafeInteger(planTier) && planTier >= 0 && planTier <= 65535) {
    out.planTier = planTier;
  }
  const plan = planLabel(input.plan);
  if (plan) {
    out.plan = plan;
    if (input.planSource && ["account", "session", "cache", "cli"].includes(input.planSource)) out.planSource = input.planSource;
  }
  const state = input.subscriptionStatus;
  if (state && ["active", "past_due", "canceled", "expired", "trialing"].includes(state)) out.subscriptionStatus = state;
  const channel = input.purchaseChannel;
  if (channel && ["apple", "web", "google", "organization"].includes(channel)) out.purchaseChannel = channel;
  if (typeof input.autoRenew === "boolean") out.autoRenew = input.autoRenew;
  const at = input.renewsAt;
  if (at && input.autoRenew !== false && state !== "expired" && state !== "canceled" && Number.isSafeInteger(at) && at >= 946684800000 && at < 4102444800000) out.renewsAt = at;
  return out;
}

export function cleanReading(input: QuotaSnapshot, anonymous: boolean): QuotaSnapshot {
  const { identitySource, planTier, billingModel, subscriptionIssue, plan, planSource, subscriptionStatus, purchaseChannel, autoRenew, renewsAt, usageSource, ...rest } = input;
  const result = anonymous ? rest : { ...rest, ...accountEvidence(input) };
  return usageSource && ["provider", "event", "session", "cli"].includes(usageSource) ? { ...result, usageSource } : result;
}

const SETUP = new Set([
  "free_tier_no_quota", "provider_quota_unknown", "quota_unsupported", "local_model_no_quota",
  "vendor_reports_no_quota", "no_active_provider", "unresolved_credential", "account_ambiguous",
]);

export function setupRequired(reason?: string): boolean {
  return !!reason && SETUP.has(reason);
}

export const ACCOUNT_STATES = [
  "identified", "credential_only", "signed_out", "login_expired", "unverified", "ambiguous", "local", "not_checked",
] as const;
export const SUBSCRIPTION_STATES = [
  "plan_known", "tier_only", "status_only", "billing_only", "unknown", "not_applicable", "not_checked",
] as const;

export type AccountView = {
  accountState?: typeof ACCOUNT_STATES[number];
  accountRef?: string;
  subscriptionState?: typeof SUBSCRIPTION_STATES[number];
};

/** Account, membership and usage are independent. A balance alone proves neither
 * a personal identity nor a recurring plan. */
export function accountView(info: AccountEvidence, checked: boolean, error: string | undefined,
  hasCredential: boolean, hasBalance: boolean): Required<Omit<AccountView, "accountRef">> {
  if (!checked && !error) return { accountState: "not_checked", subscriptionState: "not_checked" };
  if (error === "local_model_no_quota") return { accountState: "local", subscriptionState: "not_applicable" };
  const accountState = error === "account_ambiguous" ? "ambiguous"
    : error === "no_credentials" ? "signed_out"
    : error === "token_expired" || error === "login_expired" || error === "http_401" ? "login_expired"
    : hasCredential ? info.identitySource ? "identified" : "credential_only" : "unverified";
  const subscriptionState = info.plan ? "plan_known" : info.planTier != null ? "tier_only"
    : info.subscriptionStatus ? "status_only"
    : info.billingModel || hasBalance || info.purchaseChannel || info.autoRenew != null || info.renewsAt ? "billing_only"
    : "unknown";
  return { accountState, subscriptionState };
}
