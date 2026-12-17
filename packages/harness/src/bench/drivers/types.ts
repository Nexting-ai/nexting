import type { DispatchAction } from "../../dispatch.js";
import type { SchedulerEngineId, Usage } from "../../scheduler/types.js";
import type { BenchBriefResult } from "../runner.js";
import type { BenchMode } from "../tasks.js";

export type RealBenchEngineId = SchedulerEngineId;

export type RealEngineTransport = "native-cli" | "acp";

export type RealEngineCapabilities = Readonly<{
  transport: RealEngineTransport;
  /** Whether the engine supports native multi-turn session resume. */
  supportsResume: boolean;
  /** Whether the driver isolates config/sessions per fresh task and per next run. */
  supportsIsolatedHome: boolean;
  /**
   * Whether the driver provides independent post-turn native transcript/rollout usage reconciliation
   * for Red Line 5. When false, vendor usage is left undefined (honestly unchecked, never fabricated).
   */
  supportsNativeUsageAudit: boolean;
  /** Whether the driver forwards a requested model override to the engine. */
  supportsModelSelection: boolean;
}>;

export type DriverIsolationContext = {
  mode: BenchMode;
  taskId: string;
  sourceDir: string;
  env: NodeJS.ProcessEnv;
};

export type DriverIsolatedEnv = {
  dir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
};

export type DriverDeliveryAck =
  | { status: "delivered"; sessionId: string; sessionFile?: string; resumable?: boolean }
  | { status: "target_unavailable"; detail: string }
  | { status: "delivery_uncertain"; detail: string };

export type DriverTurnOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  assistantText: string;
  /** Whether the engine produced a non-empty final assistant reply (never stores reply text in artifacts). */
  hasReply: boolean;
  usage: Usage | null;
  /** True when reported stream usage is thread-cumulative across resumed turns (e.g. Codex). */
  usageIsCumulative?: boolean;
  sessionId: string | null;
  model?: string;
  stderr: string;
  waitingUser: boolean;
  errorDetail: string | null;
  sessionFile?: string;
};

export type DriverTurnHandle = {
  /** Resolves when the engine acknowledges session delivery or fails before acknowledgement. */
  delivered: Promise<DriverDeliveryAck>;
  /** Resolves when the turn finishes, errors, or times out. */
  done: Promise<DriverTurnOutcome>;
  /** Best-effort termination of the child process (and its process group when detached). */
  abort: () => void;
};

export type DriverTurnContext = {
  bin: string;
  action: DispatchAction;
  dispatchId: string;
  taskId: string;
  mode: BenchMode;
  sessionId: string | null;
  sessionFile?: string;
  workspaceDir: string;
  decoratedPrompt: string;
  model?: string;
  codexReasoningEffort?: string;
  isolatedDir?: string;
  env: NodeJS.ProcessEnv;
  deliveryTimeoutMs: number;
  executionTimeoutMs: number;
  onSessionObserved?: (sessionId: string) => void;
};

export type DriverBaselineContext = {
  sessionId: string;
  workspaceDir: string;
  configDir: string;
  isolatedDir?: string;
  sessionFile?: string;
  startedAt: number;
};

export type DriverReconcileContext = {
  dispatchId: string;
  sessionId: string;
  workspaceDir: string;
  computerId: string;
  configDir: string;
  isolatedDir?: string;
  sessionFile?: string;
  finishedAt: number;
};

export type DriverReconcileResult = {
  dispatchMarkerFound: boolean;
  vendorUsage: Usage | null;
  sessionFiles: string[];
  contextTokens?: number;
  model?: string;
};

export type DriverBriefContext = {
  bin: string;
  sessionId: string;
  workspaceDir: string;
  prompt: string;
  model?: string;
  codexReasoningEffort?: string;
  configDir: string;
  isolatedDir?: string;
  env: NodeJS.ProcessEnv;
  executionTimeoutMs: number;
  priorCumulativeStreamUsage?: Usage;
  onCumulativeStreamUsage?: (usage: Usage) => void;
};

export interface RealEngineDriver {
  readonly id: RealBenchEngineId;
  readonly defaultBin: string;
  readonly binEnvKeys: readonly string[];
  readonly capabilities: RealEngineCapabilities;
  probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null;
  probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean;
  prepareIsolatedEnv?(ctx: DriverIsolationContext): DriverIsolatedEnv;
  readBaselineUsage?(ctx: DriverBaselineContext): Promise<Usage | null>;
  executeTurn(ctx: DriverTurnContext): DriverTurnHandle;
  reconcilePostTurn?(ctx: DriverReconcileContext): Promise<DriverReconcileResult>;
  generateTurnEndBrief?(ctx: DriverBriefContext): Promise<BenchBriefResult | null>;
}
