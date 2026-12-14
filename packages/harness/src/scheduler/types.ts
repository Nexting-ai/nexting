import type { BillingRoute } from "../byok.js";

export { ENGINE_NAME, isSchedulerEngine, ROSTER, SCHEDULER_ENGINES, type Prefs, type SchedulerEngineId } from "../portable/engines.js";
import { isSchedulerEngine, SCHEDULER_ENGINES, type Prefs, type SchedulerEngineId } from "../portable/engines.js";
export const tracksSessionUsage = (engine: unknown): boolean =>
  engine === "kimi" || engine === "pi" || engine === "opencode" || engine === "dsh";
export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number };
export type RunUsage = { usage?: Usage | null; nativeSessionId?: string | null; usageIncomplete?: true };
export type StepRunOptions = { engine: SchedulerEngineId; prompt: string; cwd: string; model?: string; billing?: BillingRoute; readOnly?: boolean; direct?: boolean; scope?: string[]; scratchDir?: string; execution?: { workId: string; stepId: string } };
export type StepRunEvent =
  | { kind: "text"; text: string } | { kind: "tool"; text: string }
  | { kind: "usage_started"; nativeSessionId: string }
  | { kind: "quota"; windows: { id: string; usedPercent: number | null; resetsAt: number | null; rejected: boolean }[] }
  | (RunUsage & (
      | { kind: "done"; text: string; usage: Usage | null; costUsd: number | null }
      | { kind: "limit"; text: string; until: number | null }
      | { kind: "error"; text: string }
      | { kind: "down"; text: string }
      | { kind: "flaky"; text: string }
    ));
export type StepRunHandle = { done: Promise<StepRunEvent>; stop: () => void };
export type StepRunner = (options: StepRunOptions, onEvent: (event: StepRunEvent) => void) => StepRunHandle;
export type QuotaSourceMode = "subscription" | "byok" | "unknown";
export type QuotaWindow = { displayOnly?: boolean; id: string; label: string; usedPercent: number | null; resetsAt: number | null; lengthMinutes: number };
export type QuotaBalance = { currency: string; amount: string };
/** Optional evidence from one account. A usage reset is never a renewal date. */
export type AccountEvidence = {
  plan?: string;
  planSource?: "account" | "cache" | "session" | "cli";
  /** An account subject corroborated by the current login. A token alone does not qualify. */
  identitySource?: "provider" | "cli" | "cache";
  /** Provider-specific tier code. A numeric tier is not a product name. */
  planTier?: number;
  subscriptionIssue?: "rate_limited" | "unavailable" | "not_reported";
  billingModel?: "unified" | "legacy" | "prepaid";
  subscriptionStatus?: "active" | "trialing" | "past_due" | "expired" | "canceled";
  renewsAt?: number;
  autoRenew?: boolean;
  purchaseChannel?: "web" | "apple" | "google" | "organization";
};
export type QuotaSnapshot = AccountEvidence & {
  usageSource?: "provider" | "cli" | "session" | "event";
  /** A native CLI can use its own API key. sourceMode alone does not identify a managed account. */
  nativeAccount?: true;
  engine: SchedulerEngineId; windows: QuotaWindow[]; balances?: QuotaBalance[];
  provider?: string; sourceMode?: QuotaSourceMode;
  /** An opaque fingerprint, null for no verifiable account, or omitted by legacy readers. */
  accountScope?: string | null;
  sourceAt: number | null; observedAt: number; error?: string; retryAfterMs?: number;
};
export type QuotaSource = ((request?: { fresh?: boolean }) => Promise<QuotaSnapshot>) & {
  /** No durable identity. A value may only live until the next failed check or restart. */
  sessionOnly?: true;
  /** Resolve the local account without querying the provider. */
  identifyAccount?: () => Promise<string | null>;
  /** A configured default may differ from the model selected by an individual work order. */
  displayOnly?: true;
};
export const DEFAULT_PREFS: Prefs = { order: [...SCHEDULER_ENGINES], off: [] };
export function normalizePrefs(p: Partial<Prefs> | undefined): Prefs {
  const order = [...new Set((p?.order ?? []).filter(isSchedulerEngine))];
  for (const id of SCHEDULER_ENGINES) if (!order.includes(id)) order.push(id);
  return { order, off: [...new Set((p?.off ?? []).filter(isSchedulerEngine))] };
}
export type StepKind = "plan" | "research" | "code" | "write" | "review" | "test" | "external";
export type StepSize = "S" | "M" | "L";
export type Mode = "dryrun" | "confirm" | "auto";
export type WorkOrder = { goal: string; deliverable: string; done: string[]; scope: string[]; askWhen: string[] };
