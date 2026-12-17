import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import fixture from "./fixtures/planning-intent.json";
import {
  toPortableHandoffV1, fromPortableHandoffV1, taskCard, attachApprovalGrantAndResume, buildBridgeAdmissionPrecondition, buildCo17UsageFromPortableRaw, canonicalJsonStringify,
  computeAcceptancePlanDigest, computePortableUsage1x8x, DispatchDecisionEngine, Ledger, parseVerdict,
  planDeterministicExecutionV2, proposalFromPlan, SchedulerKernel, sha256Hex, Tide, validateStepApprovalGrant7Checks,
  verifyBridgeAdmissionPrecondition, scopesConflict, withReview,
  type ApprovalGrant, type ExecutionPlanV2, type PlannerContextFromHost, type StructuredIntentFrom03,
  type TaskBudgetPort, type StepRunOptions, type StepRunEvent,
} from "../src/index.js";

const engines = ["cc", "codex"] as const;
const now = 100;
const ctx: PlannerContextFromHost = {
  taskId: "task", maxRedoLimit: 2, reworkCount: 0, activePledges: [],
  hostAuth: {
    userId: "user", accountScope: null, projectKey: "project", authorizedComputerIds: ["local"], defaultComputerId: "local",
    authorizedEngines: engines, currentAuthorizationRevision: 1, currentLearningRevocationVersion: 1, learningConsentMode: "off",
  },
  engineCapabilities: { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: engines, supportsTurnEndBrief: () => true },
  availablePlannerEngines: engines.map(engine => ({ engine, healthy: true, authStatus: "ok" })),
  budget: { readonlyView: () => ({ budgetGeneration: 1, maxTokens: 100000, remainingTokens: 100000, usedTokens: 0, reservedTokens: 0 }) } as TaskBudgetPort,
};
const plan = (overrides: Partial<StructuredIntentFrom03> = {}, context = ctx) =>
  planDeterministicExecutionV2({ ...fixture, ...overrides }, context, now, { targetScope: ["src/a.ts"] });
const write = { isReadOnly: false, hardConstraints: [], explicitCollaboration: { requiresConfirmBeforeWrite: true } };

test("a budget hold blocks resolved 03 work but preserves legacy approval replanning", () => {
  const context = { ...ctx, budget: { ...ctx.budget, readonlyView: (id: string) =>
    ({ ...ctx.budget.readonlyView(id), halted: true }) } };
  expect(plan({ status: "ready" }, context).steps).toEqual([]);
  expect(plan({}, context).topology).toBe("direct_single");
});

test.each(["wait", "blocked", "clarify"] as const)("03 %s cannot dispatch even with a complete goal", status => {
  const p = plan({ status, clarified: true, question: { text: "使用哪个会话？" } });
  expect(p.topology).toBe("clarify_needed");
  expect(p.steps).toEqual([]);
  if (status === "clarify") expect(p.clarificationQuestions).toEqual(["使用哪个会话？"]);
});
const auth = { ...ctx.hostAuth, currentAuthorizationRevision: 2 };
function grantFor(p: ExecutionPlanV2, index = 0): ApprovalGrant {
  return {
    grantKind: "step_execution", grantedBy: "user", grantId: "approved", accountScope: null,
    operationId: p.steps[index].operationId, authorizationRevision: 2, matterId: p.matterId, matterRevision: p.matterRevision,
    allowedScope: ["./src/a.ts"], expiresAt: now + 10, grantedAt: now,
  };
}

test.each(["oauth_expired", "down", "rate_limited"] as const)("P01 L03 U01 fallback and pin %s", authStatus => {
  const failed = { engine: "cc" as const, healthy: false, authStatus };
  const context = { ...ctx, availablePlannerEngines: [failed, ctx.availablePlannerEngines[1]] };
  const p = plan({}, context);
  expect(p.plannerEngineUsed).toBe("codex");
  expect(p.plannerReceipts[0]).toMatchObject({ operationId: expect.stringMatching(/^op-plan-/), participantId: "planner:cc", tokens: null, usageIncomplete: true });
  expect(plan({ pinnedEngine: "cc", allowEngineFallback: false }, context)).toMatchObject({
    topology: "blocked_no_planner", blockedDetail: { failedEngine: "cc", reason: authStatus, triedEngines: ["cc"] },
  });
  expect(plan({}, { ...ctx, availablePlannerEngines: [failed] }).plannerEngineUsed).toBe("deterministic_rule");
});

test.each(["N01 比较标题", "N02 计算乘积", "N03 写摘要", "N04 整理日程", "N05 翻译短句"])("P02 L06 %s", goal => {
  const p = plan({ goal, rawText: goal });
  expect(p.topology).toBe("direct_single");
  expect(p.steps).toHaveLength(1);
  expect(p.steps[0].readOnly).toBe(true);
  expect(p.aggregationMode).toBe("direct_reply");
});

test("P03 U03 C01 explicit judgments override the small lookup shortcut", () => {
  const collab = { requiresHeterogeneousReviewer: true, minIndependentJudgments: 2 };
  expect(plan({ explicitCollaboration: collab }).topology).toBe("clarify_needed");
  const pool = [...engines, "cursor"] as const;
  const p = plan({ explicitCollaboration: collab }, { ...ctx, hostAuth: { ...ctx.hostAuth, authorizedEngines: pool },
    engineCapabilities: { ...ctx.engineCapabilities, schedulerEngines: pool, deliverableEngines: pool } });
  expect(new Set(p.steps.map(s => s.pinnedEngine)).size).toBe(3);
  expect(p.topology).toBe("single_with_review");
  expect(p.expectedParticipants).toHaveLength(3);
  expect(new Set(p.expectedParticipants).size).toBe(3);
  expect(p.acceptanceSteps[0]).toMatchObject({ minIndependentJudgments: 2, excludeReviewerEngines: ["cc"],
    requiredEvidenceKinds: expect.arrayContaining(["independent_reviewer_agent"]) });
  expect(p.steps.slice(1).every(s => s.pinnedEngine !== "cc" && s.excludeEngines.includes("cc"))).toBe(true);
  expect(withReview(proposalFromPlan(plan()), 0, collab).steps[1].kind).toBe("review");
  expect(plan({ clarified: false }).topology).toBe("clarify_needed");
  expect(planDeterministicExecutionV2({ ...fixture, ...write }, ctx).topology).toBe("clarify_needed");
});

test("P04 C02 parallel workers, overlapping globs, live and expired pledges", () => {
  const team = { ...fixture, ...write, explicitCollaboration: { requestedTopology: "team" as const } };
  const build = (targetScope: string[], expiresAt = now) => planDeterministicExecutionV2(team, {
    ...ctx, activePledges: [{ lockedPaths: ["src/**"], expiresAt, pledgeId: "lock", holderStepId: "other" }],
  }, now, { targetScope });
  const approve = (p: ExecutionPlanV2) => {
    const grants = p.steps.map(s => ({ ...grantFor(p, s.index), grantId: s.stepId, allowedScope: s.touchScope }));
    const partial = attachApprovalGrantAndResume(p, grants[0], auth, now);
    expect(partial.topology).toBe("awaiting_user_confirmation");
    expect(verifyBridgeAdmissionPrecondition(buildBridgeAdmissionPrecondition(partial.steps[0], partial), auth, now, true)).toBe(false);
    const pre = buildBridgeAdmissionPrecondition(partial.steps[0], partial);
    const dispatch = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined }, hostAuth: () => auth,
      now: () => now, resolveOperation: () => ({ admissionPrecondition: pre, taskId: "task", computerId: "local", sessionId: null, prompt: "go" }) });
    const deliver = vi.fn();
    expect(() => dispatch.decide({ taskId: "task", prompt: "go", workspaceDir: pre.step.workspaceDir,
      admissionPrecondition: pre, deliver })).toThrow("dispatch_admission_denied");
    expect(deliver).not.toHaveBeenCalled();
    expect(() => attachApprovalGrantAndResume(partial, grants[1], auth, now)).toThrow();
    return attachApprovalGrantAndResume(partial, grants.map(g => ({ ...g, authorizationRevision: 3, grantId: "new-" + g.grantId })),
      { ...auth, currentAuthorizationRevision: 3 }, now);
  };
  const parallel = approve(build(["src/a.ts", "docs/b.md"]));
  expect(parallel.topology).toBe("parallel_dag");
  expect(parallel.aggregationMode).toBe("single_summary");
  for (const scope of ["src/**", "src", "./src/a.ts", "src/*.ts"]) {
    const serial = approve(build([scope, "src/a.ts"]));
    expect(serial.topology).toBe("serial_pipeline");
    expect(serial.steps[1].inputs).toEqual([0]);
  }
  expect(build(["src/a.ts", "b"], now + 1)).toMatchObject({ topology: "clarify_needed", clarificationQuestions: [expect.stringMatching(/src.*lock/)] });
});

test("P05 L04 C01 a concrete boundary counterexample overrides a rubber stamp", () => {
  const shipping = (n: number) => n > 5 ? 0 : 10;
  const result = parseVerdict("结论：通过\nfailingInput: 5\nexpected: 0\nactual: " + shipping(5));
  expect(result).toMatchObject({ pass: false, counterexample: { failingInput: "5", expected: "0", actual: "10" } });
});

test("P06 C05 U04 cancellation, scope shrink, new operations and bounded rework", () => {
  const old = plan({ goal: "写邮件和日程" });
  const currentMatter = { matterId: old.matterId, currentRevision: 1, activeStepIds: [old.steps[0].stepId], activePlanId: old.planId };
  const context = { ...ctx, currentMatter };
  const revised = plan({ goal: "仅三行日程", followUpKind: "constraint_update" }, context);
  expect(revised.steps[0]).toMatchObject({ cancelledInRevision: 2, requiredForAcceptance: false });
  expect(revised.acceptanceSteps[0].requiredForAcceptance).toBe(false);
  expect(proposalFromPlan(revised).steps.map(s => s.act)).toEqual(["仅三行日程"]);
  expect(plan({ followUpKind: "cancel", clarified: false }, context).topology).toBe("cancelled_by_revision");
  const ticket = { matterId: old.matterId, fromMatterRevision: 1, failedStepIds: currentMatter.activeStepIds,
    failedCriteria: ["missing"], requiresNewOperationIds: true as const };
  const redo = plan({ followUpKind: "rework" }, { ...context, reworkTicket: ticket });
  expect(redo.steps.at(-1)?.operationId).not.toBe(old.steps[0].operationId);
  expect(redo.acceptancePlanDigest).not.toBe(old.acceptancePlanDigest);
  expect(plan({}, { ...context, reworkCount: 2 }).topology).toBe("blocked_max_redo");
});

test("P07 deterministic CO-17 accounting contract for acceptance digest and 1x/8x readings", () => {
  for (const text of ["", "abc", "字符🌏".repeat(100), "a".repeat(56)]) {
    expect(sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
  }
  const p = plan({ explicitCollaboration: { requiresIndependentReview: true } });
  const { matterId, matterRevision, expectedParticipants, acceptanceSteps } = p;
  expect(p.acceptancePlanDigest).toBe(sha256Hex(canonicalJsonStringify({ matterId, matterRevision, expectedParticipants, acceptanceSteps })));
  expect(computeAcceptancePlanDigest({ ...p, expectedParticipants: [...expectedParticipants].reverse() })).not.toBe(p.acceptancePlanDigest);
  expect(computeAcceptancePlanDigest({ ...p, acceptanceSteps: acceptanceSteps.map(s => ({ ...s, minIndependentJudgments: 3 })) })).not.toBe(p.acceptancePlanDigest);
  for (const included of [true, false]) {
    const raw = { uncachedInput: 10, cacheRead: 1000, cacheWrite: 20, output: included ? 15 : 10, reasoning: 5,
      reasoningIncludedInOutput: included, dedupStrategy: "raw_event" as const };
    expect(buildCo17UsageFromPortableRaw(raw)).toEqual({ input: 1030, cached: 1000, output: 15, reasoning: 5 });
    expect(computePortableUsage1x8x("codex", raw)).toEqual({ budget1x: 145, billing8x: 250 });
    expect(computePortableUsage1x8x("cc", raw).billing8x).toBeNull();
  }
});

test("P08 U02 freeze, reject forged grants, resume once through dispatch and reject revocation", () => {
  const p = plan(write);
  const grant = grantFor(p);
  expect(p.topology).toBe("awaiting_user_confirmation");
  const resumed = attachApprovalGrantAndResume(p, grant, auth, now);
  const s = resumed.steps[0];
  expect(Object.isFrozen(s.approvalGrant?.allowedScope)).toBe(true);
  expect(s).toMatchObject({ expectedAuthorizationRevision: 2, operationId: p.steps[0].operationId, matterRevision: 1 });
  expect(p.steps[0].approvalGrant).toBeNull();
  for (const patch of [{ grantedBy: "policy_auto" }, { grantKind: "budget_override" }, { expiresAt: now }, { matterId: "other" },
    { matterRevision: 2 }, { operationId: "other" }, { accountScope: "other" }, { allowedScope: ["src/../src/a.ts"] },
    { allowedScope: ["src/b"] }, { authorizationRevision: 1 }]) {
    const bad = { ...grant, ...patch } as ApprovalGrant;
    expect(validateStepApprovalGrant7Checks(s, bad, auth, now)).toBe(false);
    expect(() => attachApprovalGrantAndResume(p, bad, auth, now)).toThrow();
  }
  const pre = buildBridgeAdmissionPrecondition(s, resumed);
  expect(verifyBridgeAdmissionPrecondition(pre, auth, now, false)).toBe(false);
  expect(verifyBridgeAdmissionPrecondition({ ...pre, idleOnly: false } as any, auth, now, true)).toBe(false);
  let live = auth;
  const dispatch = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined }, resolveOperation: () => ({ admissionPrecondition: pre, prompt: "go", taskId: "task", computerId: "local", sessionId: null }), hostAuth: () => live, now: () => now });
  const deliver = vi.fn((target: import("../src/dispatch.js").DeliveryTarget) => {
    target.beforeSend!();
    return { status: "delivered" as const, deliveryId: "physical", sessionId: "new", computerId: "local",
      nativeTurnId: "turn", engine: target.engine, operationId: target.operationId, dispatchId: target.dispatchId };
  });
  const req = { taskId: "task", prompt: "go", workspaceDir: ".", admissionPrecondition: pre, deliver };
  expect(() => dispatch.decide({ ...req, admissionPrecondition: buildBridgeAdmissionPrecondition(p.steps[0]) })).toThrow();
  const refused = dispatch.decide({ ...req, availableEngines: [] });
  expect(refused.status).toBe("target_unavailable");
  const sent = dispatch.decide(req);
  expect(sent.record.dispatchId).not.toBe(refused.record.dispatchId);
  expect(sent.record.operationId).toBe(s.operationId);
  expect(sent.status).toBe("dispatched");
  expect(sent.record.delivery?.deliveryId).toBe("physical");
  expect(() => dispatch.decide({ ...req, prompt: "different" })).toThrow();
  expect(() => dispatch.decide({ ...req, taskId: "other" })).toThrow();
  dispatch.decide(req);
  expect(deliver).toHaveBeenCalledTimes(1);
  live = { ...auth, currentAuthorizationRevision: 3 };
  expect(() => dispatch.decide(req)).toThrow();
});

async function kernelFixture(reply: (run: StepRunOptions, n: number) => StepRunEvent | Promise<StepRunEvent>,
  intent?: StructuredIntentFrom03, context = ctx, text = "任务", verifyDelivery?: (criteria: readonly string[], body: string) => boolean | null) {
  const root = mkdtempSync(path.join(os.tmpdir(), "planning-kernel-"));
  const ledger = new Ledger(null);
  const tide = new Tide(ledger, {}, () => now);
  const calls: StepRunOptions[] = [];
  const reports: string[] = [];
  const kernel = new SchedulerKernel(ledger, tide, {
    root, verifyDelivery, now: () => now, readOnlyEngines: [...context.hostAuth.authorizedEngines], reportOnce: report => ({ written: true, actualMessageCountForReportId: reports.push(report.text) }),
    ...(intent && { planning: () => ({ intent, context, inputs: { targetScope: ["src/a.ts"] } }) }),
    run: run => {
      const n = calls.push(run) - 1;
      return { stop() {}, done: Promise.resolve(reply(run, n)).then(result => result.kind !== "done" ? result :
        { nativeSessionId: "fixture-session-" + n, nativeTurnId: "fixture-turn-" + n, deliveryId: "fixture-delivery-" + n, ...result }) };
    },
  });
  kernel.setMode("auto");
  const work = await kernel.create(intent?.rawText ?? text);
  return { kernel, work, calls, ledger, reports, async close() { await kernel.shutdown(); rmSync(root, { recursive: true, force: true }); } };
}
const done = (text: string): StepRunEvent => ({ kind: "done", text, usage: null, costUsd: null });

test.each(["down", "limit", "error"] as const)("L03 kernel retries %s on a different engine", async kind => {
  const f = await kernelFixture((_run, n) => n === 0 ? { kind, text: "oauth_expired", until: null } :
    n === 1 ? done(JSON.stringify({ title: "计划", order: { goal: "目标", scope: [] },
      steps: [{ kind: "research", act: "查", size: "S", inputs: [], brief: "查", acceptance: "查" }] })) : done("42"));
  try {
    await vi.waitFor(() => expect(f.work.plannerReceipts).toHaveLength(2));
    expect(f.calls[0].engine).not.toEqual(f.calls[1].engine);
    expect(f.work.plannerReceipts?.[0]).toMatchObject({ participantId: "planner:" + f.calls[0].engine, tokens: null });
    expect(f.work.changes[0].text).toContain("oauth_expired");
    expect(f.work).toMatchObject({ usageIncomplete: true, used: null });
  } finally { await f.close(); }
});

test("P05 P06 L04 kernel replays a concrete counterexample with new operations then stops", async () => {
  const f = await kernelFixture(run => done(run.engine === "cc" ? "42" :
    "结论：不通过\nfailingInput: 5\nexpected: 0\nactual: 10"), { ...fixture, explicitCollaboration: { requiresIndependentReview: true } });
  try {
    await vi.waitFor(() => expect(f.work.executionPlan?.topology, f.work.error).toBe("blocked_max_redo"));
    expect(f.work.reworkTicket?.counterexample).toContain("failingInput");
    expect(f.calls.map(c => c.engine)).toEqual(["cc", "codex", "cc", "codex"]);
    expect(f.calls[2].prompt).toContain("expected");
    expect(new Set(f.calls.map(c => c.admissionPrecondition?.step.operationId)).size).toBe(4);
  } finally { await f.close(); }
});

test("C05 kernel discards stale mail after a scope revision", async () => {
  const f = await kernelFixture(() => done("三行"), { ...fixture, ...write });
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("waiting_you"));
    const old = f.work.executionPlan!;
    const grant = grantFor(old);
    const next = f.kernel.revisePlan(f.work.id, {
      intent: { ...fixture, rawText: "只要日程", goal: "只要日程", acceptanceCriteria: ["精确输出 三行"], followUpKind: "constraint_update" },
      context: { ...ctx, currentMatter: { matterId: old.matterId, currentRevision: 1, activePlanId: old.planId, activeStepIds: [] } },
    });
    expect(next.steps[0].cancelledInRevision).toBe(2);
    expect(() => f.kernel.resumeApproved(f.work.id, grant)).toThrow();
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].readOnly).toBe(true);
    expect(f.calls[0].prompt).toContain("只要日程");
  } finally { await f.close(); }
});

test("C02 two independent readers enter before either returns and complete once", async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const f = await kernelFixture(async run => { await barrier; return done("42"); },
    { ...fixture, goal: "cc", deliverable: "codex", explicitCollaboration: { requestedTopology: "team" } });
  try {
    await vi.waitFor(() => expect(f.calls).toHaveLength(2), { timeout: 5000 });
    expect(new Set(f.calls.map(run => run.engine)).size).toBe(2);
    release();
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
    expect(f.work.executionPlan?.aggregationMode).toBe("single_summary");
    f.kernel.tick();
    expect(f.reports).toEqual([expect.stringMatching(/cc[\s\S]*codex/)]);
    expect(f.ledger.all().filter(e => e.type === "work.done")).toHaveLength(1);
    expect(f.calls).toHaveLength(2);
  } finally { release(); await f.close(); }
});

test("L03 timed out planner retains usage and identifies both attempted engines", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "planning-timeout-"));
  const ledger = new Ledger(null);
  let first = true;
  const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}), {
    root, limits: { planMs: 5 }, readOnlyEngines: engines,
    run: () => {
      if (!first) return { done: Promise.resolve({ kind: "error", text: "oauth_expired" }), stop() {} };
      first = false;
      let finish!: (result: StepRunEvent) => void;
      return { done: new Promise<StepRunEvent>(r => { finish = r; }), stop() {
        finish({ kind: "error", text: "stopped", usageIncomplete: true, nativeSessionId: "native", usage: { input: 30, cacheRead: 100, cacheWrite: 1, output: 4 } });
      } };
    },
  });
  try {
    const work = await kernel.create("timeout");
    await vi.waitFor(() => expect(work.status).toBe("failed"));
    expect(work.error).toMatch(/oauth_expired.*triedEngines=(cc,codex|codex,cc)/);
    expect(work.plannerReceipts?.map(r => r.tokens)).toEqual([45, null]);
    expect(work.plannerReceipts?.[0]).toMatchObject({ nativeSessionId: "native", usageIncomplete: true, budgetGeneration: 1 });
  } finally { await kernel.shutdown(); rmSync(root, { recursive: true, force: true }); }
});

test("P02 kernel deduplicates a replayed request across scratch directories", async () => {
  const f = await kernelFixture(() => done("42"), fixture);
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("done"));
    const duplicate = await f.kernel.create(fixture.rawText);
    await vi.waitFor(() => expect(duplicate.status).toBe("failed"));
    expect(duplicate.error).toContain("duplicate_or_stale_matter");
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

test("first planning never imports confirmation from intent, even with a matching operation and revision", () => {
  const original = plan(write);
  const initialApprovalGrant = { ...grantFor(original), authorizationRevision: ctx.hostAuth.currentAuthorizationRevision };
  const first = plan({ ...write, initialApprovalGrant });
  expect(first.topology).toBe("awaiting_user_confirmation");
  expect(first.steps[0].approvalGrant).toBeNull();
  expect(first.steps[0].operationId).toBe(original.steps[0].operationId);
});

test("approval binds the complete executable snapshot and its ordered acceptance projection", () => {
  const p = plan(write);
  const grant = grantFor(p);
  for (const patch of [{ brief: "changed" }, { workspaceDir: "/other" }, { touchScope: ["src/b.ts"] },
    { acceptanceCriteria: [] }, { role: "worker" }, { inputs: [0] }, { pinnedEngine: "codex" }, { forbiddenActions: [] }]) {
    const altered = { ...p, steps: [{ ...p.steps[0], ...patch }] } as ExecutionPlanV2;
    expect(() => attachApprovalGrantAndResume(altered, grant, auth, now)).toThrow();
  }
  expect(() => attachApprovalGrantAndResume({ ...p, steps: [...p.steps, ...p.steps] }, grant, auth, now)).toThrow();
});

test("scope projection is lossless and grant patterns use executor semantics", () => {
  const paths = [...Array.from({ length: 21 }, (_, i) => "src/" + i + ".ts"), "长".repeat(205) + "，路径.txt"];
  const p = planDeterministicExecutionV2({ ...fixture, ...write }, ctx, now, { targetScope: paths });
  expect(proposalFromPlan(p).order?.scope).toEqual(paths);
  expect(scopesConflict(["src/"], ["src2/index.ts"])).toBe(false);
  const source = plan(write);
  for (const pattern of ["src/*.ts", "src/*", "src/**", "src/"]) {
    const grant = { ...grantFor(source), allowedScope: [pattern] };
    expect(attachApprovalGrantAndResume(source, grant, auth, now).steps[0].approvalGrant).toEqual(grant);
  }
  const tampered = { ...source.steps[0], kind: "external" as const, requiresConfirmBeforeSideEffect: false, readOnly: true };
  expect(verifyBridgeAdmissionPrecondition(buildBridgeAdmissionPrecondition(tampered), ctx.hostAuth, now, true)).toBe(false);
  expect(() => attachApprovalGrantAndResume(source, { ...grantFor(source), accountScope: "other" }, { ...auth, accountScope: "other" }, now)).toThrow();
});

test.each([
  "failingInput=[5,1]\nexpected=[0,0]\nactual=[0,10]",
  "**failingInput**: x,y\n**expected**: left,right\n**actual**: left,wrong",
  JSON.stringify({ failingInput: { a: 1 }, expected: { x: [1,2] }, actual: { x: [1,3] } }),
  "\x60\x60\x60json\n" + JSON.stringify([{ failingInput: 4, expected: 1, actual: 1 }, { failingInput: 5, expected: 0, actual: 1 }]) + "\n\x60\x60\x60",
])("P05 detects structured counterexamples inside passing verdicts %s", evidence => {
  expect(parseVerdict("结论：通过\n" + evidence)).toMatchObject({ pass: false, counterexample: expect.anything() });
});

test("P01 deterministic planner reaches an authorized execution engine and preserves logical identity", async () => {
  const context = { ...ctx, availablePlannerEngines: [{ engine: "cc" as const, healthy: false, authStatus: "down" as const }] };
  const f = await kernelFixture(() => done("42"), fixture, context);
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
    expect(f.calls[0].engine).toBe("codex");
    expect(f.work.executionPlan?.steps[0].operationId).toEqual(plan().steps[0].operationId);
    expect(f.work.executionPlan?.steps[0].stepId).not.toEqual(plan().steps[0].stepId);
  } finally { await f.close(); }
});

test("P06 a separate Work cancels the whole older matter before late completion", async () => {
  let release!: (event: StepRunEvent) => void;
  const intent: StructuredIntentFrom03 = { ...fixture };
  const context = { ...ctx };
  const f = await kernelFixture(() => new Promise(resolve => { release = resolve; }), intent, context);
  try {
    await vi.waitFor(() => expect(f.calls.length).toBe(1));
    const old = f.work.executionPlan!;
    context.currentMatter = { matterId: old.matterId, currentRevision: 1, activePlanId: old.planId, activeStepIds: [old.steps[0].stepId] };
    intent.followUpKind = "cancel";
    const cancellation = await f.kernel.create("cancel");
    await vi.waitFor(() => expect(cancellation.status).toBe("cancelled"));
    expect(f.work.steps.some(step => step.status === "run")).toBe(false);
    release(done("交回：late"));
    await f.kernel.shutdown();
    expect(f.work.status).toBe("cancelled");
    expect(f.ledger.all().some(e => e.type === "work.done" || e.type === "step.done")).toBe(false);
  } finally { release?.(done("late")); await f.close(); }
});

test.each(["first", "last"])("P06 failed first dependency revalidates the entire team with step ID %s", async position => {
  const f = await kernelFixture((run, n) => {
    if (run.admissionPrecondition?.step.role === "reviewer") return done(n === 2
      ? "结论：不通过\n" + (position === "first" ? "failedStepId: " + fixture.goal + "\n" : "") +
        "failingInput: 5\nexpected: 0\nactual: 10" + (position === "last" ? "\nfailedStepId: " + fixture.goal : "") : "结论：通过\nchecks: " +
        JSON.stringify(JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]).map((item: object) => ({ ...item, expected: "42", actual: "42" }))));
    return done("42");
  }, { ...fixture, explicitCollaboration: { requestedTopology: "team", requiresIndependentReview: true } }, {
    ...ctx, hostAuth: { ...ctx.hostAuth, authorizedEngines: [...engines, "cursor"] },
    engineCapabilities: { ...ctx.engineCapabilities, schedulerEngines: [...engines, "cursor"], deliverableEngines: [...engines, "cursor"] },
  });
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"), { timeout: 5000 });
    expect(f.calls).toHaveLength(6);
    expect(f.calls.filter(run => run.admissionPrecondition?.step.act === fixture.deliverable)).toHaveLength(1);
    expect(f.calls[4].admissionPrecondition?.step).toMatchObject({ kind: "research", readOnly: true, act: expect.stringContaining("只读核验") });
    const completions = f.ledger.all().filter(e => e.type === "step.done");
    expect(completions.at(-1)?.evidence).toMatchObject({
      dispatchId: f.calls[5].dispatchId,
      inputs: completions.slice(-3, -1).map(e => ({ stepId: e.stepId, receiptDigest: sha256Hex(canonicalJsonStringify(e.evidence)) })),
    });
    expect(f.work.reworkTicket?.failedStepIds).toEqual([f.calls[0].admissionPrecondition?.step.stepId]);
    expect(f.work.executionPlan?.acceptanceSteps.filter(s => s.requiredForAcceptance)).toHaveLength(3);
    expect(f.reports).toHaveLength(1);
  } finally { await f.close(); }
});

test("P07 deterministic accounting contract for three paired synthetic flights, without vendor claims", async () => {
  const configurationHash = sha256Hex(canonicalJsonStringify({ engines, maxRedo: 2, clock: now }));
  const rows = [];
  for (const [pair, question] of ["6*7", "40+2", "84/2"].entries()) {
    for (const arm of ["single-agent", "current-orchestration", "candidate"]) {
      const usage = { input: question.length, cacheRead: 100, cacheWrite: 2, output: 3 };
      const answer = (text: string): StepRunEvent => ({ kind: "done", text, usage, costUsd: null });
      if (arm === "single-agent") {
        const single = answer("42");
        expect(single.text).toContain("42");
        const tokens = computePortableUsage1x8x("codex", { uncachedInput: usage.input, cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite, output: usage.output, reasoningIncludedInOutput: true, dedupStrategy: "raw_event" }).budget1x;
        rows.push({ configurationHash, pair, arm, tokens });
        continue;
      }
      const intent = { ...fixture, goal: question, deliverable: question, rawText: question, userRequestId: "pair-" + pair };
      const f = await kernelFixture((run, n) => {
        if (arm === "current-orchestration" && n === 0) return answer(JSON.stringify({ title: question,
          order: { goal: question, scope: [] }, steps: [{ kind: "research", act: question, size: "S", inputs: [], brief: question, acceptance: "42" }] }));
        return answer("42");
      }, arm === "current-orchestration" ? undefined : intent, ctx, question);
      try {
        await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
        const p = f.work.executionPlan;
        if (p) {
          expect(p.acceptancePlanDigest).toBe(computeAcceptancePlanDigest(p));
          expect(p.expectedParticipants).toEqual(f.calls.map(run => run.admissionPrecondition?.step.participantId));
        }
        const tokens = f.calls.length * (usage.input + 15);
        expect(f.work.used).toBe(tokens);
        expect(f.work.steps[0].out).toContain("42");
        rows.push({ configurationHash, pair, arm, tokens });
      } finally { await f.close(); }
    }
  }
  expect(rows).toHaveLength(9);
  expect(new Set(rows.map(r => r.configurationHash)).size).toBe(1);
  for (const pair of [0, 1, 2]) {
    const [single, legacy, candidate] = rows.filter(r => r.pair === pair);
    expect(candidate.tokens).toBe(single.tokens);
    expect(candidate.tokens).toBeLessThan(legacy.tokens);
  }
});

test("L03 timeout preserves the original billing pause instead of switching engines", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "planning-billing-"));
  const ledger = new Ledger(null);
  const calls: string[] = [];
  const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}), {
    root, limits: { planMs: 10 }, readOnlyEngines: engines,
    run: ({ engine }) => {
      calls.push(engine);
      let finish!: (result: StepRunEvent) => void;
      return { done: new Promise<StepRunEvent>(resolve => { finish = resolve; }), stop() {
        finish({ kind: "error", text: "byok_authentication_failed", nativeSessionId: "session", usageIncomplete: true,
          usage: { input: 11, cacheRead: 0, cacheWrite: 0, output: 0 } });
      } };
    },
  });
  try {
    const work = await kernel.create("billing");
    await vi.waitFor(() => expect(work.status).toBe("failed"));
    expect(calls).toHaveLength(1);
    expect(work.billingPause).toMatchObject({ engine: calls[0], code: "byok_authentication_failed" });
    expect(work.plannerReceipts).toMatchObject([{ tokens: 11, nativeSessionId: "session", usageIncomplete: true }]);
  } finally { await kernel.shutdown(); rmSync(root, { recursive: true, force: true }); }
});

test("V1 handoff preserves audit, source identity, optional session and timestamps on the wire", () => {
  for (const sessionId of [null, "new"]) {
    const packet = {
      schemaVersion: "portable-handoff-v2", operationId: "op", handoffId: "h", matterId: "m", matterRevision: 3,
      createdAtMs: now, tokenBudget: 20, estimatedTokens: 10, reason: "engine_switch", sourceEvidenceDigest: "digest",
      from: { workspaceDir: "src", role: "owner", ref: { accountScope: null, computerId: "a", engine: "cc", sessionId: "s" } },
      to: { accountScope: null, computerId: "b", engine: "codex", sessionId, workspaceDir: ".", role: "reviewer" },
      sections: { goal: "review", hardConstraints: ["do not publish"], verifiedFacts: [], openQuestions: [],
        touchedFiles: [{ path: "a", status: "modified", sha256: "hash" }], failedAttempts: [], verificationCommands: [],
        remainingSteps: [], evidenceRefs: ["e"] },
      fidelity: { truncated: true, omittedItems: ["note"], confidenceBoundary: "limited", preservesNegations: true },
      redactions: [{ field: "goal", kind: "env_secret", placeholder: "[REDACTED:value]", reason: "sensitive", count: 2 }],
    } as const;
    const legacy = JSON.parse(JSON.stringify(toPortableHandoffV1(packet)));
    expect(legacy.to.sessionId).toBe(sessionId ?? undefined);
    expect(fromPortableHandoffV1(legacy)).toEqual(packet);
  }
});

test("escaped glob grants never widen write access", () => {
  const p = plan(write);
  for (const path of ["src/\\*.ts", "src/\\?.ts"])
    expect(() => attachApprovalGrantAndResume(p, { ...grantFor(p), allowedScope: [path] }, auth, now)).toThrow();
});

test.each(["failingInput: 5\n\nexpected: 0\n\nactual: 1", JSON.stringify({
  pass: true, failedStepId: "a", failingInput: [5,1], expected: [0], actual: [5],
}, null, 2)])("P05 contradictory multiline verdict rejects %s", text => {
  expect(parseVerdict("结论：通过\n" + text)?.pass).toBe(false);
});

test("P06 invalid rework references cannot silently remove a participant", () => {
  const p = plan({ explicitCollaboration: { requestedTopology: "team" } });
  const context = { ...ctx, currentMatter: { matterId: p.matterId, currentRevision: 1,
    activePlanId: p.planId, activeStepIds: p.steps.map(s => s.stepId) }, reworkTicket: { matterId: p.matterId,
    fromMatterRevision: 1, failedStepIds: ["missing"], failedCriteria: ["defect"], requiresNewOperationIds: true as const } };
  const intent = { ...fixture, followUpKind: "rework" as const, explicitCollaboration: { requestedTopology: "team" as const } };
  expect(planDeterministicExecutionV2(intent, context, now, { previousPlan: p }).topology).toBe("clarify_needed");
  context.reworkTicket.failedStepIds = [p.steps[0].stepId];
  expect(planDeterministicExecutionV2(intent, context, now, { previousPlan: p }).expectedParticipants).toEqual(p.expectedParticipants);
});

test.each(["skip", "revoke", "identity", "duplicate"])("async transport rejects %s at the final send", async scenario => {
  const frozen = plan(write);
  const approved = attachApprovalGrantAndResume(frozen, grantFor(frozen), auth, now);
  const pre = buildBridgeAdmissionPrecondition(approved.steps[0], approved);
  let live = auth;
  const dispatch = new DispatchDecisionEngine({ snapshots: { list: () => [], get: () => undefined }, hostAuth: () => live,
    resolveOperation: () => ({ admissionPrecondition: pre, prompt: "go", taskId: "t", computerId: "local", sessionId: null }), now: () => now });
  const decision = await dispatch.decideAsync({ taskId: "t", prompt: "go", workspaceDir: ".", admissionPrecondition: pre,
    deliver: async target => {
      await Promise.resolve();
      if (scenario === "revoke") live = { ...auth, currentAuthorizationRevision: 3 };
      if (scenario !== "skip") target.beforeSend!();
      if (scenario === "duplicate") target.beforeSend!();
      return { status: "delivered", deliveryId: "d", nativeTurnId: "turn", computerId: scenario === "identity" ? "other" : "local",
        engine: target.engine, sessionId: "s", operationId: target.operationId, dispatchId: target.dispatchId };
    } });
  expect(decision.status).toBe("delivery_uncertain");
});

test("invalid arithmetic cannot produce an accepted report", async () => {
  const f = await kernelFixture(() => done("交回：错误答案"), { ...fixture, rawText: "6*7" });
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("failed"));
    expect(f.reports).toEqual([]);
  } finally { await f.close(); }
});

test("revision-bound clarification has a reply action but no owner replacement", () => {
  const card = taskCard({ id: "w", title: "task", text: "task", status: "waiting_you", owner: "cc",
    steps: [], go: false, matterId: "m", matterRevision: 3, clarificationQuestions: ["path?"] },
    { prefs: { order: [...engines], off: [] }, canAct: true, mode: "confirm" });
  expect(card.giveTo).toEqual([]);
  expect(card.followUp).toEqual({ type: "follow_up", workId: "w", matterId: "m", matterRevision: 3 });
});

test("P06 repeated redo needs fresh content within scope even if the target exists", async () => {
  const { markDir, verifyStep, artifactHashes } = await import("../src/scheduler/verify.js");
  const workdir = mkdtempSync(path.join(os.tmpdir(), "redo-"));
  try {
    const file = path.join(workdir, "target.txt");
    writeFileSync(file, "unchanged");
    const request = { workdir, kind: "write", useGit: false, scope: ["target.txt"], acceptance: "target.txt",
      brief: "edit target.txt", out: "target.txt", requireChange: true };
    const baseline = artifactHashes(workdir, request.scope);
    for (const redo of [false, true, true]) {
      const before = await markDir(workdir, false);
      if (redo) { writeFileSync(file, "unchanged"); utimesSync(file, 100, 100); }
      expect((await verifyStep({ ...request, before, redo })).ok).toBe(false);
    }
    const before = await markDir(workdir, false);
    writeFileSync(file, "fixed");
    expect((await verifyStep({ ...request, before, redo: true })).ok).toBe(true);
    expect(artifactHashes(workdir, request.scope)).not.toEqual(baseline);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("P08 synchronous ledger reentry and replay cannot reuse an operation or native turn", () => {
  const ledger = new Ledger(null);
  const make = (userRequestId: string) => {
    const p = plan({ userRequestId });
    return buildBridgeAdmissionPrecondition(p.steps[0], p);
  };
  let pre = make("a");
  let probe: (() => void) | undefined;
  const create = () => new DispatchDecisionEngine({ ledger, snapshots: { list: () => { probe?.(); return []; }, get: () => undefined },
    hostAuth: () => ctx.hostAuth, now: () => now,
    resolveOperation: () => ({ admissionPrecondition: pre, taskId: "t", prompt: "go", computerId: "local", sessionId: null }) });
  let dispatch = create();
  const sibling = create();
  let sends = 0;
  const attempt = () => dispatch.decide({ taskId: "t", prompt: "go", workspaceDir: ".", admissionPrecondition: pre,
    deliver: target => {
      target.beforeSend!();
      return { status: "delivered", deliveryId: "physical-" + ++sends, computerId: "local", engine: target.engine,
        sessionId: "native", nativeTurnId: "same", operationId: target.operationId, dispatchId: target.dispatchId };
    } });
  probe = () => {
    probe = undefined;
    dispatch = sibling;
    expect(attempt).toThrow("operation_in_progress");
  };
  const unsubscribe = ledger.subscribe(() => { unsubscribe(); expect(attempt().status).toBe("delivery_uncertain"); });
  expect(attempt().status).toBe("dispatched");
  expect(sends).toBe(1);
  expect(attempt().record.dispatchId).toBe("dsp_1");
  expect(sends).toBe(1);
  pre = make("b");
  expect(attempt().record.dispatchId).toBe("dsp_2");
  dispatch = create();
  expect(attempt().status).toBe("delivery_uncertain");
  expect(sends).toBe(2);
  expect(verifyBridgeAdmissionPrecondition(pre, { ...ctx.hostAuth, authorizedComputerIds: [] }, now, true)).toBe(false);
});

test.each([[false, "43"], [true, "43"], [true, "42"]] as const)("P05 arithmetic and bare verdict fail closed review=%s result=%s", async (review, answer) => {
  const question = "计算 6*7，结果只给数字";
  const f = await kernelFixture(run => done(run.admissionPrecondition!.step.role === "reviewer" ? "结论：通过" : answer),
    { ...fixture, rawText: question, acceptanceCriteria: [question], ...(review && { explicitCollaboration: { requiresIndependentReview: true } }) });
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("failed"));
    expect(f.calls.length).toBe(answer === "42" ? 2 : 1);
    expect(f.reports).toEqual([]);
  } finally { await f.close(); }
});

test("P08 glob grants stop at directory boundaries", () => {
  for (const [pattern, name, allowed] of [
    [".github/", ".github/workflows/ci.yml", true], [".config/", ".config/a.ts", true],
    ["src/*", "src/README", true], ["src/*", "src/dir/README", false], ["Makefile", "Makefile/sub", false],
    ["*", "src/a.ts", false], ["src/*", "src/dir/a.ts", false], ["src/*.ts", "src/dir.ts/other.json", false],
    ["notes.txt", "notes.txt/a", false], ["src/**", "src/dir/a.ts", true], ["src/*", "src/a.ts", true],
  ] as const) {
    const p = planDeterministicExecutionV2({ ...fixture, ...write }, ctx, now, { targetScope: [name] });
    expect(validateStepApprovalGrant7Checks({ ...p.steps[0], expectedAuthorizationRevision: 2 },
      { ...grantFor(p), allowedScope: [pattern] }, auth, now)).toBe(allowed);
  }
});

test("P05 exact dates, fractional arithmetic, incomplete expressions and content requirements", async () => {
  const { verifyAnswer, verifyStep, markDir } = await import("../src/scheduler/verify.js");
  expect(verifyAnswer(["精确输出：2026-12"], "2014")).toBe(false);
  expect(verifyAnswer(["精确输出：2026-12"], "2026-12")).toBe(true);
  expect(verifyAnswer(["请计算 6*7 再加 1"], "42")).toBe(false);
  expect(verifyAnswer(["请计算 6*7 再加 1"], "43")).toBe(true);
  expect(verifyAnswer(["只输出数字，计算 6*7"], "42")).toBe(true);
  expect(verifyAnswer(["只输出数字，计算 6*7"], "数字，计算 6*7")).toBe(false);
  expect(verifyAnswer(["只交三行日程"], "一\n二")).toBe(false);
  expect(verifyAnswer(["(1.2 加上 0.3) 乘以 2 减去 1/2"], "2.5")).toBe(true);
  expect(verifyAnswer(["2026-12"], "2014")).toBeNull();
  expect(verifyAnswer(["0.1+0.2"], "0.3")).toBe(true);
  expect(verifyAnswer(["0.1+0.2"], "0.30000000000000004")).toBe(false);
  const workdir = mkdtempSync(path.join(os.tmpdir(), "content-"));
  try {
    const before = await markDir(workdir, false);
    const req = { workdir, kind: "write", before, useGit: false, scope: ["target.txt"], requireChange: true,
      brief: "写入 target.txt", acceptance: "target.txt 内容必须为 XYZ", out: "target.txt" };
    writeFileSync(path.join(workdir, "target.txt"), "wrong");
    expect((await verifyStep(req)).ok).toBe(false);
    expect((await verifyStep({ ...req, acceptance: "撰写有说服力的 target.txt" })).ok).toBeNull();
    writeFileSync(path.join(workdir, "target.txt"), "XYZ");
    expect((await verifyStep(req)).ok).toBe(true);
  } finally { rmSync(workdir, { recursive: true }); }
});

test.each(["你好", "敷衍"])("P05 unknown criteria require a reviewer observation bound to the delivery %s", async actual => {
  const f = await kernelFixture(run => {
    if (run.admissionPrecondition?.step.role !== "reviewer") return done("你好");
    const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
    return done("结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({
      ...item, expected: actual, actual, observationDigest: sha256Hex(actual), verifiedFacts: [{ clause: "翻译", satisfied: true, evidence: actual }],
    }))));
  }, { ...fixture, acceptanceCriteria: ["请翻译 hello 为中文"], explicitCollaboration: { requiresIndependentReview: true } });
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe(actual === "你好" ? "waiting_you" : "failed"));
    if (actual === "你好") {
      expect(f.work.steps.at(-1)?.reason).toBe("accept");
      expect(f.kernel.approve(f.work.id, f.work.steps.at(-1)!.id, f.work.steps.at(-1)!.acceptanceDigest)).toBe(true);
      await vi.waitFor(() => expect(f.work.error).toBe("review_pending"));
    }
    expect(f.calls).toHaveLength(2);
    expect(f.reports).toHaveLength(0);
  } finally { await f.close(); }
});

test("C02 refuses a single healthy executor for two people", () => {
  const single = { ...ctx, availablePlannerEngines: [ctx.availablePlannerEngines[0], {
    engine: "codex" as const, healthy: false, authStatus: "down" as const }] };
  expect(plan({ explicitCollaboration: { requestedTopology: "team" } }, single).topology).toBe("clarify_needed");
});

test.each(["delivery", "turn"])("Kernel rejects a repeated %s across operations outside the bridge", async duplicate => {
  const f = await kernelFixture((_run, i) => ({
    kind: "done", text: "42", costUsd: null, usage: null, nativeSessionId: "s",
    nativeTurnId: "t", deliveryId: duplicate === "delivery" ? "d" : "d" + i,
  }), { ...fixture, explicitCollaboration: { requestedTopology: "team" } });
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe(duplicate === "delivery" ? "failed" : "done"));
    expect(f.reports).toHaveLength(duplicate === "delivery" ? 0 : 1);
    const records = f.ledger.all().filter(e => e.type === "operation.finished");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ accountScope: null, computerId: "local", nativeTurnId: "t" });
  } finally { await f.close(); }
});

test("P01 async dispatch reserves across engine instances and releases failed planning", async () => {
  const ledger = new Ledger(null);
  const p = plan();
  const pre = buildBridgeAdmissionPrecondition(p.steps[0], p);
  let fail = true;
  const create = () => new DispatchDecisionEngine({ ledger, snapshots: { list() {
    if (fail) throw Error("lookup_failure");
    return [];
  }, get: () => undefined }, hostAuth: () => ctx.hostAuth, now: () => now,
    resolveOperation: () => ({ admissionPrecondition: pre, taskId: "t", prompt: "go", computerId: "local", sessionId: null }) });
  const a = create(), b = create();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const req = { taskId: "t", prompt: "go", workspaceDir: ".", admissionPrecondition: pre };
  const send = vi.fn(async (target: import("../src/dispatch.js").DeliveryTarget) => {
    target.beforeSend!();
    await wait;
    return { status: "delivered" as const, computerId: "local", engine: target.engine, sessionId: "s", nativeTurnId: "t",
      deliveryId: "d", operationId: target.operationId, dispatchId: target.dispatchId };
  });
  await expect(a.decideAsync({ ...req, deliver: send })).rejects.toThrow("lookup_failure");
  fail = false;
  const first = a.decideAsync({ ...req, deliver: send });
  expect((await b.decideAsync({ ...req, deliver: send })).status).toBe("delivery_uncertain");
  release();
  expect((await first).status).toBe("dispatched");
  expect((await b.decideAsync({ ...req, deliver: send })).status).toBe("dispatched");
  expect(send).toHaveBeenCalledTimes(1);
});

test("Kernel refuses reuse of the same native turn on a later revision", async () => {
  const f = await kernelFixture((_run, n) => ({ kind: "done", text: "42", costUsd: null, usage: null,
    nativeSessionId: "s", nativeTurnId: "same", deliveryId: "d-" + n }), fixture);
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("done"));
    const prior = f.work.executionPlan!;
    f.kernel.revisePlan(f.work.id, { intent: { ...fixture, followUpKind: "constraint_update" }, context: {
      ...ctx, currentMatter: { matterId: prior.matterId, currentRevision: 1, activePlanId: prior.planId,
        activeStepIds: prior.steps.map(s => s.stepId) } } });
    await vi.waitFor(() => expect(f.work.status).toBe("failed"));
    expect(f.work.error).toContain("duplicate_delivery_evidence");
    expect(f.reports).toHaveLength(1);
  } finally { await f.close(); }
});

test.each([true, false])("P08 ledger listener cannot launch a sibling on a claimed session async=%s", async asyncMode => {
  const ledger = new Ledger(null);
  const card = { sessionId: "s", engine: "cc" as const, computerId: "local", workspaceDir: ".", lifecycle: "idle_open" as const,
    turnCount: 1, contextTokens: 5, cacheState: "hot" as const, lastHumanMessage: "go", touchedFiles: [], linkedPullRequests: [], lastActivityAt: now };
  const requests = ["a", "b"].map(userRequestId => {
    const p = plan({ userRequestId });
    return { taskId: "t", workspaceDir: ".", targetSessionId: "s", prompt: "go",
      admissionPrecondition: buildBridgeAdmissionPrecondition(p.steps[0], p) };
  });
  const engine = new DispatchDecisionEngine({ ledger, hostAuth: () => ctx.hostAuth, now: () => now,
    snapshots: { list: () => [card], get: () => card },
    resolveOperation: op => ({ ...requests.find(r => r.admissionPrecondition.step.operationId === op)!, sessionId: "s", computerId: "local" }) });
  const sends: string[] = [];
  const deliver = (target: import("../src/dispatch.js").DeliveryTarget) => {
    target.beforeSend!();
    sends.push(target.dispatchId);
    return { status: "delivered" as const, sessionId: "s", engine: target.engine, computerId: "local",
      operationId: target.operationId, dispatchId: target.dispatchId, deliveryId: target.dispatchId, nativeTurnId: target.dispatchId };
  };
  const send = (i: number) => asyncMode ? engine.decideAsync({ ...requests[i], deliver: async target => deliver(target) })
    : engine.decide({ ...requests[i], deliver });
  let sibling: ReturnType<typeof send> | undefined;
  const off = ledger.subscribe(() => { off(); sibling = send(1); });
  expect((await send(0)).status).toBe("dispatched");
  expect((await sibling)?.status).toBe("target_unavailable");
  expect(sends).toEqual(["dsp_1"]);
});

test("P01 explicit execution and reviewer candidates cannot restore an expired engine", () => {
  const context = { ...ctx, availablePlannerEngines: [{ engine: "cc" as const, healthy: false, authStatus: "oauth_expired" as const }, ctx.availablePlannerEngines[1]] };
  expect(planDeterministicExecutionV2(fixture, context, now, { executionEngines: engines }).steps[0].pinnedEngine).toBe("codex");
  expect(planDeterministicExecutionV2(fixture, context, now, { executionEngines: ["cc"] }).blockedDetail?.reason).toBe("oauth_expired");
  expect(planDeterministicExecutionV2({ ...fixture, explicitCollaboration: { requiresIndependentReview: true } },
    context, now, { executionEngines: engines }).topology).toBe("clarify_needed");
});

test.each(["交回：第一行\n第二行\n第三行", "第一行\n第二行\n第三行", "交回：" + "  空格 ".repeat(60)])("C05 human acceptance preserves the entire body %s", async raw => {
  const f = await kernelFixture(() => done(raw), { ...fixture, acceptanceCriteria: [raw.includes("\n") ? "只交三行日程" : "写摘要"] });
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("waiting_you"));
    const gate = f.work.steps.at(-1)!;
    const body = raw;
    expect(gate.brief).toContain(body);
    expect(f.calls[0].prompt).toContain("直接输出完整交付正文");
    expect(f.calls[0].prompt).not.toContain("最后一行写");
    expect(f.kernel.approve(f.work.id, gate.id, gate.acceptanceDigest)).toBe(true);
    await vi.waitFor(() => expect(f.work.report?.text, f.work.error).toBe(body));
    expect(f.kernel.snapshot().works[0]).toMatchObject({ used: null, usageIncomplete: true, knownUsedTokens: 0 });
  } finally { await f.close(); }
});

test("deferred admission expires before timeout stop", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "kernel-expiry-"));
  const ledger = new Ledger(null);
  let late: (() => void) | undefined;
  const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}, () => now), {
    root, deferredSend: true, limits: { stepMs: 40 }, planning: () => ({ intent: fixture, context: ctx }),
    run: run => {
      let resolve!: (value: StepRunEvent) => void;
      const done = new Promise<StepRunEvent>(r => { resolve = r; });
      return { done, stop() { late = run.beforeSend; resolve({ kind: "error", text: "stopped" }); } };
    },
  });
  try {
    kernel.setMode("auto");
    await kernel.create("6*7");
    await vi.waitFor(() => expect(late).toBeTypeOf("function"));
    expect(late).toThrow("send_forbidden_expired");
    expect(ledger.all().some(e => e.type === "operation.sending")).toBe(false);
  } finally { await kernel.shutdown(); rmSync(root, { recursive: true }); }
});

test.each(["请计算 6*7 再加 1", "请翻译 hello 为中文"])("P05 padded verdict cannot accept %s", async criterion => {
  const f = await kernelFixture(run => {
    if (run.admissionPrecondition?.step.role !== "reviewer") return done("42");
    const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
    return done("结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({
      ...item, expected: "42", actual: "42", rationale: "42abcdef",
    }))));
  }, { ...fixture, acceptanceCriteria: [criterion], explicitCollaboration: { requiresIndependentReview: true } });
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("failed"));
    expect(f.work.error).toBe(criterion.includes("计算") ? "invalid_output" : "missing_review_evidence");
    expect(f.reports).toEqual([]);
  } finally { await f.close(); }
});
test.each(["N01 比较标题", "N02 说明计算过程", "N03 写摘要", "N04 整理日程", "N05 请将 hello 翻译为中文"])("%s requires acceptance of open content", async criterion => {
  const f = await kernelFixture(() => done("你好"), { ...fixture, acceptanceCriteria: [criterion] });
  try {
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("waiting_you"));
    expect(f.reports).toEqual([]);
    expect(f.kernel.approve(f.work.id, f.work.steps.at(-1)!.id, f.work.steps.at(-1)!.acceptanceDigest)).toBe(true);
    await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
    expect(f.reports).toEqual(["你好"]);
  } finally { await f.close(); }
});

test("invalid nested fractions, exact collaboration output and canonical paths", async () => {
  const { verifyAnswer } = await import("../src/scheduler/verify.js");
  for (const expr of ["1/(1/0)", "0*(1/0)", "1/(2-2)"]) expect(verifyAnswer([expr], "0")).toBeNull();
  expect(verifyAnswer(["1/(1/2)"], "2")).toBe(true);
  for (const expr of ["精确输出 hello，独立复核", "双人分工，精确输出 hello，请2位独立复核"]) {
    expect(verifyAnswer([expr], "hello")).toBe(true);
    expect(verifyAnswer([expr], "world")).toBe(false);
  }
  expect(scopesConflict(["caf\u00e9/a.txt"], ["cafe\u0301/a.txt"])).toBe(true);
  expect(scopesConflict(["caf\u00e9/a.txt"], ["cafe\u0301/b.txt"])).toBe(false);
});

test.each([undefined, "b".repeat(64)])("P08 scoped dispatch rejects a session from %s", async accountScope => {
  const { SessionSnapshotStore } = await import("../src/snapshot.js");
  const snapshots = new SessionSnapshotStore({ now: () => now });
  const hostAuth = { ...ctx.hostAuth, accountScope: "a".repeat(64) };
  const p = plan({ accountScope: hostAuth.accountScope }, { ...ctx, hostAuth });
  const pre = buildBridgeAdmissionPrecondition(p.steps[0], p);
  snapshots.register({ sessionId: "s", engine: "cc", workspaceDir: ".", computerId: "local", accountScope });
  const engine = new DispatchDecisionEngine({ ledger: new Ledger(null), snapshots, hostAuth: () => hostAuth, now: () => now,
    resolveOperation: () => ({ admissionPrecondition: pre, prompt: "go", taskId: "t", computerId: "local", sessionId: "s" }) });
  expect(() => engine.decide({ taskId: "t", prompt: "go", workspaceDir: ".", targetSessionId: "s", admissionPrecondition: pre,
    deliver: () => { throw Error("unexpected send"); } })).toThrow("unauthorized_target");
});

test.each(["contradictory", "letter", "concat"])("P05 reviewer cannot certify %s", async scenario => {
  const criterion = scenario === "contradictory" ? "6*7" : "描述项目";
  const f = await kernelFixture(run => {
    if (run.admissionPrecondition!.step.role !== "reviewer") return done("42");
    const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
    return done("结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({
      ...item, expected: scenario === "contradictory" ? "999" : "42", actual: "42", observationDigest: sha256Hex("42"),
      verifiedFacts: [scenario === "letter" ? "4" : "42" + criterion],
    }))));
  }, { ...fixture, acceptanceCriteria: [criterion], explicitCollaboration: { requiresIndependentReview: true } });
  try {
    await vi.waitFor(() => expect(f.work.error).toBe("missing_review_evidence"));
    expect(f.reports).toEqual([]);
  } finally { await f.close(); }
});

test.each([true, false])("P01 failed planner receipt is unknown when pinned=%s", async pinned => {
  const f = await kernelFixture(() => done("42"), { ...fixture, ...(pinned && { pinnedEngine: "cc" as const, allowEngineFallback: false }) },
    { ...ctx, availablePlannerEngines: [{ engine: "cc", healthy: false, authStatus: "oauth_expired" }, ctx.availablePlannerEngines[1]] });
  try {
    expect(f.work.executionPlan?.topology).toBe(pinned ? "blocked_no_planner" : "direct_single");
    for (const work of [f.work, f.kernel.snapshot().works[0]]) expect(work).toMatchObject({ used: null, usageIncomplete: true });
  } finally { await f.close(); }
});

test.each(["missing", "late", "settled"])("operation sending crash replay with settlement=%s", async mode => {
  const ledger = new Ledger(null);
  const root = mkdtempSync(path.join(os.tmpdir(), "send-"));
  ledger.append("work.created", { id: "task", structured: true, text: "go", workdir: root }, now);
  ledger.append("operation.sending", { workId: "task", engine: "cc", dispatchId: "d", operationId: "op", stepId: "s" }, now);
  const settle = () => ledger.append("local.budget", { event: { type: "budget.receipt", receiptId: "d-receipt", taskId: "task",
    stepId: "s", operationId: "op", category: "execution", engine: "cc", tokens: 7,
    rawUsage: { uncachedInput: 5, cacheWrite: 0, cacheRead: 0, output: 2, reasoningIncludedInOutput: true, dedupStrategy: "raw_event" } } }, now);
  try {
    for (let n = 0; n < 3; n++) {
      if ((mode === "late" && n === 1) || (mode === "settled" && !n)) settle();
      const settled = mode === "settled" || mode === "late" && n > 0;
      const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}, () => now), { root, run: () => { throw Error("duplicate"); } });
      try {
        expect(kernel.snapshot().works[0]).toMatchObject(settled ? { used: 7, knownUsedTokens: 7 } :
          { used: null, usageIncomplete: true, pendingOperations: [{ operationId: "op", dispatchId: "d" }] });
        expect(ledger.all().filter(e => e.type === "budget.receipt")).toHaveLength(mode === "late" && n ? 2 : 1);
      } finally { await kernel.shutdown(); }
    }
  } finally { rmSync(root, { recursive: true }); }
});

test("NFC collision is conservative but does not grant an NFD write", () => {
  const nfd = "cafe\u0301/a.txt", nfc = nfd.normalize("NFC");
  const p = planDeterministicExecutionV2({ ...fixture, ...write }, ctx, now, { targetScope: [nfd] });
  const target = { ...p.steps[0], expectedAuthorizationRevision: 2 };
  expect(scopesConflict([nfd], [nfc])).toBe(true);
  expect(validateStepApprovalGrant7Checks(target, { ...grantFor(p), allowedScope: [nfc] }, auth, now)).toBe(false);
  expect(validateStepApprovalGrant7Checks(target, { ...grantFor(p), allowedScope: [nfd] }, auth, now)).toBe(true);
});

test("exact deliveries preserve literal prefixes, spaces and line endings", async () => {
  const { verifyAnswer } = await import("../src/scheduler/verify.js");
  for (const literal of ["   ", "\t", "\n", "hello", " hello ", "hello\n", "交回：hello", "a\nb"]) {
    const criteria = ["精确输出 " + literal];
    expect(verifyAnswer(criteria, literal)).toBe(true);
    expect(verifyAnswer(criteria, " " + literal + " ")).toBe(false);
    expect(verifyAnswer(criteria, literal + "\n")).toBe(false);
    const f = await kernelFixture(() => done(literal), { ...fixture, rawText: criteria[0], acceptanceCriteria: criteria });
    try {
      await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
      expect(f.work.steps[0].out).toBe(literal);
      expect(f.work.report?.text).toBe(literal);
    } finally { await f.close(); }
  }
});

test("session journal isolates colliding IDs and refuses stale turns", async () => {
  const { SessionSnapshotStore } = await import("../src/snapshot.js");
  const root = mkdtempSync(path.join(os.tmpdir(), "identity-"));
  const options = { now: () => now, journalPath: path.join(root, "sessions.jsonl") };
  const left = { sessionId: "shared", accountScope: "a".repeat(64), computerId: "local", engine: "cc" as const };
  const right = { ...left, accountScope: "b".repeat(64) };
  try {
    const store = new SessionSnapshotStore(options);
    for (const ref of [left, right, { ...left, computerId: "remote" }, { ...left, engine: "codex" as const }]) {
      store.register({ ...ref, workspaceDir: "." });
      store.apply({ ...ref, type: "turn_started", turnId: "active" });
    }
    expect(store.get("shared")).toBeUndefined();
    expect(store.apply({ ...right, computerId: "sandbox", type: "turn_started", synthetic: true, workspaceDir: "." })).toBeNull();
    for (const type of ["turn_completed","waiting_user","archived","native_record_removed","window_closed","process_exited"] as const) {
      expect(store.apply({ type, sessionId: "shared" })).toBeNull();
      expect(store.apply({ ...left, type, turnId: "stale" })).toBeNull();
      expect(store.apply({ ...left, type, computerId: "unknown" })).toBeNull();
    }
    store.apply({ ...left, type: "turn_completed", turnId: "active", touchedFiles: ["a.txt"] });
    for (const source of [store, new SessionSnapshotStore(options)]) {
      expect(source.list()).toHaveLength(4);
      expect(source.getByRef(left)?.touchedFiles).toEqual(["a.txt"]);
      expect(source.getByRef(right)).toMatchObject({ touchedFiles: [], activeTurnId: "active" });
    }
  } finally { rmSync(root, { recursive: true }); }
});

test("candidate authorization precedes reading private evidence", async () => {
  const { SessionSnapshotStore } = await import("../src/snapshot.js");
  const store = new SessionSnapshotStore({ now: () => now });
  const hostAuth = { ...ctx.hostAuth, authorizedEngines: ["cc"] as const, accountScope: "a".repeat(64) };
  const seed = { sessionId: "allowed", engine: "cc" as const, computerId: "local", workspaceDir: ".", accountScope: hostAuth.accountScope };
  store.apply({ ...seed, type: "turn_started", humanMessage: "edit parser" });
  store.apply({ ...seed, type: "turn_completed", touchedFiles: ["parser.ts"] });
  const allowed = store.get(seed.sessionId)!;
  store.register({ ...seed, accountScope: "b".repeat(64) });
  expect(store.get(seed.sessionId)).toBeUndefined();
  const denied = [{ accountScope: "b".repeat(64) }, { computerId: "remote" }, { engine: "codex" as const }, { workspaceDir: "/foreign" }]
    .map(change => ({ ...allowed, ...change, sessionId: "private", get lastHumanMessage(): string { throw Error("private"); },
      get touchedFiles(): string[] { throw Error("private"); } }));
  const p = plan({ accountScope: hostAuth.accountScope }, { ...ctx, hostAuth });
  const pre = buildBridgeAdmissionPrecondition(p.steps[0], p);
  const engine = new DispatchDecisionEngine({ ledger: new Ledger(null), hostAuth: () => hostAuth, now: () => now,
    snapshots: { get: id => store.get(id), getByRef: ref => store.getByRef(ref), list: () => [allowed, ...denied] },
    resolveOperation: () => ({ admissionPrecondition: pre, taskId: "task", prompt: "edit parser", computerId: "local", sessionId: "allowed" }) });
  const result = engine.decide({ taskId: "task", prompt: "edit parser", admissionPrecondition: pre, engine: "cc",
    workspaceDir: ".", targetFiles: ["parser.ts"], targetSessionId: "allowed", deliver: target => {
      target.beforeSend!();
      return { status: "delivered", computerId: "local", engine: "cc", sessionId: "allowed", nativeTurnId: "turn",
        deliveryId: "delivery", operationId: target.operationId, dispatchId: target.dispatchId };
    } });
  expect(result.candidates.map(c => c.session.sessionId)).toEqual(["allowed"]);
  expect(JSON.stringify(result.record)).not.toContain("private");
});

test.each(["computer", "account", "engine"])("legacy queued dispatch refuses changed %s", async field => {
  const { SessionSnapshotStore } = await import("../src/snapshot.js");
  const store = new SessionSnapshotStore({ now: () => now });
  let live = store.apply({ type: "turn_started", sessionId: "same", workspaceDir: ".", computerId: "left", engine: "cc" })!;
  const engine = new DispatchDecisionEngine({ ledger: new Ledger(null), now: () => now,
    snapshots: { get: () => live, list: () => [live] } });
  expect(engine.decide({ taskId: "t", prompt: "private", targetSessionId: "same", workspaceDir: "." }).status).toBe("queued");
  expect(engine.queuedForSession("same")[0].targetRef).toEqual({ accountScope: null, sessionId: "same", computerId: "left", engine: "cc" });
  live = { ...live, lifecycle: "idle_open", ...(field === "computer" ? { computerId: "right" } :
    field === "account" ? { accountScope: "foreign" } : { engine: "codex" as const }) };
  const send = vi.fn();
  expect(engine.drainNextIfIdle("same", send)?.status).toBe("target_unavailable");
  expect(send).not.toHaveBeenCalled();
});

test.each([true, false])("a substring alone never verifies a translation, contradiction=%s", async contradiction => {
  const f = await kernelFixture(run => {
    if (run.admissionPrecondition!.step.role !== "reviewer") return done("42");
    const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
    return done("结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({ ...item,
      expected: contradiction ? "999" : "42", actual: "42", observationDigest: sha256Hex("42"),
      verifiedFacts: [{ clause: "请翻", satisfied: true, evidence: "42" }] }))));
  }, { ...fixture, acceptanceCriteria: ["请翻译 hello 为中文"], explicitCollaboration: { requiresIndependentReview: true } });
  try {
    await vi.waitFor(() => expect(f.work.status).toBe("failed"));
    expect(f.ledger.all().some(e => e.type === "operation.verified" && e.checks && e.ok === true)).toBe(false);
    expect(f.work.report).toBeUndefined();
  } finally { await f.close(); }
});

test("wildcard directory scope never approves a sibling file", () => {
  for (const [file, ok] of [["src/*/", true], ["src/a", false], ["src/dir/a", true]] as const) {
    const p = planDeterministicExecutionV2({ ...fixture, ...write }, ctx, now, { targetScope: [file] });
    expect(p.steps[0].touchScope).toEqual([file]);
    const step = { ...p.steps[0], expectedAuthorizationRevision: 2 };
    expect(validateStepApprovalGrant7Checks(step, { ...grantFor(p), allowedScope: ["src/*/"] }, auth, now)).toBe(ok);
    if (file === "src/a") expect(validateStepApprovalGrant7Checks(step, { ...grantFor(p), allowedScope: ["src/*"] }, auth, now)).toBe(true);
  }
});

test("legacy target lookup refuses a different computer and untagged turns", async () => {
  const { SessionSnapshotStore } = await import("../src/snapshot.js");
  const store = new SessionSnapshotStore();
  const seed = { sessionId: "s", computerId: "B", engine: "cc" as const, workspaceDir: "." };
  store.register(seed);
  store.apply({ type: "turn_started", ...seed, turnId: "active" });
  expect(store.apply({ type: "turn_started", ...seed })).toBeNull();
  for (const type of ["waiting_user","turn_completed"] as const) {
    expect(store.apply({ type, sessionId: "s" })).toBeNull();
    expect(store.get("s")).toMatchObject({ lifecycle: "working", activeTurnId: "active" });
  }
  store.apply({ type: "turn_completed", sessionId: "s", turnId: "active" });
  for (const snapshots of [store, { get: () => store.get("s"), list: () => store.list() }]) {
    const engine = new DispatchDecisionEngine({ snapshots, ledger: new Ledger(null) });
    expect(() => engine.decide({ taskId: "t", prompt: "edit", workspaceDir: ".", computerId: "B", engine: "codex",
      targetSessionId: "s", allowEngineFallback: true, deliver: () => { throw Error("unexpected_send"); } })).toThrow("unauthorized_target");
    expect(() => engine.decide({ taskId: "t", prompt: "edit", workspaceDir: ".", computerId: "A", engine: "cc",
      targetSessionId: "s", deliver: () => { throw Error("unexpected_send"); } })).toThrow("unauthorized_target");
  }
});

test("P08 trailing dot scopes never grant access to a sibling file", async () => {
  const { inScope } = await import("../src/scheduler/verify.js");
  const plan = planDeterministicExecutionV2({ ...fixture, ...write }, ctx, now, { targetScope: ["src/a.ts"] });
  const step = { ...plan.steps[0], expectedAuthorizationRevision: 2 };
  const extra: "retainedCheck" extends keyof ExecutionPlanV2["steps"][number] ? true : false = false;
  expect(extra || "retainedCheck" in step).toBe(false);
  for (const pattern of ["src/*/.", "src/a.ts/.", "src/*/.."]) {
    expect(inScope("src/a.ts", [pattern])).toBe(false);
    expect(validateStepApprovalGrant7Checks(step, { ...grantFor(plan), allowedScope: [pattern] }, auth, now)).toBe(false);
  }
});

test.each([
  ["请翻译 hello 为中文", "瞎编", "reject"],
  ["请翻译 hello 为中文", "你好", "later"],
  ["请翻译 cat 为中文", "猫", "verified"],
  ["精确输出三个空格", "   ", "literal"],
])("P05 independent evidence for %s (%s)", async (criterion, actual, mode) => {
  let available = mode === "verified";
  const f = await kernelFixture(run => {
    if (run.admissionPrecondition?.step.role !== "reviewer") return done(actual);
    const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
    return done("结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({
      ...item, expected: actual, actual, observationDigest: sha256Hex(actual),
      verifiedFacts: [{ clause: "翻译", satisfied: true, evidence: actual }],
    }))));
  }, { ...fixture, rawText: criterion, acceptanceCriteria: [criterion], explicitCollaboration: { requiresIndependentReview: true } },
  ctx, criterion, (_, text) => available ? ["你好", "猫"].includes(text) : null);
  try {
    if (mode === "later" || mode === "reject") {
      await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("waiting_you"));
      const gate = f.work.steps.at(-1)!;
      expect(f.kernel.approve(f.work.id, gate.id, gate.acceptanceDigest)).toBe(true);
      await vi.waitFor(() => expect(f.work.error).toBe("review_pending"));
      expect(f.ledger.all().filter(e => e.type === "review.validated")).toHaveLength(0);
      expect(f.reports).toEqual([]);
      available = true;
      const reviewer = f.work.executionPlan!.steps.find(s => s.role === "reviewer")!;
      const recheck = () => f.kernel.recheckReview(f.work.id, reviewer.stepId);
      expect(await Promise.all([recheck(), recheck()])).toEqual([mode === "later", false]);
      expect(f.ledger.all().filter(e => e.type === "review.validated")).toHaveLength(mode === "later" ? 1 : 0);
    }
    if (mode === "reject") expect(f.reports).toEqual([]);
    else {
      await vi.waitFor(() => expect(f.work.status, f.work.error).toBe("done"));
      expect(f.reports).toEqual([actual]);
    }
  } finally { await f.close(); }
});

test("P05 counterexamples preserve step identity in all field orders and independent blocks", () => {
  function permutations(keys: string[]): string[][] {
    return keys.length ? keys.flatMap(key => permutations(keys.filter(k => k !== key)).map(rest => [key, ...rest])) : [[]];
  }
  const found = { failedStepId: "worker-b", failingInput: "5", expected: "0", actual: "10" };
  const orders = permutations(Object.entries(found).map(([key, value]) => key + ": " + value));
  expect(orders).toHaveLength(24);
  for (const order of orders) {
    const text = "failingInput: 1\nexpected: 2\nactual: 3\nnext\nfailedStepId: worker-a\nexpected: 0\nactual: 0\nfailingInput: 0\n" + order.join("\n");
    expect(parseVerdict(text)?.counterexample).toEqual(found);
    expect(parseVerdict(order.join("\n"))?.counterexample).toEqual(found);
  }
});

test("file assertions separate different multiline bodies, shared targets and literal examples", async () => {
  const { verifyStep, fileContentAssertionForPath, markDir } = await import("../src/scheduler/verify.js");
  const workdir = mkdtempSync(path.join(os.tmpdir(), "separate-"));
  try {
    const req = { kind: "research", workdir, scope: [] as string[], before: null, useGit: false, brief: "", out: "文本文件" };
    expect((await verifyStep({ ...req, acceptance: "请解释 example.txt 的后缀" })).ok).toBeNull();
    expect((await verifyStep({ ...req, acceptance: "请读取 example.txt 并解释后缀" })).ok).toBe(false);
    const before = await markDir(workdir, false);
    const acceptance = "写入 a.txt 内容为 hello\nexample.txt，并写入 b.txt 内容为 world，独立复核";
    expect(fileContentAssertionForPath(acceptance, "b.txt")?.expected).toBe("world");
    expect(fileContentAssertionForPath(acceptance, "example.txt")).toBeUndefined();
    const write = { ...req, kind: "write", scope: ["a.txt", "b.txt"], requireChange: true, before, acceptance };
    writeFileSync(path.join(workdir, "a.txt"), "hello\nexample.txt");
    writeFileSync(path.join(workdir, "b.txt"), "hello\nexample.txt");
    expect((await verifyStep(write)).ok).toBe(false);
    expect((await verifyStep({ ...write, acceptance: "写入 a.txt 和 b.txt 内容为 hello\nexample.txt" })).ok).toBe(true);
    writeFileSync(path.join(workdir, "b.txt"), "world");
    expect((await verifyStep(write)).ok).toBe(true);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("requested reviewer cannot be silently replaced or consume the only worker", () => {
  const intent = { ...fixture, explicitCollaboration: { requiresIndependentReview: true } };
  const inputs = { reviewerEngines: ["cc"] as const };
  expect(planDeterministicExecutionV2(intent, ctx, now, inputs).steps.map(s => s.pinnedEngine)).toEqual(["codex", "cc"]);
  for (const engine of engines) {
    const context = { ...ctx, availablePlannerEngines: ctx.availablePlannerEngines.map(e => ({ ...e, healthy: e.engine === engine })) };
    expect(planDeterministicExecutionV2(intent, context, now, inputs).topology).toBe("clarify_needed");
  }
  expect(planDeterministicExecutionV2({ ...intent, pinnedEngine: "cc" }, ctx, now, inputs).topology).toBe("clarify_needed");
  expect(planDeterministicExecutionV2({ ...fixture }, ctx, now, inputs).topology).toBe("clarify_needed");
});

test("rework refuses a changed or unavailable reviewer even when the host loses its selection", () => {
  const intent = { ...fixture, explicitCollaboration: { requiresIndependentReview: true } };
  const previousPlan = planDeterministicExecutionV2(intent, ctx, now, { reviewerEngines: ["cc"] });
  const { matterId, matterRevision, planId, steps } = previousPlan;
  const host: PlannerContextFromHost = {
    ...ctx, reworkCount: 1,
    currentMatter: { matterId, currentRevision: matterRevision, activePlanId: planId, activeStepIds: steps.map(s => s.stepId) },
    reworkTicket: { matterId, fromMatterRevision: matterRevision, failedStepIds: [steps[0].stepId],
      failedCriteria: ["counterexample"], requiresNewOperationIds: true },
  };
  const redo = { ...intent, followUpKind: "rework" as const };
  const next = planDeterministicExecutionV2(redo, host, now, { previousPlan });
  expect(next.steps.filter(s => s.requiredForAcceptance).map(s => s.pinnedEngine)).toEqual(["codex", "cc"]);
  expect(planDeterministicExecutionV2(redo, host, now, { previousPlan, reviewerEngines: ["codex"] }).topology).toBe("clarify_needed");
  const offline = { ...host, availablePlannerEngines: host.availablePlannerEngines.map(e => ({ ...e, healthy: e.engine !== "cc" })) };
  expect(planDeterministicExecutionV2(redo, offline, now, { previousPlan }).topology).toBe("clarify_needed");
});

test("mixed exact, create and delete requirements must each be observed at their own path", async () => {
  const { verifyStep, fileContentAssertionForPath, criterionFiles, markDir } = await import("../src/scheduler/verify.js");
  const workdir = mkdtempSync(path.join(os.tmpdir(), "mixed-"));
  try {
    const file = (name: string) => path.join(workdir, name);
    writeFileSync(file("c.txt"), "remove");
    const before = await markDir(workdir, false);
    const acceptanceCriteria = ["写入 a.txt 内容为 hello", "创建 b.txt", "删除 c.txt"];
    const acceptance = acceptanceCriteria.join("，并") + "，独立复核";
    expect(criterionFiles(acceptance)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(fileContentAssertionForPath(acceptance, "a.txt")?.expected).toBe("hello");
    expect(fileContentAssertionForPath(acceptance, "b.txt")).toBeUndefined();
    const request = { workdir, before, acceptance, kind: "write", brief: "", out: "ok", useGit: false,
      scope: ["a.txt", "b.txt", "c.txt"], requireChange: true };
    writeFileSync(file("a.txt"), "hello");
    for (const req of [request, { ...request, acceptanceCriteria }]) {
      const result = await verifyStep(req);
      expect(result.ok).toBe(false);
      expect(result.problems).toContain("b.txt 不存在");
      expect(result.problems).toContain("c.txt 未删除");
    }
    writeFileSync(file("b.txt"), "world");
    expect((await verifyStep(request)).ok).toBe(false);
    unlinkSync(file("c.txt"));
    expect((await verifyStep(request)).ok).toBe(true);
    expect((await verifyStep({ ...request, acceptanceCriteria })).ok).toBe(true);
    const unchanged = await markDir(workdir, false);
    writeFileSync(file("a.txt"), "hello again");
    expect((await verifyStep({ ...request, before: unchanged,
      acceptanceCriteria: ["写入 a.txt 内容为 hello again", "修改 b.txt"] })).ok).toBe(false);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("file objects bind quoted paths, reject partial lists and preserve baseline action semantics", async () => {
  const { verifyStep, markDir, criterionFiles, namedFiles, hasBeforeFile } = await import("../src/scheduler/verify.js");
  expect(namedFiles("Node.js site.com https://example.com/a.txt a.log doc.x9")).toEqual(["a.log", "doc.x9"]);
  expect(hasBeforeFile({ sig: "", prefix: "dir/", files: { "dir/a.log": "file" } }, "a.log")).toBe(true);
  for (const name of ['"b.txt"', "'b.txt'", "\x60b.txt\x60", "「b.txt」", "“b.txt”"]) {
    expect(criterionFiles("写入 a.log 和 " + name + " 内容为 c.txt")).toEqual(["a.log", "b.txt"]);
    expect(criterionFiles("写入 a.log 内容为 a，并写入 " + name + " 内容为 b")).toEqual(["a.log", "b.txt"]);
  }
  const workdir = mkdtempSync(path.join(os.tmpdir(), "actions-"));
  try {
    const before = await markDir(workdir, false);
    const request = { workdir, kind: "write", brief: "", out: "ok", useGit: false, scope: ["a.log"], requireChange: true };
    const check = async (acceptance: string, baseline = before) => (await verifyStep({ ...request, acceptance, before: baseline })).ok;
    writeFileSync(path.join(workdir, "a.log"), "aa");
    expect(await check("创建 a.log")).toBe(true);
    expect(await check("修改 a.log")).toBe(false);
    expect(await check("写入 a.log 和 README 内容为 aa")).toBe(false);
    expect(await check("写入 a.log 内容为 aa，并创建 unknown.com")).toBe(false);
    const exists = await markDir(workdir, false);
    writeFileSync(path.join(workdir, "a.log"), "bb");
    expect(await check("新建 a.log", exists)).toBe(false);
    expect(await check("修改 a.log", exists)).toBe(true);
    expect(await check("写入 a.log", exists)).toBe(true);
    expect((await verifyStep({ workdir, before: exists, kind: "code", brief: "", acceptance: "a.log 存在且内容正确",
      out: "交回：已写入 a.log（synthetic scheduler deliverable）。", useGit: false, scope: ["a.log"], requireChange: false })).ok).toBe(true);
    unlinkSync(path.join(workdir, "a.log"));
    expect(await check("删除 a.log", exists)).toBe(true);
    expect(await check("删除 a.log")).toBe(false);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("output format does not override explicit literal markers", async () => {
  const { verifyAnswer } = await import("../src/scheduler/verify.js");
  expect(verifyAnswer(["精确输出 三行"], "三行")).toBe(true);
  expect(verifyAnswer(["只输出：三行日程"], "三行日程")).toBe(true);
  expect(verifyAnswer(["只输出两行"], "甲\n乙")).toBe(true);
  expect(verifyAnswer(["只输出数字"], "数字")).toBe(false);
  expect(verifyAnswer(["只输出中文"], "abc")).toBe(false);
  for (const format of ["摘要", "译文", "中文"]) expect(verifyAnswer(["只输出" + format], format)).toBeNull();
});

test("file actions require a proven creation baseline even during redo", async () => {
  const { verifyStep, markDir, fileRequirements, namedFiles } = await import("../src/scheduler/verify.js");
  expect(namedFiles("写入报告.txt 和 文档/日程.log")).toEqual(["报告.txt", "文档/日程.log"]);
  for (const join of ["并", "并且", "、", "然后", "再", "以及", " "]) {
    // Object coordinators need an explicit space between the next verb and its path.
    const verb = ["、", "以及", " "].includes(join) ? "创建 " : "创建";
    const rules = fileRequirements("删除旧文件.txt" + join + verb + "资料/报告.json");
    expect(rules.map(r => [r.actionKind, r.paths])).toEqual([["delete", ["旧文件.txt"]], ["create", ["资料/报告.json"]]]);
  }
  expect(fileRequirements("写入 a.txt 和 未知对象 内容为 hello")[0].unresolved).toBe(true);
  expect(fileRequirements("写入报告.txt和数据/日程.log 内容为 hello")[0].paths).toEqual(["报告.txt", "数据/日程.log"]);
  expect(fileRequirements("写入 write.ts 内容为 发送通知")[0]).toMatchObject({ paths: ["write.ts"], expected: "发送通知" });
  const workdir = mkdtempSync(path.join(os.tmpdir(), "creation-baseline-"));
  try {
    const name = "planning-intent.json";
    writeFileSync(path.join(workdir, name), "before");
    const before = await markDir(workdir, false);
    writeFileSync(path.join(workdir, name), "after");
    const req = { workdir, kind: "write", before, acceptance: "创建 " + name, brief: "", out: "ok",
      scope: [name], useGit: false, redo: true, requireChange: true };
    expect((await verifyStep(req)).ok).toBe(false);
    expect((await verifyStep({ ...req, createdByMatter: new Set([name]) })).ok).toBe(true);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("format checks cannot certify unspecified business content", async () => {
  const { verifyAnswer } = await import("../src/scheduler/verify.js");
  expect(verifyAnswer(["只输出一个数字"], "42")).toBe(true);
  expect(verifyAnswer(["只输出一个数字"], "一个数字")).toBe(false);
  expect(verifyAnswer(["只输出合法 JSON"], "合法 JSON")).toBe(false);
  expect(verifyAnswer(["只输出合法 JSON"], "{}")).toBeNull();
  expect(verifyAnswer(["只输出三行日程"], "早\n中\n晚")).toBeNull();
  expect(verifyAnswer(["只交三行"], "早\n中\n晚")).toBe(true);
  expect(verifyAnswer(['只输出 "JSON"'], '"JSON"')).toBe(true);
  expect(verifyAnswer(["只输出天气"], "天气")).toBeNull();
});

test.each(["docs/*.md", "docs/"])("mixed concrete and pattern objects check every changed match: %s", async pattern => {
  const { verifyStep, markDir, criterionFiles, fileObjects } = await import("../src/scheduler/verify.js");
  const workdir = mkdtempSync(path.join(os.tmpdir(), "mixed-pattern-"));
  try {
    const name = "planning-intent.json";
    const scope = [name, pattern];
    const acceptance = "写入 " + scope.join(" 和 ") + " 内容为 hello";
    expect(criterionFiles(acceptance)).toEqual(scope);
    for (const rest of [" 或 b.txt", " 或者 b.txt", " x.log", " 这些", " 及 未知", " 及"]) {
      expect(fileObjects(name + rest).unresolved, rest).toBe(true);
    }
    const before = await markDir(workdir, false);
    const check = () => verifyStep({ workdir, scope, acceptance, before, requireChange: true, kind: "write", brief: "", out: "ok", useGit: false });
    writeFileSync(path.join(workdir, name), "hello");
    expect((await check()).ok).toBe(false);
    mkdirSync(path.join(workdir, "docs"));
    writeFileSync(path.join(workdir, "docs/a.md"), "hello");
    expect((await check()).ok).toBe(true);
    writeFileSync(path.join(workdir, "docs/b.md"), "wrong");
    expect((await check()).ok).toBe(false);
  } finally { rmSync(workdir, { recursive: true }); }
});

test("JSON delivery must parse but explanation and filename mentions remain semantic", async () => {
  const { verifyAnswer } = await import("../src/scheduler/verify.js");
  for (const task of ["请解释 example.json 的后缀", "请解释 JSON 与 XML 的区别", "说明什么是合法 JSON", "请判断文本 abc 是否为合法 JSON", "is this valid JSON?", "请解释如何输出 JSON", "用 JSON 格式有什么好处", "Explain how to output JSON", "用 JSON 格式和 XML 格式有何区别", "用 JSON 格式与 CSV 比较", "用 JSON 格式写数据有什么好处", "采用 JSON 写数据有哪些优点？", "用 JSON 格式输出数据有什么好处？", "用 JSON 格式返回数据好不好？"])
    expect(verifyAnswer([task], "自然语言说明")).toBeNull();
  for (const task of ["只输出合法 JSON", "返回一个有效的 JSON", "formatted as JSON", "请用 JSON 格式解释 XML", "answer in valid JSON", "请以 JSON 返回结果", "请返回 JSON 表示是否通过", "完成后 请以 JSON 返回结果", "请返回 JSON 说明如何输出 XML", "计算 1+1，并以 JSON 返回结果", "请把结果以 JSON 返回", "请把答案用 JSON 格式", "总结然后用 JSON 格式呈现", "请使用 JSON 格式返回结果", "请将结果以 JSON 返回", "请将回复采用 JSON 格式输出", "请使用 JSON 格式写出 XML 的优点", "请用 JSON 格式列举 XML 的好处", "请用 JSON 格式分析 XML 的缺点", "请使用 JSON 格式解释为什么要测试", "请用 JSON 格式回答 XML 有什么好处"]) {
    expect(verifyAnswer([task], "自然语言说明")).toBe(false);
    expect(verifyAnswer([task], '{"ok":true}')).toBeNull();
  }
});

test("action-prefixed objects retain their entire name across extraction and masking", async () => {
  const { namedFiles, fileRequirements, maskActionPaths, stripPathExamples } = await import("../src/scheduler/verify.js");
  for (const link of [" 和 ", "与", "及", "以及", "、"]) {
    const task = "创建 a.txt" + link + "删除planning-intent.json";
    const paths = ["a.txt", "删除planning-intent.json"];
    expect(namedFiles(task)).toEqual(paths);
    expect(fileRequirements(task)).toMatchObject([{ paths, actionKind: "create", unresolved: false }]);
    expect(maskActionPaths(task)).not.toContain("删除");
  }
  expect(namedFiles("写入报告.txt和数据/日程.log 内容为 hello")).toEqual(["报告.txt", "数据/日程.log"]);
  expect(stripPathExamples("写入 a.txt 和 b.txt 作为示例，c.ts作为示例")).toBe("写入 a.txt  ， ");
  expect(maskActionPaths("读取 发送记录.txt")).not.toContain("发送");
  expect(maskActionPaths("发送报告.pdf 给客户")).toContain("发送");
});

test("coordinated action-prefixed directories stay objects with or without spaces", async () => {
  const { namedFiles, fileRequirements, splitActionSegments, maskActionPaths } = await import("../src/scheduler/verify.js");
  for (const space of ["", " "]) for (const link of [" 和 ", "和", "与", "及", "以及", "、"]) {
    const task = "写入" + space + "报告.txt" + link + "删除usage/claude-session.jsonl";
    const paths = ["报告.txt", "删除usage/claude-session.jsonl"];
    expect(namedFiles(task), task).toEqual(paths);
    expect(fileRequirements(task), task).toMatchObject([{ paths, actionKind: "write", unresolved: false }]);
  }
  for (const link of ["、", "以及"]) {
    const task = "删除旧文件.txt" + link + "创建资料/报告.json";
    expect(fileRequirements(task)).toMatchObject([{ actionKind: "delete", paths: ["旧文件.txt", "创建资料/报告.json"] }]);
  }
  for (const word of ["在", "于", "到", "从", "对"]) {
    const clause = word + " docs/ 删除 planning-intent.json";
    const task = "发送邮件给客户，再请" + clause;
    expect(splitActionSegments(task)).toEqual([{ kind: "external", text: "发送邮件给客户" }, { kind: "file", text: clause }]);
    expect(namedFiles(task)).toEqual(["docs/planning-intent.json"]);
    expect(fileRequirements(task)).toMatchObject([{ actionKind: "delete", paths: ["docs/planning-intent.json"], unresolved: false }]);
  }
  for (const task of ["查看 发送/record.txt", "写入 docs/发送记录.txt", "发送/record.txt"])
    expect(maskActionPaths(task)).not.toContain("发送");
});

test("directory qualifiers bind to the file predicate without expanding quoted bodies", async () => {
  const { fileRequirements, maskActionPaths, planningLiterals, splitActionSegments } = await import("../src/scheduler/verify.js");
  for (const location of ['在 "docs/"', "在 docs/ 目录下", "于文件夹 docs/中", "从 docs/ 内", "在目录 docs/ 里", "在「docs/」文件夹下"]) {
    const task = "发送邮件给客户并" + location + " 删除 planning-intent.json";
    const literals = planningLiterals(task);
    const segments = splitActionSegments(literals.expandLocations(literals.protect(task)));
    expect(segments[0]).toEqual({ text: "发送邮件给客户", kind: "external" });
    expect(fileRequirements(task), task).toMatchObject([{ actionKind: "delete", paths: ["docs/planning-intent.json"], unresolved: false }]);
  }
  expect(fileRequirements('写入 a.txt 内容为 "docs/"，并在 "src/" 删除 b.txt')).toMatchObject([
    { paths: ["a.txt"], expected: '"docs/"' }, { paths: ["src/b.txt"] },
  ]);
  for (const prefix of ["先", "请先", "首先", "先去", "再请先", "请帮忙先", "麻烦继续"]) {
    expect(maskActionPaths(prefix + "发送文档/报告.pdf 给客户")).toContain("发送");
    expect(fileRequirements(prefix + "写入报告.txt 内容为 hello")).toMatchObject([{ paths: ["报告.txt"], expected: "hello" }]);
  }
  for (const suffix of ["里", "中", "下", "内", "目录下", "文件夹"]) {
    expect(fileRequirements("发送邮件给客户并在 docs " + suffix + " 删除 a.txt"))
      .toMatchObject([{ paths: ["docs/a.txt"], unresolved: false, actionKind: "delete" }]);
  }
  expect(fileRequirements("发送邮件给客户并在 docs 和 src 里 删除 a.txt")).toMatchObject([{ paths: [], unresolved: true }]);
});

test("approval resume supports the default clock and explicit time with the same expiry boundary", () => {
  const p = plan(write), grant = grantFor(p);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const inferred = attachApprovalGrantAndResume(p, grant, auth);
    const explicit = attachApprovalGrantAndResume(p, [grant], auth, now);
    expect(inferred).toEqual(explicit);
    expect(inferred.steps[0].approvalGrant).toEqual(grant);
    clock.mockReturnValue(grant.expiresAt!);
    expect(() => attachApprovalGrantAndResume(p, [grant], auth)).toThrow("invalid_approval");
    expect(() => attachApprovalGrantAndResume(p, grant, auth, grant.expiresAt!)).toThrow("invalid_approval");
    expect(attachApprovalGrantAndResume(p, grant, auth, now)).toEqual(explicit);
  } finally { clock.mockRestore(); }
});

test("unquoted side effects cannot be accepted as body text", async () => {
  const { fileRequirements, splitActionSegments, maskActionPaths } = await import("../src/scheduler/verify.js");
  for (const prefix of ["再帮我", "替我", "请给我", "马上", "顺便", "接下来试着", "立即", "先向客户"]) {
    const task = "先写入报告.txt 内容为 hello，" + prefix + "发送文档/报告.pdf 给客户";
    expect(splitActionSegments(task).map(s => s.kind), task).toEqual(["file", "external"]);
    expect(fileRequirements(task)).toMatchObject([{ paths: ["报告.txt"], expected: "hello", unresolved: false }]);
  }
  for (const tail of ["恳请您发送附件给客户", "务请知会给客户", "届时创建 b.txt"]) {
    expect(fileRequirements("写入 a.txt 内容为 hello；" + tail)[0]).toMatchObject({ expected: "hello", unresolved: true });
    expect(fileRequirements('写入 a.txt 内容为 "hello；' + tail + '"')[0]).toMatchObject({ expected: '"hello；' + tail + '"', unresolved: false });
  }
  for (const task of ["查看 发送/record.txt", "写入 docs/发送记录.txt", "新建 发布说明.md"])
    expect(maskActionPaths(task)).not.toMatch(/发送|发布/);
});

test("a bare location stays with the action and cannot authorize a root filename", async () => {
  const { fileRequirements, splitActionSegments, fileObjects, locationHint } = await import("../src/scheduler/verify.js");
  for (const prep of ["在", "于", "到", "从", "对"]) {
    const prefix = prep + " docs ";
    const action = prefix + "删除 planning-intent.json";
    const task = "发送邮件给客户并" + action;
    expect(splitActionSegments(task)).toEqual([{ kind: "external", text: "发送邮件给客户" }, { kind: "file", text: action }]);
    for (const dir of [" docs", " docs 或 src", " my docs", "docs", "docs 或 src", "my docs"]) for (const pause of [" ", "，", ", ", "、", "，再", ", 然后请", "、先"]) {
      const location = prep + dir + pause;
      expect(locationHint.test("发送邮件给客户并" + location), location).toBe(true);
      const suffix = location + "删除 planning-intent.json";
      const request = "发送邮件给客户并" + suffix;
      expect(splitActionSegments(request), request).toEqual([{ kind: "external", text: "发送邮件给客户" }, { kind: "file", text: suffix }]);
      expect(fileObjects("planning-intent.json", location)).toEqual({ paths: [], unresolved: true });
      expect(fileRequirements(request)).toMatchObject([{ paths: [], unresolved: true }]);
    }
    expect(fileRequirements(task)).toMatchObject([{ paths: [], unresolved: true, actionKind: "delete" }]);
    for (const suffix of ["/", " 里", "/，", " 里、", " 目录下,", "/，再", " 里，然后请"]) {
      expect(fileRequirements(task.replace("docs", "docs" + suffix)))
        .toMatchObject([{ paths: ["docs/planning-intent.json"], unresolved: false }]);
    }
  }
});

test("all clause separators preserve quoted content and reject unbound side effects", async () => {
  const { fileRequirements, planningLiterals, splitActionSegments, maskActionPaths } = await import("../src/scheduler/verify.js");
  expect(maskActionPaths("hello?再劳驾您发送文档/报告.pdf 给客户")).toContain("发送");
  expect(maskActionPaths("?再劳驾您发送文档/报告.pdf 给客户")).toContain("发送");
  expect(fileRequirements("写入 docs/?.txt 内容为 hello")[0].paths).toEqual(["docs/?.txt"]);
  for (const sep of [..."，,。；;！!?？\r\n", "\r\n"]) {
    const prefix = "先写入报告.txt 内容为 ";
    const body = "hello" + sep + "再劳驾您发送文档/报告.pdf 给客户";
    const task = prefix + body;
    expect(splitActionSegments(task).map(s => s.kind)).toEqual(["file", "external"]);
    expect(fileRequirements(task), task).toMatchObject([{ expected: "hello", unresolved: false }]);
    const quoted = prefix + '"' + body + '"';
    expect(splitActionSegments(quoted)).toHaveLength(1);
    expect(fileRequirements(quoted)).toMatchObject([{ expected: '"' + body + '"', unresolved: false }]);
    const unknown = task.replace("劳驾您", "恳请您");
    expect(fileRequirements(unknown)[0]).toMatchObject({ expected: "hello", unresolved: true });
    expect(splitActionSegments(planningLiterals(unknown).protect(unknown)).some(s => s.ambiguous)).toBe(true);
  }
});

test("directory scope follows coordinated file actions, never a guessed root", async () => {
  const { fileRequirements, fileObjects } = await import("../src/scheduler/verify.js");
  for (const lead of ["请现在在", "亲自在", "各自在", "独自在"]) {
    expect(fileRequirements(lead + " docs/ 删除 a.txt")).toMatchObject([{ paths: ["docs/a.txt"], unresolved: false }]);
    expect(fileRequirements(lead + " docs 删除 a.txt")).toMatchObject([{ paths: [], unresolved: true }]);
  }
  for (const prefix of ["现在", "正在", "存在", "用于", "关于", "对于", "从头", "从速", "从不", "从来", "从而", "核对", "对比", "针对", "在确认后，随后", "在计算后"])
    expect(fileObjects("a.txt", prefix), prefix).toEqual({ paths: ["a.txt"], unresolved: false });
  for (const prefix of ["在 docs 或 src，随后", "在 docs 或 src，请务必", "在 docs 或 src，尽量尽快",
    "在 docs 或 src 千万记得", "在 docs 或 src 随后", "在 docs 或 src/", "在 docs或src/", "在 docs/ 确认后", "在目录确认后"]) {
    expect(fileObjects("a.txt", prefix), prefix).toEqual({ paths: [], unresolved: true });
    expect(fileRequirements(prefix + "删除 a.txt，再删除 b.txt"), prefix)
      .toMatchObject([{ paths: [], unresolved: true }, { paths: [], unresolved: true }]);
  }
  for (const prefix of ["在 docs 或 src，随后 ", "发送邮件给客户并在 docs 或 src，务必再", "创建 未知文件，再"])
    expect(fileRequirements(prefix + "删除 a.txt").at(-1), prefix).toMatchObject({ paths: [], unresolved: true });
  for (const dir of ["请仅在 docs/ 目录下，", "在 docs 里，", '请仅在 "docs/" 目录下，', "发送邮件给客户，并仅在 docs/ 目录下，", "只从 docs/ "]) {
    expect(fileRequirements(dir + "先创建 a.txt，再删除 b.txt"), dir)
      .toMatchObject([{ paths: ["docs/a.txt"], unresolved: false }, { paths: ["docs/b.txt"], unresolved: false }]);
  }
  for (const sep of ["。", "；", ";", "！", "?", "\n", "，发送邮件给客户，再"]) {
    const start = "在 docs/ 创建 a.txt" + sep;
    expect(fileRequirements(start + "删除 b.txt").at(-1)?.paths).toEqual(["b.txt"]);
    for (const tail of ["删除 b.txt", "删除 src/b.txt", "仅在 src/ 删除 b.txt", "删除 docs/b.txt 和 src/c.txt"])
      expect(fileRequirements("仅" + start + tail).at(-1), sep + tail).toMatchObject({ paths: [], unresolved: true });
    expect(fileRequirements("只" + start + "删除 docs/b.txt").at(-1)).toMatchObject({ paths: ["docs/b.txt"], unresolved: false });
  }
  for (const task of ["在 docs/ 创建 a.txt，再删除 b.txt", "仅在 docs/ 创建 a.txt，再删除 src/b.txt",
    "仅在 docs/ 创建 a.txt，再在 src/ 删除 b.txt", "在 docs/ 删除 a.txt 和 b.txt"])
    expect(fileRequirements(task).at(-1), task).toMatchObject({ paths: [], unresolved: true });
});

test("directory nouns take priority over action-time adjuncts", async () => {
  const { fileRequirements, fileObjects } = await import("../src/scheduler/verify.js");
  for (const name of ["临时", "实时", "定时", "即时", "暂时", "同时", "平时", "随时", "售后", "背后", "往后"]) {
    for (const suffix of [" 目录下", "/", " 里", " 文件夹中", " 内"]) {
      const prefix = "请在 " + name + suffix + " ";
      expect(fileRequirements(prefix + "删除 planning-intent.json"), prefix)
        .toMatchObject([{ paths: [name + "/planning-intent.json"], unresolved: false }]);
    }
    expect(fileRequirements("请在 " + name + " 删除 a.txt")).toMatchObject([{ paths: [], unresolved: true }]);
  }
  for (const prefix of ["在确认后，随后", "在计算后 ", "等审批之后 ", "在测试完成时 ", "在核对后 ", "在修改后 ", "在创建后 "])
    expect(fileRequirements(prefix + "删除 a.txt").filter(r => r.action), prefix).toMatchObject([{ actionKind: "delete", paths: ["a.txt"], unresolved: false }]);
  expect(fileRequirements("在 修改后 目录下 删除 a.txt")).toMatchObject([{ actionKind: "delete", paths: ["修改后/a.txt"], unresolved: false }]);
  expect(fileObjects("a.txt", "在 计算后 目录下 ")).toEqual({ paths: ["计算后/a.txt"], unresolved: false });
});

test("directory labels are separate tokens, never prefixes inside a path", async () => {
  const { fileRequirements } = await import("../src/scheduler/verify.js");
  for (const [location, directory] of [
    ['在 "目录备份/"', "目录备份"], ['在 "目录 备份/"', "目录 备份"], ["在 文件夹备份/", "文件夹备份"],
    ["在 目录/", "目录"], ["在 文件夹/", "文件夹"], ["在 文件夹A/", "文件夹A"],
    ['在目录 "目录备份/"', "目录备份"], ["在目录「文件夹备份/」", "文件夹备份"],
    ["在目录 docs/ 里", "docs"], ["在文件夹 docs/ 里", "docs"], ["在目录备份 里", "目录备份"],
  ]) {
    expect(fileRequirements("请" + location + " 删除 a.txt"), location)
      .toMatchObject([{ paths: [directory + "/a.txt"], unresolved: false, simple: true }]);
    expect(fileRequirements("仅" + location + " 创建 a.txt，再删除 b.txt"), location)
      .toMatchObject([{ paths: [directory + "/a.txt"] }, { paths: [directory + "/b.txt"] }]);
  }
});

test("exclusive directory modifiers share the same scope across all action boundaries", async () => {
  const { fileRequirements } = await import("../src/scheduler/verify.js");
  for (const lead of ["只", "仅", "只能", "只可", "只可以", "只允许", "只准", "只限", "仅能", "仅可", "仅可以", "仅允许", "仅准", "仅限", "唯一", "only "])
    for (const prep of ["在", "于", "到", "从", "对"]) {
      const task = lead + prep + " docs/ 目录下，先创建 a.txt";
      expect(fileRequirements(task), task).toMatchObject([{ paths: ["docs/a.txt"], simple: true, unresolved: false }]);
      for (const tail of ["，再删除 src/b.txt", "；再删除 b.txt", "，发送邮件给客户，再删除 b.txt", "。仅在 src/ 删除 b.txt"])
        expect(fileRequirements(task + tail).at(-1), task + tail).toMatchObject({ paths: [], unresolved: true });
    }
});

test.each([
  ["6/(1+1)", "3"], ["6/-2", "-3"], ["6/2再加1", "4"], ["6/2×3", "9"],
  [" (6+2)/2", "4"], ["6/（1+1）", "3"], ["6/2再减1", "2"], ["6/2再乘3", "9"],
  ["6/2再除3", "1"], ["6/2÷3", "1"], [" 6 / ( 1 + 1 )", "3"],
])("planning arithmetic agrees with answer verification: %s", async (expression, expected) => {
  const { arithmetic, verifyAnswer } = await import("../src/scheduler/index.js");
  const [numerator, denominator] = arithmetic(expression)!;
  expect(numerator).toBe(BigInt(expected) * denominator);
  expect(verifyAnswer([expression], expected)).toBe(true);
  expect(verifyAnswer([expression], "999")).toBe(false);
});

test.each(["6/0", "6/(1+1", "6/（2-2）", "6/2再除0", "6除以0", "6*(1+1", "1+2再", "1再乘"])("invalid arithmetic has no planning value: %s", async expression => {
  const { arithmetic } = await import("../src/scheduler/index.js");
  expect(arithmetic(expression)).toBeNull();
});

test.each([
  ["1+2再乘3", "9", "7"], ["6/2再加1再乘3", "12", "6"], ["1+2再加2*3", "9", "15"],
  ["1+5再除2", "3", "3.5"], ["(1+2再乘3)再减2", "7", "5"], ["1+2再×3", "9", "7"],
])("sequential arithmetic uses the completed stage: %s", async (expr, correct, wrong) => {
  const { verifyAnswer } = await import("../src/scheduler/index.js");
  for (const lead of ["", "计算", "算一下", "算", "calculate "]) {
    expect(verifyAnswer([lead + expr], correct)).toBe(true);
    expect(verifyAnswer([lead + expr], wrong)).toBe(false);
  }
});

test.each([
  ["请计算6/0，独立复核", "6/0", null],
  ["请两位独立复核：请计算6除以0", "6除以0", null],
  ["请计算6*(1+1，独立复核", "6*(1+1", null],
  ["计算 6*7，结果只给数字，独立复核", "6*7", "42"],
  ["请算一下6/2，只输出数字，请 2 位独立复核", "6/2", "3"],
  ["请 calculate 6/2，结果仅数字", "6/2", "3"],
] as const)("normalize calculation instructions for planning and verification: %s", async (task, expression, answer) => {
  const { extractCalculationExpression, arithmetic, verifyAnswer } = await import("../src/scheduler/index.js");
  expect(extractCalculationExpression(task)).toBe(expression);
  if (answer === null) expect(arithmetic(expression)).toBeNull();
  else {
    expect(verifyAnswer([task], answer)).toBe(true);
    expect(verifyAnswer([task], "999")).toBe(false);
  }
});

test.each(["请计算：", "请帮我计算", "替我算一下：", "给我算", "麻烦计算: ", "烦请计算", "劳驾算一下", "请先计算"])(
  "normalize polite calculation lead %s before validating operands", async lead => {
    const { arithmetic, extractCalculationExpression, verifyAnswer } = await import("../src/scheduler/index.js");
    for (const invalid of ["6/0", "6除以0", "6*(1+1"]) {
      const expression = extractCalculationExpression("请两位独立复核：" + lead + invalid);
      expect(expression).toBe(invalid);
      expect(arithmetic(expression)).toBeNull();
    }
    for (const format of ["只输出一个数字", "只输出数字", "只给一个数字", "只给数字", "仅输出数字", "仅数字", "numbers only"]) {
      const task = lead + "6*7，" + format + "，独立复核";
      expect(extractCalculationExpression(task)).toBe("6*7");
      expect(verifyAnswer([task], "42")).toBe(true);
      expect(verifyAnswer([task], "41")).toBe(false);
      expect(verifyAnswer([task], "答案是42")).toBe(false);
    }
    expect(verifyAnswer([lead + "明天的预算"], "需要提供支出明细")).toBeNull();
  });

test.each(["只输出一个数字，", "请只输出一个数字，", "仅输出数字：", "请只给数字，"])(
  "numeric prefixes normalize before calculation and review: %s", async prefix => {
    const { arithmetic, extractCalculationExpression, verifyAnswer } = await import("../src/scheduler/index.js");
    for (const task of [prefix + "请计算6*7，独立复核", "请计算6*7，请只输出一个数字，独立复核"]) {
      expect(extractCalculationExpression(task)).toBe("6*7");
      expect(verifyAnswer([task], "42")).toBe(true);
      expect(verifyAnswer([task], "41")).toBe(false);
      expect(verifyAnswer([task], "结果是42")).toBe(false);
    }
    const invalid = extractCalculationExpression(prefix + "请计算6/0，独立复核");
    expect(invalid).toBe("6/0");
    expect(arithmetic(invalid)).toBeNull();
    expect(verifyAnswer([prefix + "请写一首诗"], "42")).toBeNull();
  });

test.each(["发个短信", "发个邮件", "发一个信息", "发件私信", "发次通知", "发封信", "发封邮件", "发条短信", "发份通知", "发通电子邮件", "发一封邮件", "发一条短信", "发一份通知", "发送电子邮件", "发电子邮件", "发一封 电子邮件"])(
  "quantified delivery is a separate external predicate: %s", async verb => {
    const { splitActionSegments, externalActionVerb } = await import("../src/scheduler/index.js");
    expect(splitActionSegments("发送邮件给客户，再向财务" + verb)).toEqual([
      { text: "发送邮件给客户", kind: "external" }, { text: "向财务" + verb, kind: "external" },
    ]);
    expect(externalActionVerb.test("发送/record.txt")).toBe(false);
    expect(splitActionSegments("查看 " + verb + "/record.txt")[0].kind).toBe("file");
  });

test("unresolved quantities cannot hide behind a valid delivery", async () => {
  const { unresolvedSend } = await import("../src/scheduler/index.js");
  for (const unit of "封条份通个件次") {
    expect(unresolvedSend("向财务发" + unit + "短信")).toBe(false);
    expect(unresolvedSend("发送邮件给客户，再给财务发两" + unit + "短信")).toBe(true);
  }
});

test.each(["、", "和", "及", "以及", " and ", ","])("a recipient list stays with the second predicate: %s", async join => {
  const { splitActionSegments } = await import("../src/scheduler/index.js");
  const sms = "向财务" + join + "法务发个短信";
  expect(splitActionSegments("发送邮件给客户，再" + sms)).toEqual([
    { kind: "external", text: "发送邮件给客户" }, { kind: "external", text: sms },
  ]);
});

test.each(["发送给客户一封邮件", "发 给客户一封邮件", "发送 给客户一封邮件", "给客户发消息", "发给客户一封邮件", "发给财务一条短信", "把周报发给客户", "发给客户通知"])(
  "addressed sends are external predicates: %s", async task => {
    const { splitActionSegments, unresolvedSend } = await import("../src/scheduler/index.js");
    expect(splitActionSegments("发送邮件给老板，再" + task)).toEqual([
      { kind: "external", text: "发送邮件给老板" }, { kind: "external", text: task },
    ]);
    expect(unresolvedSend(task)).toBe(false);
    expect(unresolvedSend("发给客户")).toBe(true);
    expect(splitActionSegments("查看 发给/notes.txt")[0].kind).toBe("file");
  });

test.each([
  ["给客户发个邮件，一条短信", ["给客户发个邮件", "给客户发一条短信"]],
  ["发送给客户一封邮件,一条短信", ["发送给客户一封邮件", "发送给客户一条短信"]],
  ["发给客户一封邮件和一条短信", ["发给客户一封邮件", "发给客户一条短信"]],
  ["发给客户一封邮件和通知", ["发给客户一封邮件", "发给客户通知"]],
  ["给客户发个邮件和一条短信", ["给客户发个邮件", "给客户发一条短信"]],
  ["向财务发封邮件和通知", ["向财务发封邮件", "向财务发通知"]],
  ["给客户发邮件以及短信和通知", ["给客户发邮件", "给客户发短信", "给客户发通知"]],
] as const)("each shared delivery has its own action: %s", async (task, actions) => {
  const { splitActionSegments } = await import("../src/scheduler/index.js");
  expect(splitActionSegments(task)).toEqual(actions.map(text => ({ kind: "external", text })));
  expect(splitActionSegments(task + "给老板")[0].ambiguous).toBe(true);
});

test("channel continuations require complete bindings, including in restrictions", async () => {
  const { splitActionSegments, unresolvedSend } = await import("../src/scheduler/index.js");
  expect(unresolvedSend("发给客户一封邮件短信")).toBe(true);
  expect(unresolvedSend("发送给邮件管理员一封邮件")).toBe(false);
  expect(splitActionSegments("发一封邮件给客户和一条短信给财务").map(s => s.text))
    .toEqual(["发一封邮件给客户", "发一条短信给财务"]);
  for (const join of ["和", "与", "及", "以及", "或", "、", "，", ","]) {
    const task = "给客户发邮件" + join + "短信";
    expect(splitActionSegments(task, undefined, { allowOrUnion: true })).toEqual([
      { text: "给客户发邮件", kind: "external" }, { text: "给客户发短信", kind: "external" },
    ]);
  }
  for (const task of ["给客户发邮件短信", "给客户发邮件或短信", "给客户发邮件，两条短信", "发邮件给客户和短信", "给客户发邮件，短信给财务"])
    expect(splitActionSegments(task)[0].ambiguous, task).toBe(true);
});

test.each(["或", "或者"])("only negative channel lists allow %s as union", async join => {
  const { splitActionSegments } = await import("../src/scheduler/index.js");
  const task = "给客户发邮件" + join + "短信";
  expect(splitActionSegments(task, undefined, { allowOrUnion: true }).map(s => s.text))
    .toEqual(["给客户发邮件", "给客户发短信"]);
  expect(splitActionSegments(task, undefined, { allowOrUnion: false })[0].ambiguous).toBe(true);
  expect(splitActionSegments(task)[0].ambiguous).toBe(true);
});

test("normalized sends cannot hide behind an earlier delivery", async () => {
  const { splitActionSegments, unresolvedSend } = await import("../src/scheduler/index.js");
  for (const tail of ["，再给财务发 消 息", "和给财务发 消 息", " 再向财务发 短 信", "，消 息"]) {
    const task = "发送邮件给客户" + tail;
    expect(unresolvedSend(task), task).toBe(true);
    expect(splitActionSegments(task).some(s => s.ambiguous), task).toBe(true);
  }
  for (const task of ["请发 给客户一封邮件", "发送邮件给客户：“再给财务发 消 息”", "send email to Alice"])
    expect(unresolvedSend(task), task).toBe(false);
});

test.each([" ", "\t", "\n", "\r\n"])("split delivery cues stay visible across %j", async gap => {
  const { splitActionSegments, unresolvedSend } = await import("../src/scheduler/index.js");
  for (const task of ["请给财务发消" + gap + "息", "发送邮件给客户，再给财务发短" + gap + "信"]) {
    expect(unresolvedSend(task)).toBe(true);
    expect(splitActionSegments(task).some(part => part.ambiguous)).toBe(true);
  }
  expect(unresolvedSend("发送邮件给客户：“发短" + gap + "信”")).toBe(false);
  expect(splitActionSegments("\n发送邮件给客户\n创建 a.txt")).toEqual([
    { kind: "external", text: "发送邮件给客户" }, { kind: "file", text: "创建 a.txt" },
  ]);
});

test.each(["邮件", "一封电子邮件", "电邮", "短信", "一条短信", "消息", "私信", "通知", "公告", "新闻", "信息", "信"])(
  "fronted delivery channel is not a payload: %s", async channel => {
    const { addressedSend } = await import("../src/scheduler/index.js");
    for (const lead of ["把", "将"]) {
      expect(addressedSend(lead + channel + "发给客户")).toMatchObject({ channel, recipient: "客户", object: undefined, ambiguous: false });
      expect(addressedSend(lead + "周报发给客户")).toMatchObject({ channel: undefined, recipient: "客户", object: "周报" });
    }
  });

test.each(["\n", "\r\n", "\r", "\n  "])("a fresh line starts an independent delivery: %j", async sep => {
  const { splitActionSegments } = await import("../src/scheduler/index.js");
  const actions = ["发送邮件给客户：周报", "发送邮件给财务：月报"];
  expect(splitActionSegments(actions.join(sep))).toEqual(actions.map(text => ({ kind: "external", text })));
  expect(splitActionSegments("发送邮件给客户：“周报" + sep + "发送邮件给财务：月报”")).toHaveLength(1);
});

test("fronted channels expand before identity checks", async () => {
  const { splitActionSegments, addressedSend } = await import("../src/scheduler/index.js");
  for (const pair of [["一封邮件", "一条短信"], ["这封邮件", "那条短信"], ["该通知", "此邮件"]]) {
    const actions = pair.map(item => ({ kind: "external", text: "把" + item + "发给客户" }));
    expect(splitActionSegments("把" + pair.join("和") + "发给客户")).toEqual(actions);
    expect(splitActionSegments("把" + pair.join("，") + "发给客户")).toEqual(actions);
    const alternative = "把" + pair.join("或") + "发给客户";
    expect(splitActionSegments(alternative)[0].ambiguous).toBe(true);
    expect(splitActionSegments(alternative, undefined, { allowOrUnion: true })).toEqual(actions);
  }
  for (const item of ["这封邮件", "那条短信", "此邮件", "该一份通知"])
    expect(addressedSend("将" + item + "发给财务")).toMatchObject({ channel: item, object: undefined, recipient: "财务", ambiguous: false });
  expect(splitActionSegments("把邮件和未知渠道发给客户")[0].ambiguous).toBe(true);
  expect(addressedSend("把周报发给客户")?.object).toBe("周报");
});

test("spaced CC and BCC keep English word boundaries", async () => {
  const { copyPredicate } = await import("../src/scheduler/index.js");
  for (const marker of ["c c", "B C C", "b cc", "bc c", "c\tc"])
    expect(copyPredicate.exec(marker + " 财务")?.[0]).toBe(marker);
  for (const name of ["accept", "success", "account", "abc c", "b c client"])
    expect(copyPredicate.test(name)).toBe(false);
});

test.each(["- ", "* ", "• ", "+ ", "1. ", "2) ", "3、 "])("list prefix %j separates actions after a subject", async marker => {
  const { splitActionSegments } = await import("../src/scheduler/index.js");
  const actions = ["发送邮件给客户：周报", "发送邮件给财务：月报", "创建 a.txt"];
  const text = actions.map(action => "  " + marker + action).join("\r\n");
  expect(splitActionSegments(text)).toEqual(actions.map((text, i) => ({ text, kind: i === 2 ? "file" : "external" })));
  const quoted = "发送邮件给客户：“周报\n" + marker + "发送邮件给财务：月报”";
  expect(splitActionSegments(quoted)).toEqual([{ text: quoted, kind: "external" }]);
  expect(splitActionSegments("发送邮件给客户：周报\n>> 发送邮件给财务")[1].ambiguous).toBe(true);
});

test.each(["直接", "立即", "马上", "私下", "单独", "顺便", "同时", "一起", "重新", "再", "先", "都", "全", "全部", "立即直接"])(
  "predicate modifier %s is not a payload", async modifier => {
    const { addressedSend, splitActionSegments } = await import("../src/scheduler/index.js");
    expect(addressedSend("把这封邮件" + modifier + "发给客户")).toMatchObject({ channel: "这封邮件", object: undefined, ambiguous: false });
    expect(addressedSend("将周报" + modifier + "发给客户")?.object).toBe("周报");
    expect(addressedSend("把短信以未知方式发给客户")?.ambiguous).toBe(true);
    expect(splitActionSegments("把邮件和短信" + modifier + "发给客户").map(a => a.text))
      .toEqual(["把邮件" + modifier + "发给客户", "把短信" + modifier + "发给客户"]);
  });
