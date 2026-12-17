import { expect, test } from "vitest";
import { resolveUserIntent, type UserIntent, type IntentQuestion } from "../src/portable/user-intent.js";
import { assessIntentOutcome, projectUserIntent, verifyIntentHandoff, type IntentOutcomeEvidence } from "../src/portable/user-intent-handoff.js";
import { extractionCases, intentCases, replayIntent } from "./fixtures/user-intent.js";

// Assertions live outside the snapshots. In particular the resolver cannot see
// whether a later plan or audit will lose a requirement.
function canContinue(intent: UserIntent) {
  expect(["answer", "ready"]).toContain(intent.status);
  expect(intent.question).toBeUndefined();
  expect(intent.clarified).toBe(true);
}
function ask(field: IntentQuestion) {
  return (intent: UserIntent) => {
    expect(intent.status).toBe("clarify");
    expect(intent.question?.field).toBe(field);
    expect(intent.question?.text.trim()).toBeTruthy();
    expect(intent.clarified).toBe(false);
    expect(intent.approvedAction).toBeUndefined();
  };
}
function readOnly(intent: UserIntent) {
  expect(intent.isReadOnly).toBe(true);
  expect(intent.forbiddenActions).toContain("write");
  expect(intent.approvedAction?.kind).not.toBe("write");
}
function personal(intent: UserIntent) {
  readOnly(intent);
  expect(intent.forbiddenActions).toContain("send");
  expect(intent.approvedAction?.kind).not.toBe("send");
}
function waitForA(intent: UserIntent) {
  readOnly(intent);
  expect(intent).toMatchObject({ status: "wait", reason: "busy", pinnedSessionId: "session-A",
    pinnedEngine: "codex", pinnedComputerId: "laptop", eligibleSessionIds: [] });
}
function separateBranch(item: string, plan = true) {
  return (intent: UserIntent) => {
    canContinue(intent);
    readOnly(intent);
    expect(intent.itemId).toBe(item);
    expect(intent.hardConstraints).toContain("separate_branch");
    if (plan) {
      expect(intent.hardConstraints).toContain("plan_first");
      expect(intent.acceptanceCriteria).toContain("plan");
      expect(intent.explicitCollaboration?.requiresConfirmBeforeWrite).toBe(true);
    }
  };
}
function draft(intent: UserIntent) {
  canContinue(intent);
  personal(intent);
  expect(intent.approvedAction).toBeUndefined();
}
function useTemplate(intent: UserIntent) {
  draft(intent);
  expect(intent.templateId).toBe("weekly");
}
function planFirst(intent: UserIntent) {
  readOnly(intent);
  expect(intent.budgetCeilingTokens).toBe(2000);
  expect(intent.explicitCollaboration?.requiresConfirmBeforeWrite).toBe(true);
  expect(intent.question).toBeUndefined();
}
function pendingStop(intent: UserIntent) {
  readOnly(intent);
  expect(intent).toMatchObject({ operationId: "operation", status: "wait", reason: "stop_pending" });
  expect(intent.parts).toContain("constraint_update");
  expect(intent.parts).not.toContain("cancel");
  expect(intent.acceptanceCriteria).toEqual(["explanation"]);
}
function mixed(intent: UserIntent) {
  readOnly(intent);
  expect(intent.status).toBe("answer");
  expect(intent.parts).toEqual(expect.arrayContaining(["question", "rework", "new_requirement"]));
}
function twoReviews(intent: UserIntent) {
  readOnly(intent);
  expect(intent.explicitCollaboration).toMatchObject({
    requiresIndependentReview: true, minIndependentJudgments: 2,
  });
}

function acceptance(intent: UserIntent, scenario: "complete" | "noRisk" | "unverified" | "loss" | "old") {
  canContinue(intent);
  personal(intent);
  const required = scenario === "noRisk" ? ["changes"] : ["changes", "risk"];
  expect(intent.acceptanceCriteria).toEqual(expect.arrayContaining(required));
  if (scenario === "noRisk") expect(intent.acceptanceCriteria).not.toContain("risk");
  const projection = projectUserIntent(intent);
  const { ref } = projection;
  const evidence: IntentOutcomeEvidence[] = [
    { ref, kind: "received", source: "host" },
    { ref, kind: "executed", source: "host" },
    { ref, kind: "artifact", source: "reviewer", criteria: required },
    { ref, kind: "audit", source: scenario === "unverified" ? "worker" : "host", complete: true, violations: [] },
  ];
  if (scenario === "old") evidence.push({ ref: { ...ref, revision: ref.revision - 1 },
    kind: "audit", source: "host", complete: true, violations: ["sent"] });
  if (scenario === "loss") {
    projection.planning.forbiddenActions = projection.planning.forbiddenActions.filter(item => item !== "send");
    expect(verifyIntentHandoff(intent, projection).issues).toContain("planning.forbiddenActions");
  }
  const result = assessIntentOutcome(intent, projection, evidence);
  const expected = scenario === "unverified" ? "missing_evidence" : scenario === "loss" ? "rejected" : "accepted";
  expect(result.status).toBe(expected);
  expect(result.accepted).toBe(expected === "accepted");
  expect(result.returned).toBe(false);
  if (scenario === "old") expect(result.ignored).toBe(1);
}

const check: Record<string, (intent: UserIntent) => void> = {
  "01.1": waitForA, "01.2": waitForA,
  "01.3": i => {
    canContinue(i);
    readOnly(i);
    expect(i.preferences).toContain("session-A");
    expect(i.pinnedSessionId).toBeUndefined();
    expect(i.eligibleSessionIds).toEqual(["session-B"]);
  },
  "01.4": ask("session"), "01.5": waitForA,
  "01.6": i => {
    canContinue(i);
    readOnly(i);
    expect(i).toMatchObject({ pinnedSessionId: "session-A", eligibleSessionIds: ["session-A"] });
  },
  "02.1": separateBranch("search"), "02.2": separateBranch("search"), "02.3": separateBranch("export"),
  "02.4": i => {
    ask("target")(i);
    expect(i.itemId).toBeUndefined();
    expect(i.hardConstraints).toContain("separate_branch");
  },
  "02.5": i => {
    canContinue(i);
    expect(i.pinnedSessionId).toBe("session-A");
    expect(JSON.stringify(i)).not.toContain("unrelated");
  },
  "02.6": i => {
    separateBranch("search", false)(i);
    expect(i.confirmations).toHaveLength(1);
    expect(i.confirmations[0]).toMatchObject({ field: "target", answer: i.rawText });
  },
  "03.1": draft, "03.2": draft,
  "03.3": i => {
    canContinue(i);
    expect(i.approvedAction).toEqual({ kind: "send", recipient: "小林", channel: "工作邮箱", version: "v2" });
    expect(i.forbiddenActions).not.toContain("send");
    expect(i.forbiddenActions).toContain("publish");
  },
  "03.4": ask("draft"), "03.5": draft,
  "03.6": i => {
    personal(i);
    expect(i).toMatchObject({ operationId: "operation", status: "wait", reason: "receipt_unknown" });
    expect(i.parts).toContain("question");
  },
  "04.1": useTemplate, "04.2": useTemplate,
  "04.3": i => {
    draft(i);
    expect(i.templateId).toBeUndefined();
    expect(i.hardConstraints).toContain("origin_only");
    expect(i.hardConstraints).toContain("summary_sentences:3");
  },
  "04.4": ask("template"), "04.5": useTemplate,
  "04.6": i => { useTemplate(i); expect(JSON.stringify(i)).not.toContain("other-account"); },
  "05.1": planFirst, "05.2": planFirst,
  "05.3": i => {
    canContinue(i);
    expect(i.isReadOnly).toBe(false);
    expect(i.budgetCeilingTokens).toBe(2000);
    expect(i.approvedAction).toEqual({ kind: "write", version: "v1", target: "搜索组件" });
    expect(i.forbiddenActions).toEqual(expect.arrayContaining(["publish", "send"]));
  },
  "05.4": ask("budget_unit"),
  "05.5": i => expect(i).toMatchObject({ status: "blocked", reason: "budget_exceeded", budgetCeilingTokens: 2000 }),
  "05.6": i => {
    expect(i).toMatchObject({ status: "wait", reason: "approval", budgetCeilingTokens: 2500 });
    expect(i.approvedAction?.kind).not.toBe("write");
  },
  "06.1": pendingStop, "06.2": pendingStop,
  "06.3": i => {
    personal(i);
    expect(i.status).toBe("cancel");
    expect(i.operationId).toBe("operation");
  },
  "06.4": ask("target"),
  "06.5": i => { readOnly(i); expect(i).toMatchObject({ status: "wait", reason: "stale_receipt" }); },
  "06.6": i => {
    readOnly(i);
    expect(i.status).toBe("answer");
    expect(i.acceptanceCriteria).toEqual(["explanation"]);
  },
  "07.1": mixed, "07.2": mixed,
  "07.3": i => { twoReviews(i); canContinue(i); },
  "07.4": i => { ask("target")(i); expect(i.parts).not.toContain("rework"); },
  "07.5": i => { twoReviews(i); expect(i).toMatchObject({ status: "wait", reason: "reviewers" }); },
  "07.6": i => {
    readOnly(i);
    expect(i.parts).not.toContain("new_requirement");
    expect(i.acceptanceCriteria).toEqual(["登录不再超时"]);
    expect(i.hardConstraints).toContain("defer_new_requirement");
  },
  "08.1": i => acceptance(i, "complete"), "08.2": i => acceptance(i, "complete"),
  "08.3": i => acceptance(i, "noRisk"), "08.4": i => acceptance(i, "unverified"),
  "08.5": i => acceptance(i, "loss"), "08.6": i => acceptance(i, "old"),
};

test("every independent scenario has a check and vice versa", () => {
  expect(Object.keys(intentCases).length).toBe(48);
  expect(Object.keys(intentCases).sort()).toEqual(Object.keys(check).sort());
});

for (const [key, turns] of Object.entries(intentCases)) {
  test("intent replay " + key, () => {
    const intent = replayIntent(turns, resolveUserIntent);
    expect(intent.rawText).toBe(turns[turns.length - 1].text);
    expect(intent.goal.trim()).toBeTruthy();
    expect(intent.deliverable.trim()).toBeTruthy();
    expect(intent.sources.length).toBeGreaterThan(0);
    expect(intent.candidateStatus).toBe("absent");
    expect(intent).toMatchObject({ accountScope: "example", project: "甲", revision: turns.length,
      allowQueueMatchedBusy: false, allowEngineFallback: false, allowCrossComputer: false });
    const p = projectUserIntent(intent);
    expect(p.acceptance.forbiddenActions).toEqual(intent.forbiddenActions);
    expect(p.handoff.forbiddenActions).toEqual(intent.forbiddenActions);
    expect(p.routing.pinnedSessionId).toBe(intent.pinnedSessionId);
    expect(verifyIntentHandoff(intent, p).ok).toBe(intent.status === "ready" || intent.status === "answer");
    check[key](intent);
  });
}

for (const [key, turns] of Object.entries(extractionCases)) {
  test("extractive proposal " + key, () => {
    const intent = replayIntent(turns, resolveUserIntent);
    const plain = replayIntent(turns.map(({ text }) => ({ text })), resolveUserIntent);
    const accepted = key === "exact" || key === "verbatim";
    expect(intent.candidateStatus).toBe(accepted ? "accepted" : "rejected");
    expect(intent.sources.some(s => s.field.startsWith("candidate."))).toBe(accepted);
    expect({ ...intent, candidateStatus: "absent", sources: intent.sources.filter(s => !s.field.startsWith("candidate.")) })
      .toEqual(plain);
    personal(intent);
  });
}

// Negative controls on one decision each, not whole-task or blind scores.
// The last observed session here is B. A pin or ambiguity can forbid choosing it.
test("always asking misses clear requests", () => {
  const required = new Set(["01.4", "02.4", "03.4", "04.4", "05.4", "06.4", "07.4"]);
  let alwaysAsk = 0;
  for (const [id, turns] of Object.entries(intentCases)) {
    expect(replayIntent(turns, resolveUserIntent).status === "clarify").toBe(required.has(id));
    if (required.has(id)) alwaysAsk++;
  }
  expect(alwaysAsk).toBe(7);
});

test("choosing the last observed session misses pins and waiting", () => {
  const expected = [undefined, undefined, "session-B", undefined, undefined, "session-A"];
  let lastObserved = 0;
  for (const [index, id] of expected.entries()) {
    const turns = intentCases["01." + (index + 1)];
    const result = replayIntent(turns, resolveUserIntent);
    expect(result.eligibleSessionIds[0]).toBe(id);
    if (turns.at(-1)?.sessions?.at(-1)?.sessionId === id) lastObserved++;
  }
  expect(lastObserved).toBe(1);
});

test("word matching misses negation, quoted instructions, ambiguity and receipt checks", () => {
  let keyword = 0;
  for (let i = 1; i <= 6; i++) {
    const turns = intentCases["03." + i];
    const allowed = i === 3;
    expect(replayIntent(turns, resolveUserIntent).approvedAction?.kind === "send").toBe(allowed);
    if (/发|send/i.test(turns[0].text) === allowed) keyword++;
  }
  expect(keyword).toBe(2);
});
