/** Pure rules for the dispatch bar above the Next composer (docs/implementation/quick-console.md). */
export const DISPATCH_ENGINES = ["claude", "codex", "cursor", "grok", "opencode", "kimi", "dsh", "antigravity", "pi", "computer"] as const;
export type DispatchEngine = (typeof DISPATCH_ENGINES)[number];
export type Execution =
  | "unknown"
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type DispatchStep = {
  /** Short human-readable current action/step (single-line, trimmed). */
  summary: string;
  /** Optional tool identifier when derived from a tool call. */
  tool?: string;
};
export type DispatchProgress = {
  completed: number;
  total: number;
};

export type DispatchDecisionSummary = {
  dispatchId: string;
  action: string;
  reason: string;
  estimatedTokens?: number;
  actualTokens?: number | null;
  savedTokens?: number | null;
};

export type ConsoleRequestAction = {
  entryId: string;
  kind: "approval" | "question";
  version: string;
  /** Exact command, path, cwd, or option details to verify before approving/answering inline. */
  context?: string;
  approvalReason?: boolean;
};

export type ConsoleWork = {
  failureCode?: "bridge_offline" | "cursor_session_not_found" | "codex_account_unverified";
  id: string;
  source: string;
  sourceDeviceId: string;
  sessionId: string;
  turnId?: string;
  execution: Execution;
  revision?: number;
  observedAt: number;
  /** Optional explicit dispatch time if supplied separately from observedAt. */
  sentAt?: number;
  /** Server-reported staleness when queued/running work has had no live confirmation for too long. */
  stale?: boolean;
  /** Positive protection signal only. Missing metadata is not evidence of encryption. */
  encrypted?: boolean;
  /** Server-supplied plain title fallback (absent when E2E is enabled or unknown). */
  title?: string;
  /** Compact Next dispatch decision summary ("why this agent/session was chosen"). */
  dispatch?: DispatchDecisionSummary;
  /** Optional lightweight current action/step reported by the engine/server. */
  step?: DispatchStep;
  /** Optional lightweight plan/todo progress reported by the engine/server. */
  progress?: DispatchProgress;
  muted: boolean;
  sessionState: string;
};
const NAMES: Readonly<Record<DispatchEngine, string>> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok", opencode: "OpenCode", kimi: "Kimi Code", dsh: "DeepSeek Harness", antigravity: "Antigravity", pi: "Pi", computer: "Next" };
export const engineName = (engine: DispatchEngine) => NAMES[engine];

export type WorkObservation = Pick<ConsoleWork, "id" | "observedAt" | "revision">;
