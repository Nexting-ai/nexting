import { expect, test } from "vitest";
import { resolveUserIntent, type UserIntentInput } from "../src/portable/user-intent.js";

const identity = {
  accountScope: "acct", project: "sample", authorizationRevision: 4,
  originSessionKey: "origin", requestId: "r1", revision: 1, matterId: "matter",
};
function resolve(text: string, facts: Partial<UserIntentInput> = {}) {
  return resolveUserIntent({ ...identity, text, ...facts });
}

test("the same request and evidence produce the same decision without mutating the input", () => {
  const input = Object.freeze({ ...identity, text: "只读检查这个文件" });
  const result = resolveUserIntent(input);
  expect(result).toEqual(resolveUserIntent(input));
  expect(result.isReadOnly).toBe(true);
  expect(result.rawText).toBe(input.text);
});

const next = { requestId: "r2", revision: 2 };
const scope = { accountScope: "acct", project: "sample", authorizationRevision: 4 };
const session = {
  ...scope, status: "verified", state: "idle", engine: "codex", id: "a",
  label: "A", sessionId: "a", computerId: "desktop", selected: true,
} as const;
const write = { kind: "write", version: "reviewed", target: "搜索组件" } as const;
const approval = { ...identity, id: "approval", consumed: false, action: write };
const budget = { ceilingTokens: 800, usedTokens: 500, reservedTokens: 200, nextTokens: 101 };

test("only a complete current identity can supply context", () => {
  expect(resolve("continue", { originSessionKey: "" }).reason).toBe("invalid_identity");
  expect(resolve("continue", { authorizationRevision: NaN }).reason).toBe("invalid_identity");
  const previous = resolve("只读检查这个文件");
  for (const different of [{ project: "other" }, { matterId: "other" }, { originSessionKey: "other" },
    { accountScope: null }, { accountScope: "other" }, { authorizationRevision: 5 }]) {
    const result = resolve("继续", { ...next, previous, ...different });
    expect(result).toMatchObject({ status: "blocked", reason: "stale_context", isReadOnly: true });
    expect(result.sources).toEqual([]);
  }
  expect(resolve("continue", { previous }).reason).toBe("stale_revision");
});

test("rejects stale or non-unique preferred sessions and never moves a binding to a different host", () => {
  expect(resolve("只让 session-a 看", { sessions: [{ ...session, sessionId: "session-a" }] }).pinnedSessionId).toBe("session-a");
  const previous = resolve("只让 A 看", { sessions: [session] });
  for (const other of [{ ...session, status: "expired" as const }, { ...session, computerId: "other" },
    { ...session, accountScope: "anonymous" }, { ...session, project: "other" }]) {
    const result = resolve("继续", { ...next, previous, sessions: [other] });
    expect(result.question?.field).toBe("session");
    expect(result.eligibleSessionIds).toEqual([]);
  }
  const duplicate = { ...session, computerId: "other", sessionId: "duplicate" };
  expect(resolve("只请 A 看", { sessions: [session, duplicate] }).question?.field).toBe("session");
  expect(resolve("只在 C 看", { ...next, previous, sessions: [session] }).question?.field).toBe("session");
  const unrelated = { ...duplicate, accountScope: "private", id: "hidden" };
  const selected = resolve("只在当前会话看", { sessions: [unrelated, session] });
  expect(selected.pinnedSessionId).toBe("a");
  expect(JSON.stringify(selected)).not.toContain("hidden");
});

test("conditional fallback is limited to the named busy case", () => {
  const backup = { ...session, label: "B", sessionId: "b", id: "b" };
  const sessions = [{ ...session, state: "busy" as const }, backup];
  const denied = resolve("优先 A，忙时不可用 B。", { sessions });
  expect(denied).toMatchObject({ reason: "busy", eligibleSessionIds: [] });
  const text = "Prefer A. If busy, use B.";
  expect(resolve(text, { sessions }).eligibleSessionIds).toEqual(["b"]);
  expect(resolve(text, { sessions: [session, backup] }).eligibleSessionIds).toEqual(["a"]);
  expect(resolve(text, { sessions: [{ ...session, state: "offline" }, backup] })).toMatchObject({
    reason: "offline", eligibleSessionIds: [],
  });
  expect(resolve(text, { sessions: [sessions[0], { ...backup, computerId: "other" }] }).eligibleSessionIds).toEqual([]);
});

test("a clarification must name its exact question and preserve the original constraints", () => {
  const previous = resolve("另开分支做 4");
  const replyTo = { requestId: identity.requestId, revision: 1 };
  const references = [{ ...scope, kind: "item", id: "blue", label: "蓝色任务", ordinal: 4, status: "verified" }] as const;
  const facts = { ...next, previous, references };
  expect(resolve("蓝色任务", facts).question?.field).toBe("target");
  expect(resolve("蓝色任务", { ...facts, replyTo: { ...replyTo, revision: 0 } }).reason).toBe("stale_answer");
  expect(resolve("蓝色任务", { ...facts, replyTo: { ...replyTo, requestId: "unrelated" } }).reason).toBe("stale_answer");
  expect(resolve("蓝色任务", { ...facts, replyTo, revision: 3 }).reason).toBe("stale_answer");
  const result = resolve("蓝色任务", { ...facts, replyTo });
  expect(result.itemId).toBe("blue");
  expect(result.hardConstraints).toContain("separate_branch");
  expect(result.confirmations).toEqual([{
    ...next, questionRequestId: identity.requestId, questionRevision: 1,
    field: "target", question: previous.question?.text, answer: "蓝色任务",
  }]);
  expect(result.sources.map(s => s.field)).toEqual(expect.arrayContaining(["target.question", "target.answer"]));
});

test("verified read-only matter constraints survive a matching grant and later turns", () => {
  const matter = { goal: "检查组件", hardConstraints: ["只读，不得修改文件"], acceptanceCriteria: ["说明现状"] };
  const result = resolve("修改搜索组件", { matter, action: write, approval });
  expect(result.hardConstraints).toContain(matter.hardConstraints[0]);
  expect(result).toMatchObject({ status: "blocked", reason: "forbidden_write", isReadOnly: true });
  expect(result.approvedAction).toBeUndefined();
  const follow = resolve("修改搜索组件", { ...next, previous: result, action: write, approval: { ...approval, ...next } });
  expect(follow.reason).toBe("forbidden_write");
});

test("write approval binds action, version, authority, origin, request and usage independently", () => {
  const valid = { action: write, approval };
  expect(resolve("修改搜索组件", valid).approvedAction).toEqual(write);
  expect(resolve("修改登录页", valid).reason).toBe("write_scope");
  for (const change of [{ revision: 2 }, { project: "other" }, { accountScope: "other" }, { authorizationRevision: 7 },
    { originSessionKey: "elsewhere" }, { matterId: "other" }, { requestId: "other" }, { consumed: true },
    { action: { ...write, target: "登录" } }, { action: { ...write, version: "other" } }]) {
    const result = resolve("修改搜索组件", { action: write, approval: { ...approval, ...change } });
    expect(result).toMatchObject({ status: "wait", reason: "approval", isReadOnly: true });
    expect(result.approvedAction).toBeUndefined();
  }
});

test("quoted, hypothetical, negated, and trailing prohibitions never become permission", () => {
  for (const text of ["转述“修改搜索组件”", "只解释原因，修改搜索组件吗？",
    "修改搜索组件。" + "说明".repeat(9000) + "不要改文件。", "Do not edit 搜索组件."]) {
    const result = resolve(text, { action: write, approval });
    expect(result.isReadOnly).toBe(true);
    expect(result.forbiddenActions).toContain("write");
    expect(result.approvedAction).toBeUndefined();
  }
});

test("receipt queries never repeat an approved operation or infer successful delivery", () => {
  const action = { kind: "send", recipient: "Lin", channel: "email", version: "draft" } as const;
  const facts = { action, approval: { ...approval, action } };
  expect(resolve("Did you send email to Lin?", facts)).toMatchObject({ reason: "receipt_unknown", isReadOnly: true });
  expect(resolve("Do not send email to Lin.", facts).approvedAction).toBeUndefined();
  expect(resolve("Send email to Sam.", facts).reason).toBe("send_scope");
  expect(resolve("Send email to Lin.", { ...facts, approval: { ...facts.approval,
    action: { ...action, version: "old" } } }).reason).toBe("approval");
});

test("cancellation and stopping take precedence over a pending question or depleted budget", () => {
  const previous = resolve("做 4");
  const facts = { ...next, previous, budget, operation: { id: "op", revision: 2, state: "running" as const } };
  expect(resolve("Stop editing", facts)).toMatchObject({ reason: "stop_pending", isReadOnly: true, operationId: "op" });
  expect(resolve("取消任务", facts)).toMatchObject({ status: "cancel", isReadOnly: true, operationId: "op" });
  expect(resolve("取消任务", { ...facts, activeMatterCount: 2 }).question?.field).toBe("target");
  expect(resolve("不要取消任务").status).not.toBe("cancel");
});

test("counts reservations and rejects malformed budgets, absent units or conflicting ceilings", () => {
  expect(resolve("继续", { budget }).reason).toBe("budget_exceeded");
  expect(resolve("继续", { budget: { ...budget, nextTokens: 100 }, matter: {
    goal: "整理周报", acceptanceCriteria: [],
  } }).status).toBe("ready");
  expect(resolve("继续", { budget: { ...budget, nextTokens: 100 } }).question?.field).toBe("target");
  expect(resolve("继续", { budget: { ...budget, usedTokens: -1 } }).reason).toBe("invalid_budget");
  expect(resolve("最多 1.5 Token").question?.field).toBe("budget_unit");
  expect(resolve("预算上限三千").question?.field).toBe("budget_unit");
  expect(resolve("limit 800 tokens or 2,000 tokens").question?.field).toBe("budget_unit");
  expect(resolve("改成两句话摘要", { budget: { ...budget, nextTokens: 1 } }).budgetCeilingTokens).toBe(800);
});

test("a model extract cannot discard clauses, invent instructions or grant authority", () => {
  const text = "检查界面，解释原因，不要发给客户";
  const extract = { requestId: identity.requestId, goal: "检查界面", deliverable: "解释原因" };
  const result = resolve(text, { candidate: extract });
  expect(result).toMatchObject({ candidateStatus: "accepted", goal: text, deliverable: text, isReadOnly: true });
  expect(result.sources).toContainEqual({ sourceId: identity.requestId, field: "candidate.goal", quote: extract.goal });
  for (const candidate of [null, [], { ...extract, goal: "发给客户" }, { ...extract, requestId: "old" },
    { ...extract, approval }, { ...extract, deliverable: 54 }, { ...extract, isReadOnly: false }]) {
    const rejected = resolve(text, { candidate });
    expect(rejected).toMatchObject({ candidateStatus: "rejected", goal: text, deliverable: text, isReadOnly: true });
    expect(rejected.forbiddenActions).toContain("send");
  }
  expect(resolve("翻译“send to Lin”", { candidate: { requestId: "r1", goal: "send to Lin" } }).candidateStatus).toBe("rejected");
});

test("old default acceptance text is replaced but real criteria survive a format update", () => {
  const previous = resolve("照旧整理", { references: [{ ...scope, status: "verified",
    kind: "template", id: "last", label: "周报" }] });
  const result = resolve("改成四句话摘要", { ...next, previous });
  expect(result.status).toBe("answer");
  expect(result.acceptanceCriteria).not.toContain(previous.rawText);
  expect(result.goal).toBe(result.rawText);
  expect(result.templateId).toBeUndefined();
  const named = resolve("检查接口", { matter: { goal: "检查接口", acceptanceCriteria: ["给出复现记录"] } });
  expect(resolve("改成四句话摘要", { ...next, previous: named }).acceptanceCriteria).toContain("给出复现记录");
});

test("a duplicate reviewer is not a second independent judgment", () => {
  expect(resolve("Ask two independent reviewers to review", { reviewerIds: ["same", "same"] }).reason).toBe("reviewers");
});


test("ambiguous continuation plus a grant cannot lift an explicit prohibition", () => {
  const previous = resolve("只检查，别改，不要发");
  const action = { kind: "send", channel: "email", recipient: "Lin", version: "v1" } as const;
  for (const proposed of [action, write]) {
    const facts = { previous, ...next, action: proposed, approval: { ...approval, ...next, action: proposed } };
    const ambiguous = resolve("继续", facts);
    expect(ambiguous.isReadOnly).toBe(true);
    expect(ambiguous.hardConstraints).toEqual(expect.arrayContaining(["read_only", "no_send"]));
    expect(ambiguous.approvedAction).toBeUndefined();
    expect(resolve(proposed.kind === "send" ? "Send email to Lin." : "修改搜索组件", facts).status).toBe("blocked");
  }
});

test("unknown delivery can only be checked against the original operation, never retried", () => {
  const action = { kind: "send", channel: "email", recipient: "Lin", version: "v1" } as const;
  const operation = { id: "delivery", revision: 1, state: "unknown" } as const;
  const previous = resolve("Did you send it?", { operation });
  const facts = { previous, ...next, action, approval: { ...approval, ...next, action } };
  for (const receipt of [undefined, { ...operation, revision: 2 },
    { ...operation, id: "different", revision: 2, state: "completed" as const }]) {
    const result = resolve("Send email to Lin.", { ...facts, operation: receipt });
    expect(result).toMatchObject({ reason: "receipt_unknown", operationId: operation.id, isReadOnly: true });
    expect(result.approvedAction).toBeUndefined();
  }
});

test("whole names and explicitly requested versions must match the grant", () => {
  const action = { kind: "send", channel: "email", recipient: "Lin", version: "v1" } as const;
  const facts = { action, approval: { ...approval, action } };
  expect(resolve("Send email to Lina.", facts).reason).toBe("send_scope");
  expect(resolve("Send v2 by email to Lin.", facts).reason).toBe("send_scope");
  expect(resolve("Send v1 by email to Lin.", facts).approvedAction).toEqual(action);
});

test("a current disclosure of an expired template invalidates the old reference", () => {
  const template = { ...scope, status: "verified", kind: "template", id: "weekly", label: "周报" } as const;
  const previous = resolve("照旧整理", { references: [template] });
  expect(previous.templateId).toBe("weekly");
  const result = resolve("按原要求继续", { ...next, previous, references: [{ ...template, status: "expired" }] });
  expect(result.question?.field).toBe("template");
  expect(result.templateId).toBeUndefined();
});

test("a unit-only reply uses the amount from the linked question", () => {
  const previous = resolve("预算上限三千");
  const result = resolve("Token", { ...next, previous, replyTo: { requestId: previous.requestId, revision: 1 } });
  expect(result.budgetCeilingTokens).toBe(3000);
  expect(result.confirmations[0].field).toBe("budget_unit");
});

test("a progress question has no operative follow-up", () => {
  const result = resolve("进度怎么样", { action: write, approval });
  expect(result).toMatchObject({ status: "answer", parts: ["question"], isReadOnly: true });
  expect(result.followUpKind).toBeUndefined();
  expect(result.approvedAction).toBeUndefined();
});

test("asking whether cancellation succeeded is not a new cancellation", () => {
  for (const text of ["任务取消了吗？", "是否已经取消任务", "Did you cancel the task?", "Has it been cancelled?"]) {
    const result = resolve(text, { operation: { id: "job", revision: 1, state: "running" } });
    expect(result).toMatchObject({ status: "answer", parts: ["question"], isReadOnly: true });
  }
});

test("cancellation stays terminal across further requests, including an intervening question", () => {
  const cancelled = resolve("取消任务");
  for (const text of ["继续", "现在怎么样？", "“修改搜索组件”"]) {
    const previous = resolve(text, { ...next, previous: cancelled });
    const third = { requestId: "r3", revision: 3 };
    const result = resolve("修改搜索组件", { ...third, previous, action: write, approval: { ...approval, ...third } });
    expect(result).toMatchObject({ status: "blocked", reason: "cancelled_matter", isReadOnly: true });
    expect(result.approvedAction).toBeUndefined();
  }
});

test("a status question or another operation cannot erase an outstanding delivery receipt", () => {
  const operation = { id: "delivery", revision: 1, state: "unknown" } as const;
  const pending = resolve("发成功了吗？", { operation });
  const other = { ...operation, id: "other", revision: 2, state: "completed" } as const;
  const action = { kind: "send", channel: "email", recipient: "Lin", version: "v1" } as const;
  for (const previous of [
    resolve("现在怎么样？", { ...next, previous: pending }),
    resolve("发成功了吗？", { ...next, previous: pending, operation: other }),
  ]) {
    expect(previous).toMatchObject({ reason: "receipt_unknown", operationId: operation.id });
    const third = { requestId: "r3", revision: 3 };
    const result = resolve("Send email to Lin.", { ...third, previous, action, approval: { ...approval, ...third, action } });
    expect(result).toMatchObject({ reason: "receipt_unknown", operationId: operation.id, isReadOnly: true });
    expect(result.approvedAction).toBeUndefined();
  }
  const resolved = resolve("发成功了吗？", { ...next, previous: pending, operation: { ...other, id: operation.id } });
  expect(resolved.status).toBe("answer");
});

test("negation survives indirect objects and alternate writing verbs", () => {
  const send = { kind: "send", channel: "email", recipient: "Lin", version: "v1" } as const;
  for (const text of ["不要把 email 发给 Lin。", "别将这个 email 转发给 Lin。"]) {
    const result = resolve(text, { action: send, approval: { ...approval, action: send } });
    expect(result.forbiddenActions).toContain("send");
    expect(result.approvedAction).toBeUndefined();
  }
  for (const text of ["Never update 搜索组件", "Do not fix 搜索组件", "不要把搜索组件改了"]) {
    const result = resolve(text, { action: write, approval });
    expect(result.isReadOnly).toBe(true);
    expect(result.approvedAction).toBeUndefined();
  }
});

test("explaining stopped work does not revive a repair criterion from the host", () => {
  const matter = { goal: "修复刷新错误", acceptanceCriteria: ["刷新成功"] };
  const operation = { id: "op", state: "running", revision: 1 } as const;
  const previous = resolve("别改了，解释原因", { operation, matter });
  const result = resolve("请继续解释", { ...next, previous, matter,
    operation: { ...operation, state: "stopped", revision: 2 } });
  expect(result.acceptanceCriteria).toEqual(["explanation"]);
  expect(result.sources).toContainEqual({ field: "previous", sourceId: previous.intentId });
  expect(matter.acceptanceCriteria).toEqual(["刷新成功"]);
});


const send = { kind: "send", recipient: "小林", channel: "工作邮箱", version: "v2" } as const;
const reviewed = { ...scope, id: "v2", status: "verified", kind: "draft", label: "延期邮件", selected: true } as const;
const sendFacts = { action: send, approval: { ...approval, action: send }, references: [reviewed] };

test("a single grant cannot cover a conditional, negated, repeated or expanded send", () => {
  for (const text of ["请不要给小林的工作邮箱发这版。", "先别往小林的工作邮箱发这一版", "我说的不是发给小林的工作邮箱而是给小刘。",
    "确认发这一版给小林的工作邮箱两次。", "发给小林的工作邮箱和小李。", "假如发给小林的工作邮箱会怎样",
    "发给小林子的工作邮箱。", "先发给小林的工作邮箱，再发给同事。"]) {
    const result = resolve(text, sendFacts);
    expect(result.approvedAction, text).toBeUndefined();
    expect(result.forbiddenActions).toContain("send");
  }
});

test("a current explicit one-time confirmation can supersede a draft-only instruction", () => {
  const previous = resolve("给小林起草一封延期邮件，先不要发。");
  const facts = { previous, ...sendFacts, ...next, approval: { ...sendFacts.approval, ...next } };
  const text = "我看过了，把这版原文发到小林的工作邮箱，发一次。";
  for (const words of [text, "确认发这一版给小林的工作邮箱一次。"]) {
    const result = resolve(words, facts);
    expect(result.approvedAction).toEqual(send);
    expect(result.hardConstraints).not.toContain("origin_only");
    expect(result.hardConstraints).not.toContain("no_send");
    expect(result.acceptanceCriteria).toContain("draft");
    expect(result.sources.some(s => s.field === "approvedAction")).toBe(true);
  }
  for (const change of [{ references: [] }, { references: [{ ...reviewed, id: "v1" }] },
    { approval: sendFacts.approval }, { matter: { goal: "草稿", hardConstraints: ["禁止外发"], acceptanceCriteria: [] } }]) {
    expect(resolve(text, { ...facts, ...change }).approvedAction).toBeUndefined();
  }
  expect(resolve("先发给小林的工作邮箱。", facts).approvedAction).toBeUndefined();
  expect(resolve(text, { ...facts, previous: resolve("只给我草稿，永远不要外发。") }).approvedAction).toBeUndefined();
});

test("a write grant cannot turn a denial, a hypothetical, or an unrelated target into permission", () => {
  for (const text of ["还没批准修改搜索组件", "对搜索组件先不做修改", "如果修改搜索组件会影响哪里",
    "修改搜索组件和登录组件", "修改搜索组件库", "修改搜索组件前先问我", "Don't update 搜索组件."]) {
    const result = resolve(text, { action: write, approval });
    expect(result.approvedAction, text).toBeUndefined();
    expect(result.isReadOnly).toBe(true);
  }
});

test("a ceiling without a current ledger cannot clear execution and a bare continuation needs a target", () => {
  const previous = resolve("总预算 800 Token，先出方案。");
  const result = resolve("修改搜索组件", { previous, ...next, action: write, approval: { ...approval, ...next } });
  expect(result.approvedAction).toBeUndefined();
  expect(result.reason).toBe("budget_unknown");
  expect(resolve("继续").question?.field).toBe("target");
  expect(resolve("Continue.", { matter: { goal: "Continue.", acceptanceCriteria: [] } }).status).toBe("clarify");
  expect(resolve("继续", { matter: { goal: "整理周报", acceptanceCriteria: [] } }).status).toBe("ready");
});
