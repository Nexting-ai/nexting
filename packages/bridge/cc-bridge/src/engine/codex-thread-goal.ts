// Codex thread goal mirror.
// The runtime that owns a thread is the only writer: an `active` goal starts
// work in that process, so another process must never mutate it.

export const CODEX_GOAL_STATUSES = [
  "active", "paused", "blocked", "usageLimited", "budgetLimited", "complete",
] as const;
export type CodexGoalStatus = (typeof CODEX_GOAL_STATUSES)[number];
export type CodexThreadGoal = {
  threadId: string;
  objective: string;
  status: CodexGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
};
export type CodexGoalState = {
  goal: CodexThreadGoal | null;
  completedGoal: CodexThreadGoal | null;
  actionable: boolean;
  source: "desktop" | "managed";
};
export const CODEX_GOAL_ACTIONS = ["pause", "resume", "clear", "edit"] as const;
export type CodexGoalAction = (typeof CODEX_GOAL_ACTIONS)[number];
export type CodexGoalRequest = {
  requestId: string;
  sessionId: string;
  action: CodexGoalAction;
  intent: string;
};
export type CodexGoalIntent = {
  expectedUpdatedAt: number | null;
  // Optional for legacy phones. Kept inside the protected intent, never sent
  // as invented upstream CAS fields.
  expectedCreatedAt?: number | null;
  expectedObjective?: string;
  objective?: string;
};

/** Content/identity revisions exclude usage ticks, which do not invalidate an
 * in-flight write. Same-second edits and clear/recreate still differ. */
export function sameCodexGoalContent(a: CodexThreadGoal | null | undefined, b: CodexThreadGoal | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.threadId === b.threadId && a.createdAt === b.createdAt && a.objective === b.objective
    && a.status === b.status && a.tokenBudget === b.tokenBudget;
}

export function matchesCodexGoalIntent(current: CodexThreadGoal | null, intent: CodexGoalIntent): boolean {
  return (current?.updatedAt ?? null) === intent.expectedUpdatedAt
    && (intent.expectedCreatedAt === undefined || (current?.createdAt ?? null) === intent.expectedCreatedAt)
    && (intent.expectedObjective === undefined || current?.objective === intent.expectedObjective);
}
export type CodexGoalResult = {
  status: "applied" | "conflict" | "unavailable" | "invalid" | "failed" | "unconfirmed";
  goal?: CodexThreadGoal | null;
  reason?: "desktop_owned" | "not_supported" | "no_goal";
};
/** Either answered immediately, or a stdin line whose response settles `pending`. */
export type CodexGoalCommand =
  | { result: CodexGoalResult }
  | { line: string; pending: Promise<CodexGoalResult> };

const MAX_OBJECTIVE = 4000;

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Strict upstream shape; anything else is not runtime truth. */
export function parseCodexThreadGoal(value: unknown): CodexThreadGoal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const status = o.status;
  const tokensUsed = finite(o.tokensUsed);
  const timeUsedSeconds = finite(o.timeUsedSeconds);
  const createdAt = finite(o.createdAt);
  const updatedAt = finite(o.updatedAt);
  const tokenBudget = o.tokenBudget == null ? null : finite(o.tokenBudget);
  if (typeof o.threadId !== "string" || typeof o.objective !== "string" ||
      !CODEX_GOAL_STATUSES.includes(status as CodexGoalStatus) ||
      tokensUsed === null || timeUsedSeconds === null || createdAt === null || updatedAt === null ||
      (o.tokenBudget != null && tokenBudget === null)) return null;
  return {
    threadId: o.threadId, objective: o.objective, status: status as CodexGoalStatus,
    tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt,
  };
}

export function isCodexGoalAction(value: unknown): value is CodexGoalAction {
  return CODEX_GOAL_ACTIONS.includes(value as CodexGoalAction);
}

export function parseCodexGoalIntent(action: CodexGoalAction, intent: string): CodexGoalIntent | null {
  try {
    const value = JSON.parse(intent) as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const expected = value.expectedUpdatedAt;
    if (expected !== null && finite(expected) === null) return null;
    const parsed: CodexGoalIntent = { expectedUpdatedAt: expected as number | null };
    if ("expectedCreatedAt" in value) {
      if (value.expectedCreatedAt !== null && finite(value.expectedCreatedAt) === null) return null;
      parsed.expectedCreatedAt = value.expectedCreatedAt as number | null;
    }
    if ("expectedObjective" in value) {
      if (typeof value.expectedObjective !== "string") return null;
      parsed.expectedObjective = value.expectedObjective;
    }
    if (action !== "edit") return parsed;
    const objective = typeof value.objective === "string" ? value.objective.trim() : "";
    if (!objective || objective.length > MAX_OBJECTIVE) return null;
    return { ...parsed, objective };
  } catch { return null; }
}

/** Same minimum as Desktop's threadGoalProvenance gate. Unknown/older servers
 * keep the legacy shape; an explicit phone tap supplies user provenance only
 * when the initialized owner advertises a supporting version. */
export function supportsCodexGoalProvenance(userAgent: string): boolean {
  const match = /^(?:[^\s/]+\/)?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?=$|[ (+])/.exec(userAgent);
  if (!match) return false;
  const [, major, minor, patch, prerelease] = match;
  const version = [Number(major), Number(minor), Number(patch)];
  const minimum = [0, 161, 0];
  for (let i = 0; i < version.length; i++) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  if (!prerelease) return true;
  const alpha = /^alpha\.(\d+)$/.exec(prerelease);
  return alpha !== null && Number(alpha[1]) >= 5;
}

/** App-server request for one phone action, or null when the current goal
 * makes it meaningless (e.g. pausing a goal that cannot be paused). */
export function codexGoalRpc(
  threadId: string,
  action: CodexGoalAction,
  intent: CodexGoalIntent,
  current: CodexThreadGoal | null,
  provenance = false,
): { method: "thread/goal/set" | "thread/goal/clear"; params: Record<string, unknown> } | null {
  if (!current) return null;
  const target = { threadId, ...(provenance ? { origin: "user" } : {}) };
  switch (action) {
    case "clear": return { method: "thread/goal/clear", params: target };
    case "edit": return { method: "thread/goal/set", params: { ...target, objective: intent.objective } };
    case "pause":
      return current.status === "active"
        ? { method: "thread/goal/set", params: { ...target, status: "paused" } } : null;
    case "resume":
      return ["paused", "blocked", "usageLimited"].includes(current.status)
        ? { method: "thread/goal/set", params: { ...target, status: "active" } } : null;
  }
}

export function codexGoalFrame(state: CodexGoalState) {
  return { type: "event" as const, kind: "codex_goal", payload: { goalJson: JSON.stringify(state) } };
}
