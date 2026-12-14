import type { QuotaSnapshot } from "./types.js";

export type Membership = Pick<QuotaSnapshot,
  "subscriptionIssue" | "identitySource" | "billingModel" | "planTier" | "plan" | "planSource" | "subscriptionStatus" | "renewsAt" | "autoRenew" | "purchaseChannel"
>;

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function known<T extends string>(value: unknown, table: Record<string, T>): T | undefined {
  if (typeof value !== "string") return;
  const key = value.trim().toLowerCase().replace(/[ -]+/g, "_");
  if (Object.hasOwn(table, key)) return table[key];
}

// Only present known product names. Provider payloads and local account caches
// can contain email addresses, account IDs and arbitrary strings in other fields.
const plans = {
  free: "Free", basic: "Basic", hobby: "Hobby", trial: "Trial", plus: "Plus", go: "Go", pro: "Pro",
  promax: "Pro Max", pro_max: "Pro Max", unified_ultra: "Ultra",
  pro_plus: "Pro+", "pro+": "Pro+", ultra: "Ultra", max: "Max", max_5x: "Max 5x", max_20x: "Max 20x",
  team: "Team", teams: "Teams", business: "Business", enterprise: "Enterprise", edu: "Edu",
  supergrok: "SuperGrok", supergrok_heavy: "SuperGrok Heavy", super_grok: "SuperGrok",
  super_grok_heavy: "SuperGrok Heavy", premium: "Premium", "premium+": "Premium+", premium_plus: "Premium+",
};

function instant(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const date = value.slice(0, 10);
    const day = Date.parse(date + "T00:00:00Z");
    if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof value !== "number" && typeof value !== "string") return;
  if (/^\d{10}$/.test(String(value))) return Number(value) * 1000;
  if (/^\d{13}$/.test(String(value))) return Number(value);
}

// Neither an OAuth expiry nor a quota reset/billing-cycle end proves renewal.
// Do not infer a store, renewal, or subscription state from the plan name.
export function membership(payload: unknown, source: Membership["planSource"] = "account"): Membership {
  const data = record(payload), sub = record(data.subscription);
  const tier = data.rateLimitTier;
  let plan = known(data.plan_type ?? data.planType ?? data.subscriptionType ?? data.membershipType ??
    data.membership_type ?? sub.plan ?? data.plan, plans);
  if (plan === "Max" && typeof tier === "string") {
    if (/(?:^|_)20x$/i.test(tier)) plan = "Max 20x";
    else if (/(?:^|_)5x$/i.test(tier)) plan = "Max 5x";
  }
  const status = known(data.subscriptionStatus ?? data.subscription_status ?? data.stripeSubscriptionStatus ?? sub.status, {
    active: "active", trialing: "trialing", past_due: "past_due", expired: "expired", canceled: "canceled", cancelled: "canceled",
  } as const);
  const channel = known(data.purchaseChannel ?? data.purchase_channel ?? sub.purchaseChannel ?? sub.purchase_channel, {
    web: "web", apple: "apple", app_store: "apple", google: "google", google_play: "google", organization: "organization",
  } as const);
  const renewsAt = instant(data.renewsAt ?? data.renews_at ?? sub.renewsAt ?? sub.renews_at);
  const autoRenew = data.autoRenew ?? data.auto_renew ?? sub.autoRenew ?? sub.auto_renew;
  const result: Membership = {};
  if (plan) result.plan = plan;
  if (status) result.subscriptionStatus = status;
  if (channel) result.purchaseChannel = channel;
  if (typeof autoRenew === "boolean") result.autoRenew = autoRenew;
  if (renewsAt && autoRenew !== false && status !== "expired" && status !== "canceled") result.renewsAt = renewsAt;
  if (plan) result.planSource = source;
  return result;
}
