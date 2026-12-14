import type { BillingRoute } from "../scheduler/index.js";
import type { ByokRunner, ManagedByokLaunch } from "./managed-byok.js";
import type { ToolApproval } from "./tool-approval.js";
import type { spawn } from "node:child_process";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { CliContext, CliEngine, CliResolution } from "../cli-paths.js";
import type { EgressEngine, EgressProbeDeps, EngineEgress, EngineEgressPolicy } from "../engine-egress.js";

export const SCHEDULER_ENGINES = [
  "cc", "codex", "cursor", "grok",
  "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity",
] as const;
export type SchedulerEngineId = typeof SCHEDULER_ENGINES[number];
export type NativeStreamEngineId = "cc" | "codex" | "cursor" | "grok";
export type AcpStepEngineId = Exclude<SchedulerEngineId, NativeStreamEngineId>;
export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number };
type RunUsage = { usage?: Usage | null; nativeSessionId?: string | null; usageIncomplete?: true };
/** Preserve known counts without interpreting an absent or zero-only receipt as a free call. */
export function reportedUsage(input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown) {
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const usage = { input: count(input) ?? 0, output: count(output) ?? 0, cacheRead: count(cacheRead) ?? 0, cacheWrite: count(cacheWrite) ?? 0 };
  if (!Object.values(usage).some(n => n > 0)) return { usage: null };
  const partial = count(input) === undefined || count(output) === undefined ||
    [cacheRead, cacheWrite].some(v => v != null && count(v) === undefined);
  return { usage, ...(partial ? { usageIncomplete: true as const } : {}) };
}

export type StepRunResult = RunUsage & (
  | { kind: "done"; text: string; usage: Usage | null; costUsd: number | null }
  | { kind: "limit"; text: string; until: number | null }
  | { kind: "error"; text: string }
  | { kind: "down"; text: string }
  | { kind: "flaky"; text: string }
);
export type StepRunOptions = {
  engine: SchedulerEngineId;
  prompt: string;
  cwd: string;
  model?: string;
  billing?: BillingRoute;
  readOnly?: boolean;
  direct?: boolean;
  scope?: string[];
  scratchDir?: string;
};
export type StepRunEvent =
  | { kind: "text"; text: string }
  | { kind: "tool"; text: string }
  | { kind: "usage_started"; nativeSessionId: string }
  | { kind: "quota"; windows: { id: string; usedPercent: number | null; resetsAt: number | null; rejected: boolean }[] }
  | StepRunResult;
export type StepRunHandle = { done: Promise<StepRunEvent>; stop: () => void };
export type StepRunner = (options: StepRunOptions, onEvent: (event: StepRunEvent) => void) => StepRunHandle;

export type QuotaSourceMode = "subscription" | "byok" | "unknown";
export type DispatchQuotaEngine = "pi" | "opencode";
export type QuotaModel = { provider: string; model: string; openCodeDatabase?: string };
export type DispatchQuotaContext = { cwd: string; models?: readonly QuotaModel[] };
export const isDispatchQuotaEngine = (engine: unknown): engine is DispatchQuotaEngine => engine === "pi" || engine === "opencode";

export function quotaModel(provider: unknown, model: unknown, database?: unknown): QuotaModel | undefined {
  const valid = (value: unknown): value is string =>
    typeof value === "string" && /^[a-zA-Z0-9@][a-zA-Z0-9._:/@+~-]{0,191}$/.test(value);
  if (!valid(provider) || !valid(model)) return undefined;
  const openCodeDatabase = typeof database === "string" && /^opencode-[a-zA-Z0-9._-]+\.db$/.test(database) ? database : undefined;
  return { provider, model, ...(openCodeDatabase ? { openCodeDatabase } : {}) };
}

export type QuotaWindow = { displayOnly?: boolean; id: string; label: string; usedPercent: number | null; resetsAt: number | null; lengthMinutes: number };
export type QuotaBalance = { currency: string; amount: string };
export type QuotaSnapshot = {
  /** A native CLI can use its own API key. sourceMode alone does not identify a managed account. */
  nativeAccount?: true;
  engine: SchedulerEngineId;
  windows: QuotaWindow[];
  balances?: QuotaBalance[];
  provider?: string;
  accountScope?: string | null;
  plan?: string;
  planSource?: "account" | "cache" | "session" | "cli";
  /** An account subject corroborated by the current login. A token alone does not qualify. */
  identitySource?: "provider" | "cli" | "cache";
  /** Provider-specific tier code. A numeric tier is not a product name. */
  planTier?: number;
  subscriptionIssue?: "rate_limited" | "unavailable" | "not_reported";
  billingModel?: "unified" | "legacy" | "prepaid";
  usageSource?: "provider" | "cli" | "session" | "event";
  subscriptionStatus?: "active" | "trialing" | "past_due" | "expired" | "canceled";
  renewsAt?: number;
  autoRenew?: boolean;
  purchaseChannel?: "web" | "apple" | "google" | "organization";
  sourceMode?: QuotaSourceMode;
  sourceAt: number | null;
  observedAt: number;
  error?: string;
  retryAfterMs?: number;
};
export type QuotaVendorRequest = (
  engine: EgressEngine | undefined,
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<
  | { ok: false; error: string; retryAfterMs?: number }
  | { ok: true; body: unknown; headers: Pick<Headers, "get"> }
>;
export type QuotaSource = ((options?: { fresh?: boolean }) => Promise<QuotaSnapshot>) & {
  sessionOnly?: true;
  identifyAccount?: () => Promise<string | null>;
  displayOnly?: true;
};

export type AcpPermissionContext = { engine: SchedulerEngineId; cwd: string; readOnly: boolean; scope?: string[]; platform?: NodeJS.Platform };
export type StepRunnerDeps = {
  byok?: ByokRunner;
  managedByok?: ManagedByokLaunch;
  requestToolApproval?: (request: ToolApproval, signal: AbortSignal) => Promise<boolean>;
  spawnImpl?: typeof spawn;
  resolveCliImpl?: (engine: CliEngine, ctx?: CliContext) => CliResolution;
  probeEgressImpl?: (engine: EgressEngine, policy: EngineEgressPolicy, deps?: EgressProbeDeps) => EngineEgress;
  cliContext?: CliContext;
  env?: NodeJS.ProcessEnv;
  observeQuotaModels?: (models: readonly QuotaModel[]) => void;
  egressPolicy?: Partial<Record<EgressEngine, EngineEgressPolicy>>;
  egressDeps?: EgressProbeDeps;
  allowReadOnlyAcp?: boolean;
  platform?: NodeJS.Platform;
  allowedScratchRoot?: string;
  allowedRoots?: readonly string[];
  readCodexConfigImpl?: (cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<unknown>;
  acpPermissionPolicy?: (params: RequestPermissionRequest, context: AcpPermissionContext) => RequestPermissionResponse | Promise<RequestPermissionResponse>;
};
