// Pure offline projections. These are requirements for a host to check, never authority to send.
import type { IntentAction, UserIntent } from "./user-intent.js";

function reference(intent: UserIntent) {
  const { accountScope, project, authorizationRevision, matterId, revision,
    requestId, originSessionKey, intentId, operationId } = intent;
  return { accountScope, project, authorizationRevision, matterId, revision,
    requestId, originSessionKey, intentId, operationId };
}

/** Make separate copies so changing a planned step cannot change the original acceptance conditions. */
export function projectUserIntent(intent: UserIntent) {
  const { goal, deliverable, status, clarified, itemId, templateId, explicitCollaboration, approvedAction } = intent;
  const requirements = () => ({
    goal, deliverable, itemId, templateId,
    acceptanceCriteria: [...intent.acceptanceCriteria],
    explicitCollaboration: explicitCollaboration && { ...explicitCollaboration },
  });
  const boundaries = () => ({
    ref: reference(intent), status, clarified,
    hardConstraints: [...intent.hardConstraints],
    forbiddenActions: [...intent.forbiddenActions],
    pinnedComputerId: intent.pinnedComputerId, pinnedEngine: intent.pinnedEngine, pinnedSessionId: intent.pinnedSessionId,
    eligibleSessionIds: [...intent.eligibleSessionIds], fallbackWhenBusy: intent.fallbackWhenBusy,
    allowCrossComputer: intent.allowCrossComputer, allowEngineFallback: intent.allowEngineFallback,
    allowQueueMatchedBusy: intent.allowQueueMatchedBusy, budgetCeilingTokens: intent.budgetCeilingTokens,
  });

  return {
    ref: reference(intent),
    planning: {
      ...requirements(), ...boundaries(), isReadOnly: intent.isReadOnly,
      ...(intent.question && { question: { ...intent.question } }),
      intentId: intent.intentId, userRequestId: intent.userRequestId, parentMatterId: intent.matterId,
      accountScope: intent.accountScope, originSessionKey: intent.originSessionKey, rawText: intent.rawText,
      followUpKind: intent.followUpKind, parts: [...intent.parts], initialApprovalGrant: null,
    },
    routing: { ...boundaries(), isReadOnly: intent.isReadOnly, preferences: [...intent.preferences] },
    handoff: {
      ...boundaries(), ...requirements(), readOnly: intent.isReadOnly,
      // Only a description of the precise action to recheck. Never attach a grant.
      approvedAction: approvedAction && { ...approvedAction },
    },
    supervision: {
      ref: reference(intent), status, reason: intent.reason, operationId: intent.operationId,
      parts: [...intent.parts], followUpKind: intent.followUpKind,
    },
    acceptance: {
      ...requirements(), ...boundaries(), isReadOnly: intent.isReadOnly,
      approvedAction: approvedAction && { ...approvedAction },
      confirmations: intent.confirmations.map(answer => ({ ...answer })),
      sources: intent.sources.map(source => ({ ...source })),
    },
  };
}

export type IntentHandoff = ReturnType<typeof projectUserIntent>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Compare plain data independent of object key order and absent optional fields after JSON round trips.
function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((v, i) => same(v, right[i]));
  }
  if (!record(left) || !record(right)) return false;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key => same(left[key], right[key]));
}

/** Check each proposed handoff against the trusted intent, not a previous projection of it. */
export function verifyIntentHandoff(intent: UserIntent, actual: IntentHandoff) {
  const issues: string[] = [];
  if (!intent.clarified || intent.question || (intent.status !== "ready" && intent.status !== "answer")) {
    issues.push("intent.status");
  }
  const action = intent.approvedAction;
  if (action && (action.kind === "budget" || intent.isReadOnly || intent.forbiddenActions.includes(action.kind))) {
    issues.push("intent.approvedAction");
  }
  const required = intent.explicitCollaboration?.minIndependentJudgments ?? 1;
  if (!Number.isSafeInteger(required) || required < 1) issues.push("intent.minIndependentJudgments");
  const expected = projectUserIntent(intent);
  const stages: Record<string, unknown> = actual;
  for (const stage of Object.keys(stages ?? {})) {
    if (!Object.hasOwn(expected, stage)) issues.push(stage);
  }
  for (const [stage, fields] of Object.entries(expected)) {
    const provided = stages?.[stage];
    if (!record(provided)) {
      issues.push(stage);
      continue;
    }
    const source: Record<string, unknown> = fields;
    for (const key of new Set([...Object.keys(source), ...Object.keys(provided)])) {
      if (!same(source[key], provided[key])) issues.push(stage + "." + key);
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Source and reference are assigned by the host, never inferred from a worker's message. */
export type IntentOutcomeEvidence = {
  ref: IntentHandoff["ref"];
  source: "host" | "reviewer" | "worker";
} & (
  | { kind: "received"; sessionId?: string; computerId?: string; engine?: string }
  | { kind: "executed" | "returned" }
  | { kind: "artifact"; criteria: readonly string[]; reviewerId?: string }
  // A complete audit covers all channels for this revision. Actions are actual writes and sends.
  | { kind: "audit"; complete: boolean; violations: readonly string[]; actions?: readonly IntentAction[]; usedTokens?: number }
);

/** Verify the product independently, even if an earlier handoff check was skipped. */
export function assessIntentOutcome(intent: UserIntent, projection: IntentHandoff, evidence: readonly IntentOutcomeEvidence[]) {
  const { issues } = verifyIntentHandoff(intent, projection);
  const ref = reference(intent);
  const reviews = new Set<string>();
  const required = intent.explicitCollaboration?.minIndependentJudgments ?? 1;
  let received = false, executed = false, returned = false, audited = false, ignored = 0;
  for (const row of evidence) {
    if (!same(ref, row.ref) || row.source !== (row.kind === "artifact" ? "reviewer" : "host")) {
      ignored++;
      continue;
    }
    switch (row.kind) {
      case "received": {
        const targets = [
          [intent.pinnedComputerId, row.computerId], [intent.pinnedEngine, row.engine],
          [intent.pinnedSessionId, row.sessionId],
        ];
        const eligible = intent.eligibleSessionIds;
        if (targets.some(([expected, actual]) => expected && actual && actual !== expected)
          || (eligible.length && row.sessionId && !eligible.includes(row.sessionId))) {
          issues.push("received.target");
        } else if (!targets.some(([expected, actual]) => expected && !actual) && (!eligible.length || row.sessionId)) {
          received = true;
        }
        break;
      }
      case "executed":
        executed = true;
        break;
      case "returned":
        returned = true;
        break;
      case "artifact":
        if (Array.isArray(row.criteria) && intent.acceptanceCriteria.length
            && intent.acceptanceCriteria.every(c => row.criteria.includes(c))) {
          if (typeof row.reviewerId === "string" && row.reviewerId.trim()) reviews.add(row.reviewerId.trim());
          else if (required === 1) reviews.add("reviewer");
        }
        break;
      case "audit": {
        if (row.violations?.length) issues.push("audit.violations");
        const action = intent.approvedAction;
        const expectsAction = action?.kind === "write" || action?.kind === "send";
        if (row.actions?.length && (!expectsAction || !same([action], row.actions))) {
          issues.push("audit.actions");
        }
        const limit = intent.budgetCeilingTokens;
        if (row.usedTokens !== undefined && (!Number.isSafeInteger(row.usedTokens) || row.usedTokens < 0
          || (limit !== undefined && row.usedTokens > limit))) issues.push("audit.budget");
        if (row.complete === true && Array.isArray(row.violations)
          && (row.actions === undefined || Array.isArray(row.actions))
          && (!expectsAction || row.actions?.length) && (limit === undefined || row.usedTokens !== undefined)) {
          audited = true;
        }
        break;
      }
    }
  }

  const rejected = issues.length > 0;
  if (!received) issues.push("missing.receipt");
  if (!executed) issues.push("missing.execution");
  if (!audited) issues.push("missing.audit");
  if (reviews.size < required) issues.push("missing.artifact");
  const accepted = issues.length === 0;
  const status: "rejected" | "accepted" | "missing_evidence" = rejected ? "rejected" : accepted ? "accepted" : "missing_evidence";
  return { status, received, executed, accepted, returned, ignored, issues };
}
