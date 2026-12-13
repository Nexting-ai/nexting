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
  const plan = planLabel(input.plan);
  if (plan) {
    out.plan = plan;
    if (input.planSource && ["account", "session", "cache"].includes(input.planSource)) out.planSource = input.planSource;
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
  const { plan, planSource, subscriptionStatus, purchaseChannel, autoRenew, renewsAt, usageSource, ...rest } = input;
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
