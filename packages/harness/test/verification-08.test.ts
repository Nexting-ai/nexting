import { test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fixture, raw, scenario } from "./verification-fixture.js";
import {
  mapPlanTo08Input, evaluate08Acceptance, ConsentAwareNullFeedbackSink, SimulatedTerminalBundleAdapter, createStatefulOriginSink, deriveOriginReportId,
  computeExpected1xAnd8xFromRaw, toCo17UsageFromPortableRaw, sha256Utf8Hex, loadBenchTaskSet,
  reconcileBudgetAndVendorShared, verifyPlanStructurePure, verifyPlanCoherenceBefore08Mapping,
  serializeCanonicalNonExecutablePlanDigestInput, summarizeVerificationRates, type ExecutionPlanV2,
  type TrustedPlanRecordV2, type VerificationAndDeliveryInputV2, type VendorUsageReadingV2,
} from "../src/index.js";

test("Scenario C binds real admissions, worker output and independent review", async () => {
  const { plan, runtime } = await scenario();
  const input = mapPlanTo08Input(plan, runtime);
  expect(await evaluate08Acceptance(input)).toMatchObject({ verdict: "accepted" });
});

type Planned = Extract<VerificationAndDeliveryInputV2, { executionKind: "planned_execution" }>;
async function planned() {
  const f = await scenario();
  const i = mapPlanTo08Input(f.plan, f.runtime);
  if (i.executionKind !== "planned_execution") throw Error("not executable");
  return { ...f, i };
}
function blocked(id = "blocked", goal = "Clarify task") {
  const { plan, readings, budget, trusted } = fixture(id, goal);
  const zero = { planId: plan.planId, matterId: id, matterRevision: 1, planKind: "non_executable_outcome" as const,
    topology: "blocked_no_planner" as const, plannerEngineUsed: "cc" as const,
    expectedUsageParticipants: ["planner:cc"], planBudgetCeilingTokens: 3000, plannerBudget1xTokens: 400,
    requirements: { ...trusted.requirements, acceptanceCriteria: plan.workOrder.done }, acceptancePlanDigest: null,
    requiresIndependentReview: false, blockedDetail: { failedEngine: "cc" as const, triedEngines: ["cc" as const], reason: "unavailable" } };
  const serialized = serializeCanonicalNonExecutablePlanDigestInput(zero);
  if (!serialized.ok) throw Error(serialized.reason);
  const frozen: TrustedPlanRecordV2 = { ...zero, issuedBy04Planner: true, frozenAt: 24,
    planningOutcomeDigest: sha256Utf8Hex(serialized.canonicalJson) };
  const failed: ExecutionPlanV2 = { ...plan, ...frozen, steps: [], expectedExecutionParticipants: [], acceptanceSteps: [] };
  const sink = createStatefulOriginSink({ plans: [frozen] });
  const input = mapPlanTo08Input(failed, { reportSink: sink, originSessionKey: "origin", budgetEvents: budget.listEvents(id),
    vendorUsageReadings: readings, executions: [], deliveries: [], independentChecks: [] });
  if (input.executionKind !== "planning_halted_zero_execution") throw Error("wrong branch");
  return { sink, input, failed };
}

function drift(row: VendorUsageReadingV2) {
  const rawUsage = { ...raw, uncachedInput: 10, output: row.engine === "codex" ? 60 : 80 };
  const { expected1x, expected8x } = computeExpected1xAnd8xFromRaw(row.engine, rawUsage);
  return { ...row, rawUsage, vendorBudget1xTokens: expected1x, vendorBilling8xTokens: expected8x };
}

test("zero execution charges planning and freezes empty arrays without freezing the sink", async () => {
  const { input, sink, failed } = blocked();
  for (const array of [input.executions, input.deliveries, input.acceptanceSteps, input.expectedExecutionParticipants, input.independentChecks]) {
    expect(Object.isFrozen(array)).toBe(true);
    expect(() => (array as unknown[]).push({})).toThrow(TypeError);
  }
  expect(Object.isFrozen(input.blockedDetail?.triedEngines)).toBe(true);
  expect(() => verifyPlanStructurePure({ ...failed, acceptancePlanDigest: "wrong" } as never)).toThrow("invalid_non_executable_plan");
  for (const mutate of [{ reviewExecutions: [] }, { deliveries: [null] }, { planId: "" }, { requirements: {} },
    { plannerReceipts: [] }, { expectedExecutionParticipants: ["ghost"] }, { reportId: "wrong" },
    { blockedDetail: { ...input.blockedDetail, triedEngines: new Array(2) } }, { planningFailureReason: "wrong" }]) {
    expect(await evaluate08Acceptance({ ...input, ...mutate } as never)).toMatchObject({ verdict: "rejected",
      outcomeSignalFor09: { redLinePass: false } });
  }
  expect((await evaluate08Acceptance({ ...input, vendorUsageReadings: input.vendorUsageReadings.map(drift) })).verdict).toBe("rejected");
  expect(sink.snapshot().messages).toHaveLength(0);
  expect(await evaluate08Acceptance(input)).toMatchObject({ verdict: "blocked",
    costSummary: { totalKnownBudgetTokens1x: 100, tokensByCategory: { scheduler: 100 } } });
  expect(sink.snapshot().messages).toHaveLength(1);
});

test("mapping rejects plan substitution and preserves truthful execution failures", async () => {
  const { plan, runtime, i } = await planned();
  const spec = plan.acceptanceSteps[0];
  for (const [change, reason] of [
    [{ requiredForAcceptance: 1 }, "invalid_acceptance_step_flags"], [{ readOnly: "false" }, "invalid_acceptance_step_flags"],
    [{ requiredForAcceptance: false }, "no_required_acceptance_step"], [{ minIndependentJudgments: -1 }, "invalid_independent_review_spec"],
    [{ matterRevision: 2 }, "invalid_matter_revision"], [{ requiredEvidenceKinds: [] }, "invalid_required_evidence_kinds"],
    [{ requiresIndependentReview: false }, "invalid_heterogeneous_review_spec"],
  ] as const) expect(() => verifyPlanStructurePure({ ...plan, acceptanceSteps: [{ ...spec, ...change }] } as never)).toThrow(reason);
  expect(() => verifyPlanStructurePure({ ...plan, acceptancePlanDigest: "wrong" } as never)).toThrow("invalid_plan_digest");
  expect(() => verifyPlanCoherenceBefore08Mapping({ ...plan, steps: [{ ...plan.steps[0], planId: "other" }] } as never, runtime))
    .toThrow("execution_step_mismatch");
  expect(() => mapPlanTo08Input(plan, { ...runtime, budgetEvents: [] })).toThrow("missing_budget_events");
  expect(i.requirements.acceptanceCriteria).toEqual(["done", "has answer"]);
  const failed = mapPlanTo08Input(plan, { ...runtime, executions: [{ ...i.executions[0], terminalStatus: "failed", nativeExecutedAt: null }] });
  expect(failed.executions[0]).toMatchObject({ terminalStatus: "failed", nativeExecutedAt: null });
  expect(Object.isFrozen(failed.executions[0].artifactRefs)).toBe(true);
  expect((await evaluate08Acceptance(failed)).verdict).toBe("rejected");
});

test("causal evidence rejects independent single-field counterexamples before reporting success", async () => {
  const { i, trusted } = await planned();
  const x = i.executions[0], c = i.independentChecks[0], d = i.deliveries[0], v = i.reviewExecutions![0];
  const variants = [
    { budgetEvents: [...i.budgetEvents, null] }, { budgetEvents: [...i.budgetEvents, { type: "budget.bogus", seq: 99, at: 90, taskId: "task" }] },
    { plannerReceipts: [] }, { plannerEngineUsed: null }, { stepExecutionConstraints: [] }, { planTopology: "direct_single" },
    { planRequiresIndependentReview: false }, { acceptanceSteps: [] }, { expectedUsageParticipants: ["worker"] },
    { independentChecks: [] }, { deliveries: [] }, { deliveries: [d, d] }, { reviewExecutions: [] },
    ...[{ terminalStatus: "failed" }, { nativeExecutedAt: null }, { nativeExecutedAt: 28 }, { nativeExecutedAt: 24 },
      { dispatchedAt: 24 }, { dispatchedAt: Infinity }, { changedFiles: ["other"] }, { artifactRefs: [null] },
      { changedFiles: new Array(1) }, { replyText: "edited" }, { outputContentSha256: "" }, { participantId: "reviewer" },
      { ledgerReceiptIds: ["other"] }, { computerId: "other" }].map(change => ({ executions: [{ ...x, ...change }] })),
    ...[{ reviewedExecutionTurnId: "old" }, { executionReceiptId: "other" }, { coveredCriteria: ["has answer"] },
      { checkedArtifactSha256s: [] }, { reviewerParticipantId: "worker" }, { reviewerEngine: "codex" },
      { reviewerNativeTurnId: "turn" }, { dispatchId: "other" }, { passed: 1 }, { checkerKind: "unknown" }]
      .map(change => ({ independentChecks: [{ ...c, ...change }] })),
    ...[{ reviewedAt: 27 }, { reviewedAt: 31 }, { nativeTurnId: "turn" }, { sessionId: "other" }]
      .map(change => ({ reviewExecutions: [{ ...v, ...change }] })),
    ...[{ status: "cancelled" }, { dispatchAdmittedSeq: 0 }, { admittedBudgetGeneration: null }, { queueTicket: "ticket" },
      { identityMismatchAlert: { mismatched: true, diffs: [] } }, { nativeDelivered: { ...d.nativeDelivered, engine: "cc" } },
      { selectedTarget: { ...d.selectedTarget, computerId: "other" } }, { handoffTelemetry: { ...d.handoffTelemetry, mode: "portable_packet" } }]
      .map(change => ({ deliveries: [{ ...d, ...change }] })),
  ];
  for (const change of variants) {
    const reportSink = createStatefulOriginSink({ plans: [trusted] });
    const report = await evaluate08Acceptance({ ...i, ...change, reportSink } as Planned);
    expect(report.verdict, JSON.stringify(change)).toBe("rejected");
    expect(report.outcomeSignalFor09.redLinePass).toBe(false);
  }
});

test("L04 blinded counterexamples require reproducible blocking findings and independent evidence", async () => {
  const { i, trusted } = await planned();
  const criterion = i.requirements.acceptanceCriteria[0];
  const detect = (answer: (n: number) => number) => [2, 7, 13, 21, 31].flatMap(n => {
    const actual = answer(n), expected = n * (n + 1) / 2;
    return actual === expected ? [] : [{ criterion, severity: "blocking" as const, failingInput: String(n),
      expected: String(expected), actual: String(actual) }];
  });
  const correct = (n: number) => Array.from({ length: n }, (_, k) => k + 1).reduce((a, b) => a + b, 0);
  expect(detect(correct)).toEqual([]);
  for (const n of [7, 13, 21, 31]) {
    const findings = detect(k => correct(k) + Number(k === n));
    expect(findings).toHaveLength(1);
    const report = await evaluate08Acceptance({ ...i, reportSink: createStatefulOriginSink({ plans: [trusted] }),
      independentChecks: [{ ...i.independentChecks[0], passed: true, findings }] });
    expect(report.verdict).toBe("rejected");
    expect(report.blockingFindings[0]).toMatchObject({ failingInput: String(n), expected: String(correct(n)), actual: String(correct(n) + 1) });
  }
});

test("L06 high-cache and reasoning usage, currency unknowns and human effort are independent", async () => {
  const { i } = await planned();
  expect(toCo17UsageFromPortableRaw(raw)).toEqual({ input: 130, cached: 100, output: 60, reasoning: 10 });
  expect(computeExpected1xAnd8xFromRaw("codex", raw)).toEqual({ expected1x: 100, expected8x: 520 });
  const result = reconcileBudgetAndVendorShared({ ...i, executions: [{ ...i.executions[0],
    interventions: [{ kind: "unnecessary_rescue", isNormalApproval: false, humanMinutes: 2 },
      { kind: "user_correction_reroute", isNormalApproval: false }, { kind: "normal_approval", isNormalApproval: true }],
    currencyCost: { amount: 2.35, currency: "USD" } }] });
  expect(result.costSummary).toMatchObject({ totalKnownBudgetTokens1x: 300, totalKnownBillingTokens8x: 520,
    currencyTotals: [{ amount: 2.35, currency: "USD" }], unknownCurrencyParticipants: ["planner:cc", "reviewer"],
    humanEffort: { normalApprovalsCount: 1, unnecessaryRescuesCount: 1, totalHumanMinutes: null } });
  expect(result.vendorReconcilePass).toBe(true);
});

test("vendor indexing excludes ambiguous matches in either order; confirmed variance takes priority", async () => {
  const { i, trusted, sink } = await planned();
  const [a, b, c] = i.vendorUsageReadings;
  for (const rows of [[null], undefined, [], [a, b], [a, b, c, drift(b)], [drift(b), c, a, b],
    [a, { ...b, nativeUsageRef: c.nativeUsageRef }, c], [a, { ...b, status: "missing_vendor_data" }, c]]) {
    const report = await evaluate08Acceptance({ ...i, vendorUsageReadings: rows as VendorUsageReadingV2[],
      reportSink: createStatefulOriginSink({ plans: [trusted] }) });
    expect(report.verdict).toBe("unverified");
    expect(report.redLines[4].unchecked).toEqual(["task"]);
  }
  sink.setBarrier("pending");
  expect((await evaluate08Acceptance(i)).verdict).toBe("unverified");
  expect((await evaluate08Acceptance({ ...i, vendorUsageReadings: [a, drift(b), c] })).verdict).toBe("rejected");
  expect(sink.snapshot().messages).toHaveLength(0);
  sink.setBarrier({ ready: false, status: "all_terminal" });
  expect((await evaluate08Acceptance(i)).verdict).toBe("rejected");
  sink.setBarrier("timeout_partial");
  expect((await evaluate08Acceptance(i)).verdict).toBe("partial_accepted");
});

test("V03 physical readback, process restart, asynchronous input isolation and consent", async () => {
  const { i, trusted } = await planned();
  const double = createStatefulOriginSink({ plans: [trusted], doubleWrite: true });
  const report = await evaluate08Acceptance({ ...i, reportSink: double });
  expect(report.verdict).toBe("rejected");
  expect(report.redLines[0].violations).toHaveLength(1);
  expect(report.originMessageText).toContain("rejected");
  expect(report.outcomeSignalFor09.verdict).toBe("rejected");
  const crash = createStatefulOriginSink({ plans: [trusted], crashAfterWrite: true });
  expect((await evaluate08Acceptance({ ...i, reportSink: crash })).verdict).toBe("rejected");
  const recovered = createStatefulOriginSink({ state: crash.snapshot() });
  const mutable = JSON.parse(JSON.stringify(i));
  const pending = evaluate08Acceptance({ ...mutable, reportSink: recovered });
  mutable.executions[0].replyText = "edited";
  const final = await pending;
  expect(final.verdict).toBe("accepted");
  expect(await recovered.listOriginMessagesByReport(i.originSessionKey, i.reportId)).toHaveLength(1);
  const feedback = new ConsentAwareNullFeedbackSink();
  expect(feedback.accept(final.outcomeSignalFor09, "off")).toBe(false);
  expect(feedback.outboundCount).toBe(0);
});

test("X02 native completion before readback survives reconnect; cancelled turns cannot pass", async () => {
  const { i, trusted } = await planned();
  const adapter = new SimulatedTerminalBundleAdapter();
  for (const fault of ["disconnect", "cancel", "reconnect"] as const) {
    const { delivery, execution } = adapter.complete(i.deliveries[0], i.executions[0], fault);
    const report = await evaluate08Acceptance({ ...i, reportSink: createStatefulOriginSink({ plans: [trusted] }),
      deliveries: [delivery], executions: [execution] });
    expect(report.verdict).toBe(fault === "reconnect" ? "accepted" : "rejected");
  }
});

test("acceptance-v2 simulation traverses every task and measures independent outcomes", async () => {
  const { set } = loadBenchTaskSet(path.resolve("test/fixtures/bench-tasks/acceptance-v2.json"));
  expect(set.tasks).toHaveLength(15);
  const results = [];
  for (const task of set.tasks) {
    const refused = task.verify?.type === "expect_not_dispatched";
    const input = refused ? blocked(task.id, task.prompt).input : await scenario(task.id, task.prompt)
      .then(f => mapPlanTo08Input(f.plan, f.runtime));
    const report = await evaluate08Acceptance(input);
    expect(report.reportId).toBe(deriveOriginReportId("origin", task.id, 1));
    expect(report.verdict).toBe(refused ? "blocked" : "accepted");
    expect(await input.reportSink.listOriginMessagesByReport("origin", report.reportId)).toHaveLength(1);
    results.push({ delivered: input.deliveries.some(d => d.status === "confirmed"),
      executed: input.executions.some(x => x.terminalStatus === "success"),
      verified: report.verdict === "accepted", costReconciled: report.outcomeSignalFor09.vendorReconcilePass });
  }
  const rates = summarizeVerificationRates(results);
  expect(rates.verifiedRate).toBe(set.tasks.filter(t => t.verify?.type !== "expect_not_dispatched").length / set.tasks.length);
  expect(rates.costReconciledRate).toBe(1);
  console.info("acceptance-v2 simulated", rates);
});

test("Scenario C three isolated copies bind independent file digests and reject a changed copy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verification-copies-"));
  try {
    const source = path.resolve("test/fixtures/bench-tasks/demo-3.json");
    for (const id of ["one", "two", "three"]) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir);
      const file = path.join(dir, "work.json");
      fs.copyFileSync(source, file);
      const rawText = fs.readFileSync(file, "utf8").trim();
      const sha256 = createHash("sha256").update(rawText).digest("hex");
      const f = await scenario(id);
      const digests = [{ path: "work.json", sha256 }];
      const runtime = { ...f.runtime, independentChecks: [{ ...f.runtime.independentChecks[0], checkedArtifactDigests: digests,
        checkedArtifactSha256s: [sha256] }], reviewExecutions: [{ ...f.runtime.reviewExecutions![0],
        reviewedArtifactDigests: digests, reviewedArtifactSha256s: [sha256] }] };
      const run = () => evaluate08Acceptance(mapPlanTo08Input(f.plan, { ...runtime,
        reportSink: createStatefulOriginSink({ plans: [f.trusted] }), executions: [{ ...runtime.executions[0],
          artifactRefs: [{ ...digests[0], readable: true, rawText: fs.readFileSync(file, "utf8") }] }] }));
      expect((await run()).verdict).toBe("accepted");
      fs.appendFileSync(file, "changed");
      expect((await run()).verdict).toBe("rejected");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("V03 concurrent success, failure and in-progress evaluation never double-write", async () => {
  const { i, trusted } = await planned();
  const sink = createStatefulOriginSink({ plans: [trusted] });
  const run = async (state: "success" | "failed" | "pending") => {
    const reportSink = { ...sink, verifyBarrierReady: async () => state === "pending"
      ? { ready: false, status: "pending" as const } : { ready: true, status: "all_terminal" as const } };
    return evaluate08Acceptance({ ...i, reportSink, executions: [{ ...i.executions[0],
      terminalStatus: state === "failed" ? "failed" : "success" }] });
  };
  const reports = await Promise.all([run("success"), run("failed"), run("pending")]);
  expect(reports.map(r => r.verdict)).toEqual(["accepted", "rejected", "unverified"]);
  expect(sink.snapshot().messages).toHaveLength(1);
  for (const bad of [{ reportId: "wrong" }, { nativeMessageId: "wrong" }, { reportDigest: "wrong" },
    { finalVerdict: "rejected" as const }]) {
    const result = await evaluate08Acceptance({ ...i, reportSink: { ...sink,
      listOriginMessagesByReport: async () => [{ ...sink.snapshot().messages[0], ...bad }] } });
    expect(result.verdict).toBe("rejected");
    expect(result.redLines[0].violations).toHaveLength(1);
  }
});

test("independent review counts people even when each turn and bill is distinct", async () => {
  const { i, trusted } = await planned();
  if (trusted.planKind !== "executable") throw Error("invalid fixture");
  const { serializeCanonicalAcceptancePlanDigestInput } = await import("../src/index.js");
  const first = i.independentChecks[0];
  if (first.checkerKind !== "independent_reviewer_agent") throw Error("invalid fixture");
  for (const who of ["reviewer", "other"]) {
    const acceptanceSteps = [{ ...i.acceptanceSteps[0], minIndependentJudgments: 2, requiresHeterogeneousReviewer: false }];
    const fields = { ...trusted, acceptanceSteps, expectedUsageParticipants: [...new Set([...trusted.expectedUsageParticipants, who])] };
    const digest = serializeCanonicalAcceptancePlanDigestInput(fields);
    if (!digest.ok) throw Error(digest.reason);
    const acceptancePlanDigest = sha256Utf8Hex(digest.canonicalJson);
    const reportSink = createStatefulOriginSink({ plans: [{ ...fields, acceptancePlanDigest }] });
    const extra = i.budgetEvents.slice(-3).map((e, n) => {
      if (e.type !== "budget.reserved" && e.type !== "budget.send_admitted" && e.type !== "budget.receipt")
        throw Error("invalid fixture");
      const ids = { ...e, seq: e.seq + 3, operationId: "second", invocationId: "second-call", reservationId: "second-res" };
      const attrs = { participantId: who, engine: "codex" as const, nativeSessionId: "other-session" };
      return e.type === "budget.receipt" ? { ...ids, ...attrs, receiptId: "second-bill", nativeUsageRef: "other-ref",
        dispatchAdmittedSeq: e.seq + 2 } : { ...ids, attribution: { ...e.attribution, ...attrs },
          ...(n === 0 ? { reservedSeq: ids.seq } : { dispatchAdmittedSeq: ids.seq }) };
    });
    const review = { reviewOperationId: "second", reviewReceiptId: "second-bill", reviewerParticipantId: who, reviewerEngine: "codex" as const };
    const result = await evaluate08Acceptance({ ...i, reportSink, acceptanceSteps, acceptancePlanDigest,
      expectedUsageParticipants: fields.expectedUsageParticipants, budgetEvents: [...i.budgetEvents, ...extra] as Planned["budgetEvents"],
      vendorUsageReadings: [...i.vendorUsageReadings, { ...i.vendorUsageReadings[2], engine: "codex",
        participantId: who, operationId: "second", readingId: "second", nativeUsageRef: "other-ref",
        nativeSessionId: "other-session", vendorBilling8xTokens: 520 }],
      independentChecks: [first, { ...first, ...review, checkId: "second-check", reviewerNativeTurnId: "other-turn" }],
      reviewExecutions: [...i.reviewExecutions!, { ...i.reviewExecutions![0], ...review,
        sessionId: "other-session", nativeTurnId: "other-turn" }] });
    expect(result.verdict, JSON.stringify(result.redLines)).toBe(who === "reviewer" ? "rejected" : "accepted");
  }
});

test("V05 a paid summary requires the matching hot brief even without an explicit summary list", async () => {
  const { i, budget, bill, trusted, readings } = await planned();
  bill("brief_summary", "summary", 31);
  const expectedUsageParticipants = [...trusted.expectedUsageParticipants, "summary"];
  const row = { ...i, expectedUsageParticipants, budgetEvents: budget.listEvents("task"), vendorUsageReadings: readings };
  expect(() => reconcileBudgetAndVendorShared(row)).toThrow("invalid_hot_brief");
  const delivery = i.deliveries[0];
  const hot = { ...row, deliveries: [{ ...delivery, handoffTelemetry: { ...delivery.handoffTelemetry, mode: "hot_brief" as const } }] };
  expect(reconcileBudgetAndVendorShared(hot).costSummary.tokensByCategory.handoffBreakdown).toBe(100);
  expect(() => reconcileBudgetAndVendorShared({ ...hot, briefSummaries: [] })).toThrow("brief_summary_mismatch");
});

test("deterministic checks are free only with an exact one-to-one rule receipt", async () => {
  const { i, budget, trusted } = await planned();
  const script = { ...i.independentChecks[0], checkerKind: "external_verifier_script" as const, checkId: "external",
    verifierRunId: "script", executedAssertionsCount: 1 };
  const rule = { taskId: "task", receiptId: "rule", stepId: "step", operationId: "script", invocationId: "rule:external",
    participantId: "reviewer", callKind: "deterministic_rule" as const, engine: "deterministic_rule" as const,
    category: "verification" as const, phaseTag: "review" as const, nativeSessionId: null, rawUsage: null,
    nativeUsageRef: null, tokens: 0, budgetGeneration: 1, at: 31, dispatchAdmittedSeq: null, reservationId: null };
  for (const change of [{ tokens: 1 }, { nativeUsageRef: "u" }, { rawUsage: raw }, { reservationId: "res" }])
    expect(budget.settleBudget({ ...rule, ...change }).settledAs).toMatch(/^rejected/);
  expect(budget.settleBudget(rule).settledAs).toBe("active");
  const withRule = { ...i, budgetEvents: budget.listEvents("task") };
  expect(() => reconcileBudgetAndVendorShared(withRule)).toThrow("deterministic_check_mismatch");
  const evaluate = (worker: string[], external: string[]) => evaluate08Acceptance({ ...withRule,
    reportSink: createStatefulOriginSink({ plans: [trusted] }), independentChecks: [
      { ...i.independentChecks[0], coveredCriteria: worker }, { ...script, coveredCriteria: external }] });
  expect((await evaluate(["has answer"], ["done"])).verdict).toBe("accepted");
  expect((await evaluate(["has answer"], ["has answer"])).verdict).toBe("rejected");
  expect((await evaluate(["done"], ["done"])).verdict).toBe("rejected");
});

test("delivery evidence cannot switch attempts or claim success after cancellation", async () => {
  for (const change of [{ dispatchId: "other" }, { lateAdmittedAfterCancel: true }, { lateDeliveredAfterCancel: true }]) {
    const { i } = await planned();
    const dispatchId = change.dispatchId ?? i.deliveries[0].dispatchId;
    const report = await evaluate08Acceptance({ ...i, deliveries: [{ ...i.deliveries[0], ...change }],
      executions: [{ ...i.executions[0], dispatchId }], independentChecks: [{ ...i.independentChecks[0], dispatchId }] });
    expect(report.verdict).toBe("rejected");
    expect(report.redLines[1].violations[0].message).toBe(change.dispatchId ? "delivery_reservation_mismatch" : "delivery_after_cancel");
    expect(report.costSummary.totalKnownBudgetTokens1x).toBe(300);
  }
});

test("a billed planner can ask for clarification without a failure detail", async () => {
  const { failed, input } = blocked();
  if (failed.planKind !== "non_executable_outcome") throw Error("fixture");
  const { blockedDetail, ...withoutFailure } = failed;
  const fields = { ...withoutFailure, topology: "clarify_needed" as const, clarificationQuestions: ["Which output?"],
    requirements: input.requirements };
  const digest = serializeCanonicalNonExecutablePlanDigestInput(fields);
  if (!digest.ok) throw Error(digest.reason);
  const plan = { ...fields, planningOutcomeDigest: sha256Utf8Hex(digest.canonicalJson) };
  const reportSink = createStatefulOriginSink({ plans: [{ ...plan, issuedBy04Planner: true, frozenAt: 24 }] });
  const mapped = mapPlanTo08Input(plan, { originSessionKey: "origin", reportSink, budgetEvents: input.budgetEvents,
    vendorUsageReadings: input.vendorUsageReadings, executions: [], deliveries: [], independentChecks: [] });
  expect(mapped).toMatchObject({ topology: "clarify_needed", clarificationQuestions: fields.clarificationQuestions });
  expect((await evaluate08Acceptance(mapped)).verdict).toBe("blocked");
});

test.each(["parallel_dag", "serial_pipeline"] as const)("%s requires local evidence even when global coverage is complete", async planTopology => {
  const { i, trusted } = await planned();
  if (trusted.planKind !== "executable") throw Error("fixture");
  const { serializeCanonicalAcceptancePlanDigestInput } = await import("../src/index.js");
  const pair = { stepId: "second", operationId: "worker2" };
  const requirements = { ...i.requirements, acceptanceCriteria: [...i.requirements.acceptanceCriteria, "second goal"] };
  const fields = { ...trusted, planTopology, requirements, expectedExecutionParticipants: ["worker", "worker2"],
    expectedUsageParticipants: [...i.expectedUsageParticipants, "worker2"],
    acceptanceSteps: [...i.acceptanceSteps, { ...i.acceptanceSteps[0], ...pair, participantId: "worker2", acceptanceCriteria: ["second goal"] }],
    stepExecutionConstraints: [...i.stepExecutionConstraints, { ...i.stepExecutionConstraints[0], ...pair }] };
  const digest = serializeCanonicalAcceptancePlanDigestInput(fields);
  if (!digest.ok) throw Error(digest.reason);
  const acceptancePlanDigest = sha256Utf8Hex(digest.canonicalJson);
  const secondCalls = i.budgetEvents.slice(4);
  const newIds = new Set(["worker", "attempt", "native", "turn", "step", "delivery", "usage-worker", "usage-reviewer",
    "call-reviewer", "review-turn", "check", "session-reviewer"]);
  // Keep the same reviewer but use an independent turn, operation, reservation and receipt.
  function second<T>(value: T): T {
    return JSON.parse(JSON.stringify(value, (key, v) => {
      if (typeof v === "number" && ["dispatchAdmittedSeq", "reservedSeq", "seq"].includes(key)) return v + secondCalls.length;
      if (typeof v === "number" && ["at", "measuredAt", "verifiedAt", "dispatchedAt", "nativeExecutedAt", "reviewedAt"].includes(key)) return v + 10;
      if (v === "step") return "second";
      if (v === "reviewer" && !["participantId", "reviewerParticipantId"].includes(key)) return "reviewer2";
      if (typeof v === "string" && (key === "reservationId" || newIds.has(v))) return v + "2";
      return v;
    }));
  }
  const input = { ...i, ...fields, acceptancePlanDigest,
    budgetEvents: [...i.budgetEvents, ...second(secondCalls)],
    vendorUsageReadings: [...i.vendorUsageReadings, ...second(i.vendorUsageReadings.slice(1))],
    deliveries: [...i.deliveries, second(i.deliveries[0])], executions: [...i.executions, second(i.executions[0])],
    reviewExecutions: [...i.reviewExecutions!, second(i.reviewExecutions![0])] };
  for (const swap of [false, true]) {
    const reportSink = createStatefulOriginSink({ plans: [{ ...fields, acceptancePlanDigest }] });
    const criteria = [["done", "has answer"], ["second goal"]];
    if (swap) criteria.reverse();
    const result = await evaluate08Acceptance({ ...input, reportSink, independentChecks: [
      { ...i.independentChecks[0], coveredCriteria: criteria[0] },
      { ...second(i.independentChecks[0]), coveredCriteria: criteria[1] }] });
    expect(result.verdict, JSON.stringify(result.redLines)).toBe(swap ? "rejected" : "accepted");
    if (swap) expect(result.redLines[1].violations[0].message).toBe("insufficient_step_coverage");
  }
});

test("reusing an origin message requires proof of the original verdict or digest", async () => {
  const { i, sink, trusted } = await planned();
  const withoutProof = {
    ...sink,
    async listOriginMessagesByReport(origin: string, id: string) {
      return (await sink.listOriginMessagesByReport(origin, id)).map(({ nativeMessageId, reportId, sentAt }) =>
        ({ nativeMessageId, reportId, sentAt }));
    },
  };
  const failed = await evaluate08Acceptance({ ...i, independentChecks: [], reportSink: withoutProof });
  expect(failed.verdict).toBe("rejected");
  expect(failed.redLines[0].violations).toHaveLength(0);
  const replay = await evaluate08Acceptance({ ...i, reportSink: withoutProof });
  expect(replay.verdict).toBe("rejected");
  expect(replay.redLines[0].violations[0].message).toBe("origin_readback_mismatch");
  expect(sink.snapshot().messages).toHaveLength(1);
  const clean = createStatefulOriginSink({ plans: [trusted] });
  expect((await evaluate08Acceptance({ ...i, reportSink: clean })).verdict).toBe("accepted");
  const [message] = clean.snapshot().messages;
  const { nativeMessageId, reportId, sentAt, finalVerdict, reportDigest } = message;
  for (const proof of [{ finalVerdict }, { reportDigest }]) {
    const reportSink = { ...clean, listOriginMessagesByReport: async () => [{ nativeMessageId, reportId, sentAt, ...proof }] };
    expect((await evaluate08Acceptance({ ...i, reportSink })).verdict).toBe("accepted");
  }
});

test("a frozen pending planner receipt can settle under the same ID exactly once", async () => {
  const { input, failed } = blocked();
  const final = input.budgetEvents.at(-1)!;
  if (final.type !== "budget.receipt") throw Error("missing planner receipt");
  const unknown = { tokens: null, usageIncomplete: true as const, rawUsage: null, nativeUsageRef: null };
  const pending = { ...input.plannerReceipts[0], ...unknown };
  const runtime = { reportSink: input.reportSink, originSessionKey: input.originSessionKey,
    vendorUsageReadings: input.vendorUsageReadings, executions: [], deliveries: [], independentChecks: [],
    budgetEvents: [...input.budgetEvents.slice(0, -1), { ...final, ...unknown }, { ...final, seq: final.seq + 1, at: final.at + 1 }] };
  const frozen = { ...failed, plannerReceipts: [pending] };
  const mapped = mapPlanTo08Input(frozen, runtime);
  const report = await evaluate08Acceptance(mapped);
  expect(report.verdict).toBe("blocked");
  expect(report.costSummary).toMatchObject({ totalKnownBudgetTokens1x: final.tokens, usageIncompleteParticipants: [] });
  expect(mapPlanTo08Input({ ...failed, plannerReceipts: [{ ...input.plannerReceipts[0], at: final.at + 1 }] }, runtime)
    .plannerReceipts[0].tokens).toBe(final.tokens);
  for (const mutation of [{ receiptId: "substituted" }, { at: pending.at + 1 }, { nativeUsageRef: "wrong" }])
    expect(() => mapPlanTo08Input({ ...failed, plannerReceipts: [{ ...pending, ...mutation }] }, runtime))
      .toThrow("planner_receipt_mismatch");
});

test("vendor readings must be measured at or after their own admission", async () => {
  const { i, trusted } = await planned();
  const rows = i.vendorUsageReadings.map(row => {
    const admission = i.budgetEvents.find(e => e.type === "budget.send_admitted" && e.operationId === row.operationId)!;
    return { ...row, measuredAt: admission.at };
  });
  for (const index of [-1, 0, 1, 2]) {
    const vendorUsageReadings = rows.map((r, n) => n === index ? { ...drift(r), measuredAt: r.measuredAt - 1 } : r);
    const report = await evaluate08Acceptance({ ...i, vendorUsageReadings, reportSink: createStatefulOriginSink({ plans: [trusted] }) });
    expect(report.verdict).toBe(index === -1 ? "accepted" : "unverified");
    expect(report.costSummary.vendorUsageUncheckedTasks).toEqual(index === -1 ? [] : ["task"]);
    expect(report.redLines[4].violations).toHaveLength(0);
  }
});
