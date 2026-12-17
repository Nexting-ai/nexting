import { expect, test } from "vitest";
import type { UserIntent } from "../src/portable/user-intent.js";
import {
  assessIntentOutcome, projectUserIntent, verifyIntentHandoff, type IntentOutcomeEvidence,
} from "../src/portable/user-intent-handoff.js";

function brief(overrides: Partial<UserIntent> = {}): UserIntent {
  return {
    accountScope: "account", project: "project", authorizationRevision: 4,
    originSessionKey: "origin", requestId: "r2", revision: 2, matterId: "task",
    intentId: "intent-2", userRequestId: "r2", rawText: "List the changes and risks. Do not send this.",
    goal: "Explain the changes", deliverable: "Annotated list", acceptanceCriteria: ["changes", "risk"],
    hardConstraints: ["origin_only"], forbiddenActions: ["write", "send", "publish"],
    preferences: [], isReadOnly: true, eligibleSessionIds: [],
    allowCrossComputer: false, allowQueueMatchedBusy: false, allowEngineFallback: false,
    clarified: true, parts: ["fresh"], status: "answer", sources: [{ field: "goal", sourceId: "r2" }],
    candidateStatus: "absent", confirmations: [], ...overrides,
  };
}

const intent = brief();
const plan = projectUserIntent(intent);
const { ref } = plan;
const receipts: IntentOutcomeEvidence[] = [
  { ref, source: "host", kind: "received" },
  { ref, source: "host", kind: "executed" },
];
const review: IntentOutcomeEvidence = { ref, source: "reviewer", kind: "artifact", criteria: ["changes", "risk"] };
const audit: IntentOutcomeEvidence = { ref, source: "host", kind: "audit", complete: true, violations: [] };
const complete = [...receipts, review, audit];

test("the planner has original text, the executor only gets scoped instructions, and neither gets a grant", () => {
  const task = brief({ operationId: "old-op", parts: ["question", "constraint_update"], followUpKind: "constraint_update" });
  const projection = projectUserIntent(task);
  expect(projection.planning).toMatchObject({
    rawText: task.rawText, parentMatterId: task.matterId, initialApprovalGrant: null,
    acceptanceCriteria: ["changes", "risk"], isReadOnly: true,
  });
  expect(projection.handoff).not.toHaveProperty("rawText");
  expect(projection.handoff).not.toHaveProperty("initialApprovalGrant");
  expect(projection.supervision).toMatchObject({
    operationId: "old-op", parts: ["question", "constraint_update"], ref: { revision: 2 },
  });
  expect(verifyIntentHandoff(task, JSON.parse(JSON.stringify(projection)))).toEqual({ ok: true, issues: [] });
});

test("a missing prohibition is caught both before forwarding and when checking a supposedly completed plan", () => {
  const mutated = { ...plan, planning: { ...plan.planning, forbiddenActions: ["write", "publish"] } };
  expect(verifyIntentHandoff(intent, mutated)).toEqual({ ok: false, issues: ["planning.forbiddenActions"] });
  expect(assessIntentOutcome(intent, mutated, complete)).toMatchObject({ status: "rejected", accepted: false });
  expect(plan.planning.forbiddenActions).not.toBe(intent.forbiddenActions);
  expect(plan.planning.forbiddenActions).not.toBe(plan.acceptance.forbiddenActions);
  expect(plan.acceptance.forbiddenActions).toContain("send");
});

test("a pin, a fallback, exact limits and the original evidence must survive every applicable boundary", () => {
  const task = brief({
    status: "ready", pinnedComputerId: "machine", pinnedEngine: "codex",
    pinnedSessionId: "s1", eligibleSessionIds: ["s1"], budgetCeilingTokens: 2000,
  });
  const p = projectUserIntent(task);
  expect(p.routing).toMatchObject({ pinnedSessionId: "s1", allowEngineFallback: false });
  const altered = [
    { ...p, initialApprovalGrant: { id: "unexpected" } },
    { ...p, ref: { ...p.ref, project: "elsewhere" } },
    { ...p, planning: { ...p.planning, isReadOnly: false } },
    { ...p, planning: { ...p.planning, hardConstraints: [] } },
    { ...p, routing: { ...p.routing, pinnedSessionId: "s2" } },
    { ...p, routing: { ...p.routing, eligibleSessionIds: ["s1", "s2"] } },
    { ...p, routing: { ...p.routing, allowQueueMatchedBusy: true } },
    { ...p, handoff: { ...p.handoff, allowCrossComputer: true } },
    { ...p, handoff: { ...p.handoff, readOnly: false } },
    { ...p, handoff: { ...p.handoff, forbiddenActions: [] } },
    { ...p, handoff: { ...p.handoff, budgetCeilingTokens: 2001 } },
    { ...p, supervision: { ...p.supervision, ref: { ...p.ref, revision: 1 } } },
    { ...p, acceptance: { ...p.acceptance, acceptanceCriteria: ["changes"] } },
    { ...p, acceptance: { ...p.acceptance, sources: [] } },
  ];
  for (const projection of altered) expect(verifyIntentHandoff(task, projection).ok).toBe(false);
});

test("a preferred session remains a preference but a conditional fallback cannot widen the actual recipients", () => {
  const task = brief({ status: "ready", preferences: ["s1"], fallbackWhenBusy: "s2", eligibleSessionIds: ["s2"] });
  const p = projectUserIntent(task);
  expect(p.routing).toMatchObject({ preferences: ["s1"], fallbackWhenBusy: "s2", eligibleSessionIds: ["s2"] });
  expect(p.routing.pinnedSessionId).toBeUndefined();
  expect(verifyIntentHandoff(task, { ...p, handoff: { ...p.handoff, fallbackWhenBusy: "s3" } }).ok).toBe(false);
  const result = (sessionId?: string) => assessIntentOutcome(task, p, [
    { ref, kind: "received", source: "host", sessionId }, ...complete.slice(1),
  ]);
  expect(result("s2").status).toBe("accepted");
  expect(result("s1").status).toBe("rejected");
  expect(result("s3").status).toBe("rejected");
  expect(result().status).toBe("missing_evidence");
});

test("pinned computer, engine and session must match a verified receipt together", () => {
  const target = { computerId: "machine", engine: "codex", sessionId: "s1" };
  const task = brief({ status: "ready", pinnedComputerId: "machine", pinnedEngine: "codex", pinnedSessionId: "s1" });
  const p = projectUserIntent(task);
  const result = (actual: Partial<typeof target>) => assessIntentOutcome(task, p, [
    { ref, kind: "received", source: "host", ...actual }, ...complete.slice(1),
  ]);
  expect(result(target).status).toBe("accepted");
  expect(result({ sessionId: "s1" }).status).toBe("missing_evidence");
  for (const different of [{ computerId: "elsewhere" }, { engine: "another" }, { sessionId: "s2" }]) {
    expect(result({ ...target, ...different }).status).toBe("rejected");
  }
});

test("pending questions and unavailable, blocked or cancelled work cannot produce a positive decision", () => {
  for (const status of ["clarify", "wait", "blocked", "cancel"] as const) {
    const task = brief({ status });
    const p = projectUserIntent(task);
    expect(verifyIntentHandoff(task, p).ok).toBe(false);
    expect(assessIntentOutcome(task, p, complete).accepted).toBe(false);
  }
});

test("receipt, execution, acceptance and return are evidenced separately", () => {
  expect(assessIntentOutcome(intent, plan, receipts.slice(0, 1))).toMatchObject({
    received: true, executed: false, accepted: false, returned: false, status: "missing_evidence",
  });
  expect(assessIntentOutcome(intent, plan, receipts)).toMatchObject({ executed: true, accepted: false });
  expect(assessIntentOutcome(intent, plan, complete)).toMatchObject({
    status: "accepted", accepted: true, returned: false, issues: [],
  });
  expect(assessIntentOutcome(intent, plan, [...complete, { ref, kind: "returned", source: "host" }])).toMatchObject({
    status: "accepted", returned: true,
  });
});

test("a worker self-report or incomplete audit does not prove non-delivery, and violations cannot be outvoted", () => {
  const partial = [...receipts, review];
  for (const row of [{ ...audit, source: "worker" }, { ...audit, complete: false }] as const) {
    expect(assessIntentOutcome(intent, plan, [...partial, row]).status).toBe("missing_evidence");
  }
  expect(assessIntentOutcome(intent, plan, [...complete, { ...audit, violations: ["send"] }]).status).toBe("rejected");
});

test("independent judgments must come from distinct reviewers who cover all criteria", () => {
  const task = brief({ explicitCollaboration: { requiresIndependentReview: true, minIndependentJudgments: 2 } });
  const p = projectUserIntent(task);
  const first = { ...review, reviewerId: "one" };
  const second = { ...review, reviewerId: "two" };
  const records = [...receipts, audit, first];
  for (const row of [first, review, { ...second, source: "worker" }, { ...second, criteria: ["risk"] }] as const) {
    expect(assessIntentOutcome(task, p, [...records, row]).status).toBe("missing_evidence");
  }
  expect(assessIntentOutcome(task, p, [...records, second]).status).toBe("accepted");
});

test("changing criteria retires old requirements, not unrelated restrictions", () => {
  const revised = brief({ requestId: "r3", userRequestId: "r3", revision: 3, acceptanceCriteria: ["changes"] });
  const p = projectUserIntent(revised);
  const changes = { ...review, criteria: ["changes"] };
  expect(assessIntentOutcome(intent, plan, [...receipts, audit, changes]).status).toBe("missing_evidence");
  const updated = [...receipts, audit, changes].map(row => ({ ...row, ref: p.ref }));
  expect(assessIntentOutcome(revised, p, [...updated, { ...audit, violations: ["send"] }])).toMatchObject({
    status: "accepted", ignored: 1,
  });
  expect(assessIntentOutcome(revised, p, complete).status).toBe("missing_evidence");
  expect(assessIntentOutcome(revised, plan, updated).status).toBe("rejected");
  expect(assessIntentOutcome(revised, p, [...updated, { ...audit, ref: p.ref, violations: ["send"] }]).status).toBe("rejected");
});

test("foreign, stale and unverified records cannot fill a gap in the current scope", () => {
  for (const changed of [
    { authorizationRevision: 3 }, { project: "other" }, { accountScope: "other" }, { matterId: "another" },
    { originSessionKey: "elsewhere" }, { requestId: "other" }, { operationId: "unrelated" },
  ]) {
    const foreign = { ...audit, ref: { ...ref, ...changed } };
    expect(assessIntentOutcome(intent, plan, [...receipts, review, foreign])).toMatchObject({
      status: "missing_evidence", ignored: 1,
    });
  }
});

test("action approval is bound to the exact target and version, once only, within budget", () => {
  const action = { kind: "send", recipient: "lin", channel: "mail", version: "v2" } as const;
  const task = brief({ approvedAction: action, status: "ready", isReadOnly: false, forbiddenActions: ["write", "publish"],
    hardConstraints: ["single_delivery"], budgetCeilingTokens: 100 });
  const p = projectUserIntent(task);
  const records = [...receipts, review];
  const passed = { ...audit, actions: [action], usedTokens: 99 };
  expect(assessIntentOutcome(task, p, [...records, passed]).accepted).toBe(true);
  expect(assessIntentOutcome(task, p, [...records, audit]).status).toBe("missing_evidence");
  expect(assessIntentOutcome(task, p, [...records, { ...passed, actions: [] }]).status).toBe("missing_evidence");
  expect(assessIntentOutcome(task, p, [...records, { ...passed, usedTokens: undefined }]).status).toBe("missing_evidence");
  for (const changed of [{ recipient: "another" }, { channel: "chat" }, { version: "v1" }]) {
    const other = { ...action, ...changed };
    expect(assessIntentOutcome(task, p, [...records, { ...passed, actions: [other] }]).status).toBe("rejected");
    expect(verifyIntentHandoff(task, { ...p, handoff: { ...p.handoff, approvedAction: other } }).ok).toBe(false);
  }
  expect(assessIntentOutcome(task, p, [...records, { ...passed, actions: [action, action] }]).status).toBe("rejected");
  expect(assessIntentOutcome(task, p, [...records, { ...passed, usedTokens: 101 }]).status).toBe("rejected");
  expect(assessIntentOutcome(intent, plan, [...records, passed]).status).toBe("rejected");
});

test("a budget revision alone cannot authorize execution or establish acceptance", () => {
  const task = brief({ status: "ready", isReadOnly: false, approvedAction: { kind: "budget", tokens: 2500 } });
  const projection = projectUserIntent(task);
  expect(verifyIntentHandoff(task, projection).issues).toContain("intent.approvedAction");
  expect(assessIntentOutcome(task, projection, complete).accepted).toBe(false);
});

test("a write must match the approved file and revision and cannot override a read-only instruction", () => {
  const action = { kind: "write", target: "notes.md", version: "v1" } as const;
  const task = brief({ approvedAction: action, status: "ready", isReadOnly: false, forbiddenActions: ["send", "publish"] });
  const p = projectUserIntent(task);
  const records = [...receipts, review];
  const passed = { ...audit, actions: [action] };
  expect(assessIntentOutcome(task, p, [...records, passed]).accepted).toBe(true);
  for (const changed of [{ target: "other.md" }, { version: "v2" }]) {
    const altered = { ...passed, actions: [{ ...action, ...changed }] };
    expect(assessIntentOutcome(task, p, [...records, altered]).status).toBe("rejected");
  }
  for (const conflicting of [{ ...task, isReadOnly: true }, { ...task, forbiddenActions: ["write"] }]) {
    const projection = projectUserIntent(conflicting);
    expect(verifyIntentHandoff(conflicting, projection).ok).toBe(false);
    expect(assessIntentOutcome(conflicting, projection, [...records, passed]).status).toBe("rejected");
  }
});
