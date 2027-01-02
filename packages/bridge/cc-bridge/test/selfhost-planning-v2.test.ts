import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { ApprovalGrant, HostPlanningRequest, PortableTokenReceipt, StepRunOptions, TaskBudgetPort } from "../src/scheduler/index.js";
import { canonicalJsonStringify, Ledger } from "../src/scheduler/index.js";
import { createPlanningHost, localBudget, listRawBudgetEvents, contradictsForbiddenConstraints } from "../src/selfhost/planning-host.js";
import { parseSchedulerInboundPayload, boundOutboundPayload, compactSchedulerSnapshot, SchedulerSnapshotSchema } from "../src/selfhost/scheduler-protocol.js";
import { createSchedulerRuntime, type OriginReportSinkPort } from "../src/selfhost/scheduler-runtime.js";

const __ciCliEnvKeys = [
  "NEXTING_CC_CLAUDE_BIN",
  "NEXTING_CODEX_BIN",
  "NEXTING_CODEX_QUERY_BIN",
  "NEXTING_CODEX_STANDALONE_BIN",
] as const;
let __ciStubDir: string | undefined;
const __ciPriorEnv = new Map<string, string | undefined>();
beforeAll(() => {
  __ciStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-bridge-ci-cli-"));
  const inert = path.join(__ciStubDir, "inert-cli");
  fs.writeFileSync(inert, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const key of __ciCliEnvKeys) {
    __ciPriorEnv.set(key, process.env[key]);
    if (!process.env[key]) process.env[key] = inert;
  }
});
afterAll(() => {
  for (const [key, prior] of __ciPriorEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  __ciPriorEnv.clear();
  if (__ciStubDir) fs.rmSync(__ciStubDir, { recursive: true, force: true });
});

function mailbox(originSessionKey = "origin") {
  const messages = new Map<string, Parameters<OriginReportSinkPort["writeOnce"]>[0]>();
  const reportSink: OriginReportSinkPort = {
    async writeOnce(report) { if (!messages.has(report.reportId)) messages.set(report.reportId, report); },
    async read(key, id) { return [...messages.values()].filter(m => m.originSessionKey === key && m.reportId === id); },
  };
  return { originSessionKey, reportSink };
}

const engines = ["cc", "codex"] as const;
const now = 100;
test.each(["approved", "late_tamper", "late_revoke", "busy", "expired", "revoked", "halted", "escape", "error_escape", "device_revoked", "revoke_during_init", "admit_throw", "launch_throw", "reject_settlement", "recover_settlement"])("P08 U02 real kernel and bridge with local CLI: %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-bridge-"));
  const events: string[] = [], calls: StepRunOptions[] = [], receipts: PortableTokenReceipt[] = [];
  const budget = {
    readonlyView: () => ({ maxTokens: 100000, usedTokens: 0, remainingTokens: 100000, reservedTokens: 0, budgetGeneration: 1 }),
    reserveBudget: () => { events.push("reserve"); return { allowed: true, reservationId: "r", budgetGeneration: 1 }; },
    admitBridgeSend: () => { events.push("admit"); if (scenario === "admit_throw") throw Error("admit_failed"); return scenario === "halted" ? { admitted: false, reason: "task_halted" } : { admitted: true, dispatchAdmittedSeq: 2 }; },
    releaseReservation: () => events.push("release"),
    settleBudget: (r: PortableTokenReceipt) => { events.push("settle"); receipts.push(r);
      if (scenario === "recover_settlement" && receipts.length === 1) throw Error("unavailable");
      return { duplicate: false, haltedNow: false, settledAs: scenario === "reject_settlement" ? "rejected_unreserved_or_unadmitted_post_halt" : "active" }; },
  } as unknown as TaskBudgetPort;
  const request: HostPlanningRequest = {
    intent: {
      intentId: "i", userRequestId: "u", originSessionKey: "origin", accountScope: null, goal: "保存结果", deliverable: "result.txt",
      rawText: "确认后保存", acceptanceCriteria: ["result.txt"], hardConstraints: [], forbiddenActions: [], isReadOnly: false,
      explicitCollaboration: { requiresConfirmBeforeWrite: true }, clarified: true, allowEngineFallback: true,
    },
    context: {
      taskId: "task", hostAuth: { userId: "u", accountScope: null, projectKey: "test", authorizedComputerIds: ["local"],
        authorizedEngines: engines, defaultComputerId: "local", currentAuthorizationRevision: 1, currentLearningRevocationVersion: 1, learningConsentMode: "off" },
      engineCapabilities: { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: engines, supportsTurnEndBrief: () => true },
      activePledges: [], reworkCount: 0, maxRedoLimit: 2, budget,
      availablePlannerEngines: engines.map(engine => ({ engine, authStatus: "ok", healthy: true })),
    },
    inputs: { targetScope: ["result.txt"] },
  };
  let busy = false, clock = now;
  const sink = mailbox();
  let acknowledged = false;
  let staged: Parameters<OriginReportSinkPort["writeOnce"]>[0];
  let issued: ApprovalGrant;
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...sink,
    ...(scenario.startsWith("late_") && { reportSink: {
      async read() { return acknowledged ? [staged] : []; },
      async writeOnce(message) { staged = message; },
    } }),
    now: () => clock, quotaSources: {}, inUse: () => busy ? ["cc"] : [],
    planning: () => request, issueApproval: () => issued,
    stepRunner: run => {
      if (scenario === "launch_throw") throw Error("launch_failed");
      if (scenario === "revoke_during_init" || scenario === "device_revoked") return {
        stop() {}, done: Promise.resolve().then(() => {
          request.context.hostAuth = { ...request.context.hostAuth, ...(scenario === "device_revoked" ? { authorizedComputerIds: [] } : { currentAuthorizationRevision: 3 }) };
          run.beforeSend!();
          events.push("send");
          return { kind: "done" as const, nativeSessionId: "unexpected", text: "invalid", usage: null, costUsd: null };
        }),
      };
      run.beforeSend!();
      calls.push(run);
      events.push("send");
      execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], '42')",
        scenario.endsWith("escape") ? "outside.txt" : "result.txt"], { cwd: run.cwd });
      if (scenario === "error_escape") return { stop() {}, done: Promise.resolve({ kind: "error", text: "failed" }) };
      return { stop() {}, done: Promise.resolve({ kind: "done", nativeSessionId: "fixture-session", nativeTurnId: "fixture-turn", text: "交回：完成", costUsd: null,
        usage: { input: 10, cacheRead: 100, cacheWrite: 2, output: 3 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const created = await runtime.executeCommand({ type: "scheduler_work_create", requestId: "create", text: request.intent.rawText }, () => false);
    const work = runtime.kernel.works.get(created.workId!)!;
    expect(await runtime.executeCommand({ type: "scheduler_work_create", requestId: "create", text: request.intent.rawText }, () => false)).toEqual(created);
    expect((await runtime.executeCommand({ type: "scheduler_work_create", requestId: "create", text: "other" }, () => false)).ok).toBe(false);
    await vi.waitFor(() => expect(work.status).toBe("waiting_you"));
    const p = work.executionPlan!;
    expect(p.topology).toBe("awaiting_user_confirmation");
    expect(runtime.kernel.go(work.id)).toBe(false);
    const grant: ApprovalGrant = {
      grantId: "grant", grantedAt: now, expiresAt: now + 1, grantedBy: "user", grantKind: "step_execution", accountScope: null,
      authorizationRevision: 2, operationId: p.steps[0].operationId, matterId: p.matterId, matterRevision: 1, allowedScope: ["result.txt"],
    };
    const bump = (revision: number) => request.context.hostAuth = { ...request.context.hostAuth, currentAuthorizationRevision: revision };
    bump(2);
    expect(() => runtime.kernel.resumeApproved(work.id, { ...grant, grantedBy: "policy_auto" })).toThrow();
    expect(events).toEqual([]);
    const snapshot = SchedulerSnapshotSchema.parse(runtime.buildSnapshot());
    expect(snapshot.works[0].steps[0].status).toBe("you");
    issued = grant;
    const command = { type: "scheduler_work_approve" as const, requestId: "approve", workId: work.id,
      stepId: p.steps[0].stepId, expectedRevision: 1, decision: "allow" as const };
    expect((await runtime.executeCommand(command, () => false)).ok).toBe(false);
    const approved = runtime.executeInteractiveCommand(command, () => true);
    expect(work.executionPlan?.steps[0].operationId).toBe(grant.operationId);
    expect(() => runtime.kernel.resumeApproved(work.id, grant)).toThrow();
    if (scenario === "busy") busy = true;
    if (scenario === "expired") clock++;
    if (scenario === "revoked") bump(3);
    expect((await approved).ok).toBe(true);
    expect((await runtime.executeInteractiveCommand(command, () => true)).ok).toBe(true);
    if (scenario.startsWith("late_")) {
      await vi.waitFor(() => expect(work.error).toBe("report_pending"));
      if (scenario === "late_tamper") fs.writeFileSync(path.join(work.workdir, "result.txt"), "changed");
      else bump(3);
      acknowledged = true;
      expect(await runtime.kernel.recheckReport(work.id)).toBe(false);
      expect(work.error).toBe("stale_or_tampered_before_done");
      expect(work.report).toBeUndefined();
      expect(new Ledger(path.join(root, "ledger.jsonl")).all().some(e => e.type === "report.confirmed")).toBe(false);
      expect(calls).toHaveLength(1);
      return;
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(scenario === "approved" ? "done" : "failed"), { timeout: 5000 });
    if (scenario === "recover_settlement" || scenario === "reject_settlement") {
      expect(events).toEqual(["reserve", "admit", "send", "settle"]);
      expect(runtime.retryPendingSettlements()).toBe(scenario === "recover_settlement" ? 0 : 1);
      expect(receipts[0].receiptId).toEqual(receipts[1].receiptId);
    } else if (scenario === "error_escape") {
      expect(work.error).toContain("scope_violation");
      expect(receipts[0].tokens).toBeNull();
    } else if (scenario === "approved" || scenario === "escape") {
      expect(events).toEqual(["reserve", "admit", "send", "settle"]);
      expect(calls[0].admissionPrecondition).toMatchObject({ idleOnly: true, step: { expectedAuthorizationRevision: 2, approvalGrant: grant } });
      expect(receipts[0]).toMatchObject({ operationId: grant.operationId, tokens: 25, dispatchAdmittedSeq: 2 });
      if (scenario === "escape") expect(work.error).toContain("scope_violation");
      else expect(fs.readFileSync(path.join(work.workdir, "result.txt"), "utf8")).toBe("42");
    } else {
      expect(events).toEqual(["halted", "admit_throw"].includes(scenario) ? ["reserve", "admit", "release"]
        : ["launch_throw", "revoke_during_init", "device_revoked"].includes(scenario) ? ["reserve", "release"] : []);
      expect(calls).toEqual([]);
    }
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("default host routes clarification, confirmed writing and a deterministic single report", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-default-"));
  const calls: string[] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(),
    quotaSources: {},
    runnerFactory: () => opts => {
      opts.beforeSend!();
      calls.push(opts.prompt);
      fs.writeFileSync(path.join(opts.cwd, "file.txt"), "42");
      return { stop() {}, done: Promise.resolve({ kind: "done", nativeSessionId: "fixture-session", nativeTurnId: "fixture-turn", text: "42", costUsd: null,
        usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("确认后写入");
    await vi.waitFor(() => expect(work.status).toBe("waiting_you"));
    const view = SchedulerSnapshotSchema.parse(runtime.buildSnapshot()).works[0];
    expect(view.clarificationQuestions?.[0]).toContain("可写路径");
    expect(runtime.kernel.followUp(work.id, "确认后写入 file.txt")).toBe(true);
    const step = work.steps[0];
    expect(calls).toEqual([]);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, requestId: "ok",
      stepId: step.id, expectedRevision: 2, decision: "allow" }, (_, gate) => gate.scope?.join() === "file.txt")).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"), { timeout: 5000 });
    expect(calls).toHaveLength(1);
    expect(work.pledge?.status).toBe("kept");
    expect(SchedulerSnapshotSchema.parse(runtime.buildSnapshot()).works[0].report?.text).toContain("42");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("queued work shares one engine and a refused startup can retry the same operation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-queue-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const attempted: string[] = [], sent: string[] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(),
    quotaSources: {},
    stepRunner: opts => {
      const id = opts.admissionPrecondition!.step.operationId;
      attempted.push(id);
      if (attempted.length === 1) throw Error("startup_failed");
      opts.beforeSend!();
      sent.push(id);
      return { stop() { release(); }, done: barrier.then(() => ({ kind: "done" as const, nativeSessionId: id, nativeTurnId: id + "-turn", text: "42", costUsd: null,
        usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } })) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const a = await runtime.kernel.create("6*7", undefined, ["cc"]);
    await vi.waitFor(() => expect(a.status).toBe("failed"));
    expect(runtime.kernel.retry(a.id)).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const b = await runtime.kernel.create("14*3", undefined, ["cc"]);
    await vi.waitFor(() => expect(b.status).toBe("queued"));
    expect(attempted).toEqual([sent[0], sent[0]]);
    release();
    await vi.waitFor(() => expect([a.status, b.status]).toEqual(["done", "done"]), { timeout: 5000 });
    expect(new Set(sent).size).toBe(2);
    expect(sent).toHaveLength(2);
  } finally { release(); await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}, 15000);

test("local budget rechecks overlapping reserves, recovers restart and consumes one trusted override", () => {
  const ledger = new Ledger(null);
  const fresh = () => localBudget(ledger, () => now, grant => grant.hostAuthAssertionRef === "trusted");
  let budget = fresh();
  const reserve = (operation: string, count: number) => {
    const result = budget.reserveBudget("t", operation, count);
    if (!result.allowed) throw Error(result.reason);
    return result.reservationId;
  };
  budget.configureTask("t", 100);
  const stale = reserve("a", 40);
  budget = fresh();
  expect(budget.verifyReservationActive("t", "a", stale)).toBe(false);
  const a = reserve("a", 40), b = reserve("b", 60);
  const send = (op: string, reservationId: string) => {
    const result = budget.admitBridgeSend("t", op, "d-" + op, reservationId, 1);
    if (!result.admitted) throw Error(result.reason);
    return result.dispatchAdmittedSeq;
  };
  const settle = (operationId: string, reservationId: string, dispatchAdmittedSeq: number, tokens: number) =>
    budget.settleBudget({ receiptId: "r-" + operationId, taskId: "t", operationId, stepId: operationId, participantId: "owner",
      reservationId, dispatchAdmittedSeq, budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "cc",
      nativeSessionId: "s", nativeUsageRef: null, rawUsage: { uncachedInput: tokens, cacheRead: 0, cacheWrite: 0, output: 0, reasoningIncludedInOutput: true, dedupStrategy: "raw_event" }, tokens, at: now });
  const seq = send("a", a);
  settle("a", a, seq, 90);
  expect(settle("a", a, seq, 90).duplicate).toBe(true);
  expect(() => settle("a", a, seq, 89)).toThrow("receipt_mismatch");
  expect(budget.admitBridgeSend("t", "b", "d-b", b, 1)).toMatchObject({ admitted: false, reason: "budget_exceeded" });
  expect(budget.verifyReservationActive("t", "b", b)).toBe(false);
  const c = reserve("c", 5), d = reserve("d", 5);
  const first = send("c", c), second = send("d", d);
  expect(settle("c", c, first, 10)).toMatchObject({ haltedNow: true, settledAs: "active" });
  expect(settle("d", d, second, 2).settledAs).toBe("admitted_late_in_flight");
  const grant = { grantKind: "budget_override" as const, grantId: "g", taskId: "t", approvedByUserId: "local",
    accountScope: null, hostAuthAssertionRef: "trusted", oldMaxTokens: 100, newMaxTokens: 200, budgetGeneration: 1,
    grantedAt: now, expiresAt: null, grantedBy: "user" as const };
  const auth = { userId: "local", accountScope: null, projectKey: "w", authorizedComputerIds: ["local"], authorizedEngines: engines,
    defaultComputerId: "local", currentAuthorizationRevision: 1, currentLearningRevocationVersion: 0, learningConsentMode: "off" as const };
  expect(budget.approveBudgetResume("t", { ...grant, hostAuthAssertionRef: "forged" }, auth, now).resumed).toBe(false);
  expect(budget.approveBudgetResume("t", grant, auth, now)).toMatchObject({ resumed: true, budgetGeneration: 2 });
  budget = fresh();
  expect(budget.approveBudgetResume("t", grant, auth, now).resumed).toBe(false);
  expect(budget.readonlyView("t")).toMatchObject({ usedTokens: 102, remainingTokens: 98, budgetGeneration: 2 });
});

test.each(["locked", "fallback", "missing_turn", "launch_failure", "report_failure"])("V2 native execution and reporting %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-native-"));
  const routes: string[] = [], sent: string[] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(), quotaSources: {},
    ...(scenario === "report_failure" && { reportSink: { async read() { return []; }, async writeOnce() {} } }),
    stepRunner: run => {
      routes.push(run.engine);
      if (scenario === "locked" || (scenario === "fallback" && routes.length === 1))
        return { stop() {}, done: Promise.resolve({ kind: "error", text: "oauth_expired" }) };
      run.beforeSend!();
      if (scenario === "launch_failure" && routes.length === 1) {
        run.onLaunchFailure!();
        throw Error("spawn_failed");
      }
      sent.push(run.admissionPrecondition!.step.operationId);
      return { stop() {}, done: Promise.resolve({ kind: "done", nativeSessionId: "session", text: "42",
        nativeTurnId: scenario === "missing_turn" ? undefined : "turn", usage: { input: 4, cacheRead: 5, cacheWrite: 1, output: 3 }, costUsd: null }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(scenario === "locked" ? "用 Codex 计算 6*7" : "6*7");
    if (scenario === "launch_failure") {
      await vi.waitFor(() => expect(work.status).toBe("failed"));
      expect(sent).toHaveLength(0);
      expect(runtime.kernel.retry(work.id)).toBe(true);
    }
    const success = scenario === "fallback" || scenario === "launch_failure";
    await vi.waitFor(() => expect(work.status, work.error).toBe(success ? "done" : scenario === "report_failure" ? "waiting_you" : "failed"), { timeout: 4000 });
    if (scenario === "report_failure") expect(work.error).toBe("report_pending");
    if (scenario === "locked") {
      expect(routes).toEqual(["codex"]);
      expect(work.error).toContain("codex");
    }
    if (scenario === "fallback") expect(routes).toEqual(["cc", "codex"]);
    expect(Boolean(work.report)).toBe(success);
    if (success) expect(sent).toEqual([work.executionPlan!.steps[0].operationId]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("V2 preserves negations, counted reviews and a versioned followup across restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-followup-"));
  const start = () => createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: () => { throw Error("unexpected_send"); },
  }, { canAskForTools: () => false });
  let runtime = start();
  try {
    const work = await runtime.kernel.create("只读审查 a.ts，不要修改，请两位独立复核");
    expect(work.executionPlan?.steps.every(s => s.readOnly)).toBe(true);
    expect(work.executionPlan?.steps.filter(s => s.role === "reviewer")).toHaveLength(2);
    const cmd = { type: "scheduler_work_followup" as const, workId: work.id, text: "只给一行结果", requestId: "follow" };
    expect((await runtime.executeCommand(cmd, () => false)).ok).toBe(false);
    const request = { ...cmd, matterId: work.executionPlan!.matterId, matterRevision: 1 };
    expect((await runtime.executeCommand(request, () => false)).ok).toBe(true);
    expect(work.executionPlan?.requiresIndependentReview).toBe(true);
    expect(work.executionPlan?.steps[0].forbiddenActions).toContain("不要修改");
    await runtime.stop();
    runtime = start();
    expect((await runtime.executeCommand(request, () => false)).ok).toBe(true);
    expect(runtime.kernel.works.get(work.id)?.executionPlan?.matterRevision).toBe(2);
    expect((await runtime.executeCommand({ ...request, requestId: "stale" }, () => false)).ok).toBe(false);
    const other = await runtime.kernel.create("写出合成交付说明并同步外部通知");
    expect(other.executionPlan?.topology).toBe("clarify_needed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["只要三行日程", "邮件取消，只交日程", "不发邮件了，只交日程", "改为只交三行日程", "取消发送邮件，只交三行日程", "取消发送邮件。只交三行日程", "不要发邮件，只交三行日程"])("C05 retires the write scope %s", async update => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-shrink-"));
  const runtime = createSchedulerRuntime(root, {
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null },
    planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: () => { throw Error("unexpected_send"); },
  }, { canAskForTools: () => false });
  try {
    const work = await runtime.kernel.create("用 Codex 写入 mail.txt 并发送邮件给客户，独立复核，不要发布");
    const first = work.executionPlan!;
    expect(first.steps.map(s => s.kind)).toEqual(["write", "external", "review"]);
    expect(first.steps[1].inputs).toEqual([0]);
    expect(first.topology).toBe("awaiting_user_confirmation");
    expect(runtime.kernel.followUp(work.id, update)).toBe(true);
    const revised = work.executionPlan!;
    expect(revised.matterRevision).toBe(2);
    expect(revised.steps.find(s => s.stepId === first.steps[0].stepId)?.cancelledInRevision).toBe(2);
    const active = revised.steps.filter(s => s.requiredForAcceptance);
    expect(active[0].pinnedEngine).toBe("codex");
    expect(active.length).toBeGreaterThan(1);
    expect(active.every(s => s.readOnly && !s.touchScope.includes("mail.txt"))).toBe(true);
    expect(active[0].forbiddenActions).toContain("不要发布");
    expect(revised.requiresIndependentReview).toBe(true);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("V2 default local report and receipt survive a restart without another dispatch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-report-"));
  const sent: string[] = [];
  const origin = mailbox("local-origin");
  const start = () => createSchedulerRuntime(root, {
    planningMode: "v2", ...origin, quotaSources: {},
    stepRunner: run => ({ stop() {}, done: Promise.resolve().then(() => {
      run.beforeSend!();
      sent.push(run.admissionPrecondition!.step.operationId);
      fs.writeFileSync(path.join(run.cwd, "notes.txt"), "42");
      return { kind: "done" as const, nativeSessionId: "session", nativeTurnId: "turn", text: "交回：notes.txt",
        usage: { input: 4, cacheRead: 100, cacheWrite: 2, output: 1 }, costUsd: null };
    }) }),
  }, { canAskForTools: () => false });
  let runtime = start();
  try {
    const cmd = { type: "scheduler_work_create" as const, text: "确认后写入 notes.txt", requestId: "new" };
    const created = await runtime.executeCommand(cmd, () => false);
    const work = runtime.kernel.works.get(created.workId!)!;
    const step = work.executionPlan!.steps[0];
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: "approve",
      workId: work.id, stepId: step.stepId, expectedRevision: 1, decision: "allow" }, (_, gate) => gate.scope?.join() === "notes.txt")).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(work.report?.originSessionKey).toBe("local-origin");
    await runtime.stop();
    runtime = start();
    expect(await runtime.executeCommand(cmd, () => false)).toEqual(created);
    expect(runtime.kernel.works.get(work.id)?.report).toEqual(work.report);
    const events = new Ledger(path.join(root, "ledger.jsonl")).all();
    expect(await origin.reportSink.read("local-origin", work.report!.reportId)).toEqual([work.report]);
    expect(events.filter(e => e.type === "report.confirmed")).toHaveLength(1);
    expect(events.filter(e => e.type === "local.budget" && (e.event as { type: string }).type === "budget.receipt"))
      .toEqual([expect.objectContaining({ event: expect.objectContaining({ tokens: 17 }) })]);
    expect(sent).toEqual([step.operationId]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([["Codex", "cc"], ["Claude", "codex"]])("negated engine %s is excluded from every role", async (name, expected) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-exclude-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", quotaSources: {}, stepRunner: () => { throw Error("not_started"); } },
    { canAskForTools: () => false });
  try {
    const work = await runtime.kernel.create("不要用 " + name + "，计算 6*7，请独立复核");
    expect(work.executionPlan!.steps[0].pinnedEngine).toBe(expected);
    expect(work.executionPlan!.steps.every(s => s.pinnedEngine !== (expected === "cc" ? "codex" : "cc"))).toBe(true);
    const conflict = await runtime.kernel.create("不要用 " + name + "，用 " + name + " 计算 6*7");
    expect(conflict.executionPlan!.topology).toBe("clarify_needed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["absent", "duplicate", "symlink", "unreadable", "rejected", "uncertain", "unverified"])("V2 delivery guard %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-guard-"));
  const routes: string[] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", quotaSources: {}, ...(scenario !== "absent" && mailbox()),
    ...(scenario === "duplicate" && { reportSink: { async read() { return [{}, {}] as never; }, async writeOnce() { throw Error("unexpected"); } } }),
    stepRunner: run => {
      routes.push(run.engine);
      run.beforeSend!();
      if ((scenario === "rejected" || scenario === "uncertain") && routes.length === 1)
        return { stop() {}, done: Promise.resolve({ kind: "error", text: "oauth_expired",
          ...(scenario === "rejected" && { rejectedBeforeTurn: "oauth_expired" as const }) }) };
      if (scenario === "unreadable") fs.writeFileSync(path.join(run.cwd, "notes.txt"), "private", { mode: 0 });
      if (scenario === "symlink") fs.symlinkSync("missing", path.join(run.cwd, "notes.txt"));
      return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s", nativeTurnId: "turn",
        usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 }, costUsd: null }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const writing = scenario === "symlink" || scenario === "unreadable";
    const work = await runtime.kernel.create(writing ? "写入 notes.txt" : scenario === "unverified" ? "描述项目" : "6*7");
    if (writing) {
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, stepId: work.steps[0].id,
        requestId: "approve", decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(["absent", "duplicate", "unverified"].includes(scenario) ? "waiting_you" : scenario === "rejected" ? "done" : "failed"), { timeout: 6000 });
    expect(routes).toEqual(scenario === "rejected" ? ["cc", "codex"] : ["cc"]);
    expect(work.steps.some(s => s.status === "run")).toBe(false);
    expect(Boolean(work.report)).toBe(scenario === "rejected");
    if (["absent", "duplicate"].includes(scenario)) expect(work.error).toBe("report_pending");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}, 10000);

test.each(["verified", "missing", "budget", "quoted-body", "plain-body"])("external action receipt and C04 %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-action-"));
  const sends: string[] = [];
  const run = (options: StepRunOptions) => {
    options.beforeSend!();
    const step = options.admissionPrecondition!.step;
    sends.push(step.kind);
    if (step.kind === "write") fs.writeFileSync(path.join(options.cwd, "mail.txt"), scenario === "quoted-body" ? '"hello"' : "hello");
    return { stop() {}, done: Promise.resolve({ kind: "done" as const, text: "交回：完成", nativeSessionId: "session",
      nativeTurnId: step.operationId, costUsd: null, usage: { input: step.kind === "write" ? 10000 : 2, output: 0, cacheRead: 0, cacheWrite: 0 } }) };
  };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run,
    externalAction: { run, verify: ({ operationId, dispatchId, nativeSessionId, nativeTurnId }) => scenario === "missing" ? null :
      { operationId, dispatchId, nativeSessionId, nativeTurnId, delivered: true, actionReceiptId: "mail-receipt" } } }, { canAskForTools: () => false });
  try {
    const body = scenario === "quoted-body" ? '"hello"' : "hello";
    const work = await runtime.kernel.create(scenario === "verified" ? "发送邮件给客户" : scenario.endsWith("-body") ?
      "写入 mail.txt 内容为 " + body + "，并发送邮件给客户" : "写入 mail.txt 并发送邮件给客户", undefined, ["cc"],
      { budget: scenario === "budget" ? 10000 : 50000 });
    const frozen = work.executionPlan!;
    if (scenario.endsWith("-body")) expect(frozen.steps[0].acceptanceCriteria).toEqual(["写入 mail.txt 内容为 " + body]);
    expect(frozen.topology).toBe("awaiting_user_confirmation");
    for (const step of frozen.steps) {
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: step.stepId, stepId: step.stepId,
        expectedRevision: 1, workId: work.id, decision: "allow" }, () => true)).ok).toBe(true);
    }
    if (scenario === "budget") {
      await vi.waitFor(() => expect(work.error).toContain("budget_exceeded"));
      expect(sends).toEqual(["write"]);
      expect(() => runtime.approveLocalBudget(work.id, "wrong", 10000, 20000, 2)).toThrow("missing_user_confirmation");
      const token = runtime.issueInteractiveBudgetConfirmation(work.id, 10000, 20000, 1);
      expect(() => runtime.approveLocalBudget(work.id, "wrong", 10000, 20001, 1, token)).toThrow("missing_user_confirmation");
      expect(runtime.approveLocalBudget(work.id, "allow", 10000, 20000, 1, token)).toMatchObject({ resumed: true, budgetGeneration: 2 });
      expect(() => runtime.approveLocalBudget(work.id, "allow", 10000, 20000, 1, token)).toThrow();
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(scenario === "missing" ? "failed" : "done"), { timeout: 5000 });
    expect(sends).toEqual(scenario === "verified" ? ["external"] : ["write", "external"]);
    expect(Boolean(work.report)).toBe(scenario !== "missing");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
}, 10000);

test.each(["resolve", "reject"])("stale report %s cannot fail the current revision", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-revision-"));
  let end!: () => void;
  const { reportSink } = mailbox();
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", originSessionKey: "origin", quotaSources: {},
    reportSink: {
      read: reportSink.read,
      writeOnce: report => report.matterRevision === 1 ? new Promise<void>((resolve, reject) => {
        end = () => mode === "resolve" ? resolve() : reject(Error("old"));
      }) : reportSink.writeOnce(report),
    },
    stepRunner: run => {
      run.beforeSend!();
      return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s",
        nativeTurnId: run.dispatchId, costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7");
    await vi.waitFor(() => expect(end).toBeTypeOf("function"));
    expect(runtime.kernel.followUp(work.id, "只给数字")).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"), { timeout: 4000 });
    end();
    expect(work.report?.matterRevision).toBe(2);
  } finally { end?.(); await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("P04 a queued sibling cannot veto an admitted reader", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-sibling-"));
  let occupied = true;
  const sent: string[] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(), quotaSources: {}, inUse: () => occupied ? ["codex"] : [],
    stepRunner: run => {
      run.beforeSend!();
      sent.push(run.engine);
      return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s",
        nativeTurnId: run.dispatchId, costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("双人分工计算 6*7 和检查结果");
    await vi.waitFor(() => expect(sent, work.error).toEqual(["cc"]));
    expect(work.steps[1].status).toBe("queued");
    occupied = false;
    runtime.kernel.tick();
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"), { timeout: 4000 });
    expect(sent).toEqual(["cc", "codex"]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["correct", "missing", "duplicate", "fallback"])("C02 distinct worker acceptance %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "team-"));
  const attempts: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      const step = run.admissionPrecondition!.step;
      attempts.push(step.operationId);
      run.beforeSend!();
      if (scenario === "fallback" && run.engine === "cc") return { stop() {}, done: Promise.resolve({
        kind: "error", text: "oauth_expired", rejectedBeforeTurn: "oauth_expired" as const }) };
      const answer = step.role === "owner" ? "5" : scenario === "missing" ? "" : "42";
      return { stop() {}, done: Promise.resolve({ kind: "done", text: answer, nativeSessionId: "s",
        nativeTurnId: "same", deliveryId: scenario === "duplicate" ? "same" : run.dispatchId, costUsd: null,
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("两人分工计算 2+3 和 6*7");
    const success = scenario === "correct" || scenario === "fallback";
    await vi.waitFor(() => expect(work.status, work.error).toBe(success ? "done" : "failed"), { timeout: 5000 });
    if (success) {
      expect(work.report?.text).toMatch(/5[\s\S]*42/);
      expect(new Set(attempts).size).toBe(2);
      expect(attempts).toHaveLength(scenario === "fallback" ? 3 : 2);
    } else expect(work.report).toBeUndefined();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("C04 unsent reservation shortfall survives approval and sends once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shortfall-"));
  const sends: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      sends.push(run.admissionPrecondition!.step.operationId);
      return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s", nativeTurnId: "t",
        costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7", undefined, [], { budget: 500 });
    const operation = work.executionPlan!.steps[0].operationId;
    await vi.waitFor(() => expect(work.error).toContain("budget_exceeded"));
    expect(sends).toEqual([]);
    expect(runtime.approveLocalBudget(work.id, "more", 500, 5000, 1, runtime.issueInteractiveBudgetConfirmation(work.id, 500, 5000, 1))).toMatchObject({ resumed: true, budgetGeneration: 2 });
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(sends).toEqual([operation]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("C05 keeps constraints from a clarification and respects engine locks, negations and disabled engines", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "constraint-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", quotaSources: {}, stepRunner: () => { throw Error("unexpected"); } },
    { canAskForTools: () => false });
  try {
    const k = runtime.kernel;
    k.setMode("confirm");
    expect((await k.create("用 Claude 计算 6*7", undefined, ["codex"])).executionPlan?.topology).toBe("clarify_needed");
    expect((await k.create("避免使用 Codex，计算 6*7")).executionPlan?.steps[0].pinnedEngine).not.toBe("codex");
    const w = await k.create("用 Codex 发送邮件给客户，请两位独立复核");
    expect(w.executionPlan?.topology).toBe("clarify_needed");
    expect(k.followUp(w.id, "取消发送邮件，只交三行日程")).toBe(true);
    expect(w.executionPlan?.acceptanceSteps.find(s => s.requiredForAcceptance)?.minIndependentJudgments).toBe(2);
    k.setPrefs({ off: ["cc"] });
    expect((await k.create("6*7")).executionPlan?.steps[0].pinnedEngine).toBe("codex");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["followup", "rework"])("L03 preserves revision two on %s fallback", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fallback-"));
  const attempts: StepRunOptions[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      attempts.push(run);
      run.beforeSend!();
      const step = run.admissionPrecondition!.step;
      if (step.matterRevision === 2 && run.engine === "cc") return { stop() {}, done: Promise.resolve({
        kind: "error", text: "oauth_expired", rejectedBeforeTurn: "oauth_expired" as const }) };
      const review = step.role === "reviewer";
      const text = !review ? "42" : step.matterRevision === 1 ? "结论：不通过\nfailingInput: 5\nexpected: 0\nactual: 10"
        : "结论：通过\nchecks: " + JSON.stringify(JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1])
          .map((target: object) => ({ ...target, expected: "42", actual: "42" })));
      return { stop() {}, done: Promise.resolve({ kind: "done", text, nativeSessionId: "s", nativeTurnId: run.dispatchId,
        costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(scenario === "followup" ? "6*7" : "请独立复核 6*7");
    if (scenario === "followup") {
      await vi.waitFor(() => expect(work.status).toBe("done"));
      expect(runtime.kernel.followUp(work.id, "只给数字")).toBe(true);
    }
    await vi.waitFor(() => expect(work.report?.matterRevision, work.error).toBe(2), { timeout: 4000 });
    const retried = attempts.map(run => run.admissionPrecondition!.step).filter(s => s.matterRevision === 2 && s.role === "owner");
    expect(retried).toHaveLength(2);
    expect(retried[1]).toMatchObject({ matterId: retried[0].matterId, operationId: retried[0].operationId,
      acceptanceCriteria: retried[0].acceptanceCriteria });
    expect(retried[1].pinnedEngine).not.toBe(retried[0].pinnedEngine);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("Bridge and Kernel persist native identities across scopes, devices and restarts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-"));
  try {
    const devices = ["one", "two", "one", "one"];
    for (const [index, computerId] of devices.entries()) {
      const accountScope = (index === 2 ? "b" : "a").repeat(64);
      const local = createPlanningHost(new Ledger(null), Date.now);
      const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
        planning(work) {
          const host = local.planning(work);
          return { ...host, intent: { ...host.intent, accountScope, originSessionKey: "origin" }, context: { ...host.context,
            hostAuth: { ...host.context.hostAuth, accountScope, defaultComputerId: computerId, authorizedComputerIds: [computerId] } } };
        },
        stepRunner: run => {
          run.beforeSend!();
          return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s", nativeTurnId: "t",
            costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
        },
      }, { canAskForTools: () => false });
      try {
        runtime.kernel.setMode("auto");
        const work = await runtime.kernel.create("6*7");
        await vi.waitFor(() => expect(work.status, work.error).toBe(index === 3 ? "failed" : "done"));
        expect(Boolean(work.report)).toBe(index !== 3);
      } finally { await runtime.stop(); }
    }
    const events = new Ledger(path.join(root, "ledger.jsonl")).all();
    for (const type of ["send.confirmed", "operation.finished"]) {
      const delivered = events.filter(e => e.type === type && e.deliveryId);
      expect(delivered.map(e => e.computerId)).toEqual(["one", "two", "one"]);
      expect(delivered.map(e => e.accountScope)).toEqual(["a".repeat(64), "a".repeat(64), "b".repeat(64)]);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["observed", "fabricated", "oracle"])("P05 independent file review %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "file-review-"));
  const runtime = createSchedulerRuntime(root, {
    ...(scenario === "oracle" && { verifyDelivery: (_criteria: readonly string[], body: string) => body === "三点在大厅开会" }), planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      let text = "交回：notes.txt";
      if (run.readOnly) {
        const observed = scenario !== "fabricated" ? fs.readFileSync(path.join(run.cwd, "notes.txt"), "utf8") : "无误";
        const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        text = "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({
          ...item, path: "notes.txt", actual: observed, expected: observed, observationDigest: createHash("sha256").update(observed).digest("hex"), verifiedFacts: [{ clause: "时间", satisfied: true, evidence: "三点" }, { clause: "地点", satisfied: true, evidence: "大厅" }],
        })));
      } else fs.writeFileSync(path.join(run.cwd, "notes.txt"), "三点在大厅开会");
      return { stop() {}, done: Promise.resolve({ kind: "done", text, nativeSessionId: "s", nativeTurnId: run.dispatchId,
        costUsd: null, usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } }) };
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("写入 notes.txt 说明会议的时间与地点，请独立复核");
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: "file", workId: work.id,
      stepId: work.steps[0].id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe(scenario === "observed" ? "waiting_you" : scenario === "oracle" ? "done" : "failed"));
    if (scenario === "observed") {
      expect(work.steps.at(-1)?.brief).toContain("三点在大厅开会");
      expect(runtime.kernel.approve(work.id, work.steps.at(-1)!.id, work.steps.at(-1)!.acceptanceDigest)).toBe(true);
      await vi.waitFor(() => expect(work.error).toBe("review_pending"));
      expect(work.status).toBe("waiting_you");
    }
    expect(Boolean(work.report)).toBe(scenario === "oracle");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 };
function delivered(run: StepRunOptions, text: string, incomplete = false) {
  return { stop() {}, done: Promise.resolve({ kind: "done" as const, text, nativeSessionId: "s", nativeTurnId: run.dispatchId,
    costUsd: null, usage: incomplete ? null : usage, ...(incomplete && { usageIncomplete: true }) }) };
}
test("per-origin inbox, scoped candidates, and incomplete usage through snapshot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", schedulerInbox: true, quotaSources: {},
    reportSink: { async read() { return []; }, async writeOnce() {} },
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42", true); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    await expect(runtime.kernel.create("6*7")).rejects.toThrow("origin_session_required");
    // Pi now has a confined read-only runner. Keep the negative case restricted to unconfined engines.
    const blocked = await runtime.kernel.create("6*7", undefined, ["kimi","hermes"], { originSessionKey: "test" });
    expect(["clarify_needed", "blocked_no_planner"]).toContain(blocked.executionPlan?.topology);
    for (const key of ["left", "right"]) {
      const result = await runtime.executeCommand({ type: "scheduler_work_create", text: "6*7", requestId: "shared-request", originSessionKey: key }, () => false);
      const work = runtime.kernel.works.get(result.workId!)!;
      await vi.waitFor(() => expect(work.error).toBe("report_pending"));
      const reportId = runtime.buildSnapshot().works.find(w => w.id === work.id)!.pendingReportId!;
      const fields = { requestId: key, workId: work.id, reportId, originSessionKey: key };
      const poll = { ...fields, type: "scheduler_poll_origin_report" as const, offset: 0, limit: 100 };
      expect((await runtime.executeCommand({ ...poll, originSessionKey: "wrong" }, () => false)).ok).toBe(false);
      const { page } = await runtime.executeCommand(poll, () => false);
      expect(page?.text).toBe("42");
      const ack = { ...fields, type: "scheduler_ack_origin_report" as const, digest: page!.digest, messages: 1 as const };
      expect(() => parseSchedulerInboundPayload(ack)).toThrow();
      expect(await runtime.kernel.recheckReport(work.id)).toBe(false);
      expect(work.status).toBe("waiting_you");
      expect(work.report).toBeUndefined();
      expect(fs.existsSync(path.join(root, "origin-confirmed"))).toBe(false);
      expect(SchedulerSnapshotSchema.parse(runtime.buildSnapshot()).works.find(w => w.id === work.id))
        .toMatchObject({ used: null, usageIncomplete: true, knownUsedTokens: 0 });
    }
    const events = new Ledger(path.join(root, "ledger.jsonl")).all();
    expect(events.filter(e => e.type === "budget.receipt" && e.tokens === null && e.usageIncomplete)).toHaveLength(2);
    expect(events.some(e => e.type === "origin.message")).toBe(false);
    const confined = await runtime.kernel.create("6*7", undefined, ["kimi", "pi"], { originSessionKey: "confined" });
    expect(confined.executionPlan?.topology).toBe("direct_single");
    expect(confined.executionPlan?.steps.some(step => step.pinnedEngine === "kimi")).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["allow", "deny"] as const)("C04 protocol two generations and stale decisions %s", async decision => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "budget-ui-"));
  let sends = 0;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); sends++; return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7", undefined, [], { budget: 100 });
    const command = (oldMaxTokens: number, newMaxTokens: number, budgetGeneration: number, answer: "allow"|"deny") =>
      runtime.executeInteractiveCommand({ type: "scheduler_budget_approve", requestId: String(budgetGeneration), workId: work.id,
        expectedPlanId: view().pendingBudgetRequest?.planId, expectedMatterRevision: view().pendingBudgetRequest?.matterRevision,
        expectedChallengeDigest: view().pendingBudgetRequest?.challengeDigest, oldMaxTokens, newMaxTokens, budgetGeneration, decision: answer }, () => false);
    const view = () => SchedulerSnapshotSchema.parse(runtime.buildSnapshot()).works[0];
    await vi.waitFor(() => expect(view().pendingBudgetRequest).toMatchObject({ budgetGeneration: 1, oldMaxTokens: 100 }));
    const cmd = { type: "scheduler_budget_approve" as const, decision: "allow" as const, workId: work.id, oldMaxTokens: 100,
      newMaxTokens: 200, budgetGeneration: 1, requestId: "confirmation" };
    const proof = runtime.issueInteractiveBudgetConfirmation(work.id, 100, 200, 1);
    for (const token of [undefined, "forged", runtime.issueInteractiveBudgetConfirmation(work.id, 100, 200, 1, "deny")])
      expect((await runtime.executeCommand(cmd, () => true, token)).error).toBe("missing_user_confirmation");
    expect((await runtime.executeCommand({ ...cmd, newMaxTokens: 300 }, () => true, proof)).ok).toBe(false);
    expect((await runtime.executeCommand(cmd, () => true, proof)).ok).toBe(true);
    expect((await runtime.executeCommand(cmd, () => true, proof)).ok).toBe(false);
    await vi.waitFor(() => expect(view().pendingBudgetRequest).toMatchObject({ budgetGeneration: 2, oldMaxTokens: 200 }));
    expect((await command(100, 5000, 1, "allow")).ok).toBe(false);
    expect((await command(200, 5000, 2, decision)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe(decision === "allow" ? "done" : "cancelled"));
    expect(view()).toMatchObject(decision === "allow" ? { budget: 5000, budgetGeneration: 3 } : { budget: 200, budgetGeneration: 2 });
    expect(sends).toBe(decision === "allow" ? 1 : 0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["late", "recheck", "retry"])("report recovery %s sends only once", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-recheck-"));
  const origin = mailbox();
  let sends = 0, writes = 0;
  let finish!: () => void;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...origin, quotaSources: {},
    reportSink: { read: origin.reportSink.read, async writeOnce(report) {
      writes++;
      if (mode === "retry" && writes === 1) throw Error("not_written");
      if (mode === "late") await new Promise<void>(resolve => { finish = resolve; });
      await origin.reportSink.writeOnce(report);
      if (mode === "recheck") throw Error("lost_ack");
    } },
    stepRunner: run => { run.beforeSend!(); sends++; return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7");
    await vi.waitFor(() => expect(work.error).toBe("report_pending"), { timeout: 8000 });
    if (mode === "retry") await Promise.all([runtime.kernel.recheckReport(work.id), runtime.kernel.recheckReport(work.id)]);
    else if (mode === "late") finish();
    else expect((await runtime.executeCommand({ type: "scheduler_report_recheck", workId: work.id, requestId: "check" }, () => false)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status).toBe("done"));
    expect(await runtime.kernel.recheckReport(work.id)).toBe(true);
    expect([sends,writes]).toEqual([1,mode === "retry" ? 2 : 1]);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "report.confirmed")).toHaveLength(1);
  } finally { finish?.(); await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 12000);

test.each(["verified","forged","reused","foreign","contradiction"])("external review binds actual receipt %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-review-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: {
      run: run => { run.beforeSend!(); return delivered(run, "sent"); },
      verify: binding => ({ ...binding, delivered: true, actionReceiptId: "receipt",
        ...(scenario === "foreign" && { nativeTurnId: "other" }) }),
    },
    stepRunner: run => {
      run.beforeSend!();
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: any) => ({
        ...item, expected: scenario === "contradiction" ? "未发送" : "sent", actual: canonicalJsonStringify(item.external),
        ...(scenario === "forged" && { actionReceiptId: "other" }),
      }))));
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    for (let i = 0; i < (scenario === "reused" ? 2 : 1); i++) {
      const work = await runtime.kernel.create("发送邮件给客户，独立复核");
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, stepId: work.steps[0].id,
        requestId: work.id, decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
      await vi.waitFor(() => expect(work.status, work.error).toBe(i || ["forged","foreign","contradiction"].includes(scenario) ? "failed" : "done"));
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["intact","tampered","deleted","semantic","forged_summary","review_disk"])("P06 retained file is checked from disk %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retain-"));
  const host = createPlanningHost(new Ledger(null), Date.now);
  const writes: string[] = [];
  const reviewing = ["forged_summary","review_disk"].includes(scenario);
  let reviews = 0;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox("scheduler-local"), quotaSources: {},
    issueApproval: host.issueApproval,
    planning: work => {
      const request = host.planning(work);
      return { ...request, inputs: { executionEngines: reviewing ? ["cc","codex"] : ["cc"], assignments: ["first.txt","second.txt"].map(file => ({
        act: "写入 " + file, kind: "write" as const, touchScope: [file], acceptanceCriteria: [(scenario === "semantic" || reviewing) && file === "first.txt" ? "first.txt 写出有说服力的理由" : file + " 内容必须为 OK"],
      })) } };
    },
    stepRunner: run => {
      run.beforeSend!();
      const step = run.admissionPrecondition!.step;
      if (step.role === "reviewer") {
        reviews++;
        const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        const checks = targets.map((item: { criterion: string }) => {
          const file = item.criterion.split(" ")[0];
          const actual = file === "first.txt" && scenario === "forged_summary" ? "虚构摘要" :
            fs.readFileSync(path.join(run.cwd, file), "utf8");
          return { ...item, path: file, expected: actual, actual,
            observationDigest: createHash("sha256").update(actual).digest("hex"),
            verifiedFacts: [{ clause: file, satisfied: true, evidence: actual }] };
        });
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify(checks));
      }
      if (step.readOnly) {
        expect(step.kind).toBe("research");
        expect(step.acceptanceCriteria[0]).toContain("first.txt");
        if (reviewing) return delivered(run, "虚构摘要");
      } else {
        const file = step.touchScope[0];
        writes.push(file);
        fs.writeFileSync(path.join(run.cwd, file), file === "second.txt" && step.matterRevision === 1 ? "bad" : "OK");
      }
      return delivered(run, "交回：OK");
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("写入 first.txt 和 second.txt" + (reviewing ? "，独立复核" : ""), undefined, reviewing ? ["cc","codex"] : ["cc"]);
    for (const revision of [1,2]) {
      await vi.waitFor(() => expect(work.executionPlan?.matterRevision, work.error).toBe(revision), { timeout: 3000 });
      if (revision === 2) {
        expect(writes).toEqual(["first.txt","second.txt"]);
        const file = path.join(work.workdir, "first.txt");
        if (scenario === "tampered") fs.writeFileSync(file, "tampered");
        if (scenario === "deleted") fs.unlinkSync(file);
      }
      for (const step of work.executionPlan!.steps.filter(s => !s.cancelledInRevision && !s.readOnly)) {
        expect(await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: step.stepId, workId: work.id,
          stepId: step.stepId, expectedRevision: revision, decision: "allow" }, () => true)).toMatchObject({ ok: true });
      }
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(["semantic","review_disk"].includes(scenario) ? "waiting_you" : scenario === "intact" ? "done" : "failed"), { timeout: 3000 });
    expect(writes.filter(file => file === "first.txt")).toHaveLength(1);
    if (reviewing) expect(reviews).toBe(1);
    if (scenario === "forged_summary") expect(work.error).toBe("missing_review_evidence");
    if (scenario === "semantic" || scenario === "review_disk") {
      expect(work.steps.at(-1)).toMatchObject({ reason: "accept", brief: expect.stringContaining("有说服力的理由") });
      expect(work.report).toBeUndefined();
    }
    if (scenario === "intact") expect(writes).toEqual(["first.txt","second.txt","second.txt"]);
    else expect(work.report).toBeUndefined();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 10000);

test.each(["reject", "accept", "deny"])("open delivery domain verification %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "domain-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    verifyDelivery: (criteria, text) => scenario === "deny" ? null : criteria[0].includes("翻译") && text === "你好",
    stepRunner: run => { run.beforeSend!(); return delivered(run, scenario === "reject" ? "42" : "你好"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("请将 hello 翻译为中文");
    if (scenario === "deny") {
      await vi.waitFor(() => expect(work.status).toBe("waiting_you"));
      const gate = work.steps.at(-1)!;
      expect(gate.brief).toContain("你好");
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", decision: "deny", workId: work.id,
        stepId: gate.id, requestId: gate.id, expectedMatterRevision: gate.matterRevision, expectedAcceptanceDigest: gate.acceptanceDigest, expectedRevision: 1 }, (_, live) => live.reason === "accept")).ok).toBe(true);
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(scenario === "deny" ? "cancelled" : scenario === "reject" ? "failed" : "done"));
    expect(Boolean(work.report)).toBe(scenario === "accept");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("C05 paged acceptance remains bound to its original revision", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  let n = 0;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); return delivered(run, n++ ? "new" : "x".repeat(1600000) + "end"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("请翻译成中文");
    await vi.waitFor(() => expect(work.steps.at(-1)?.reason, work.error).toBe("accept"), { timeout: 10000 });
    const gate = work.steps.at(-1)!;
    const snapshot = SchedulerSnapshotSchema.parse(runtime.buildSnapshot());
    const wire = boundOutboundPayload({ type: "scheduler_snapshot", revision: 1, snapshot });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(1080000);
    expect(wire.snapshot?.works[0].steps.find(s => s.status === "you")).toMatchObject({
      id: gate.id, acceptanceDigest: gate.acceptanceDigest, truncated: true, fullLength: gate.brief.length,
    });
    const compressed = compactSchedulerSnapshot(snapshot, 4);
    expect(JSON.stringify(compressed).length).toBeLessThan(100000);
    expect(compressed.works[0].steps[0]).toMatchObject({ truncated: true, fullLength: gate.brief.length });
    const read = { type: "scheduler_read_acceptance" as const, workId: work.id, requestId: "read", stepId: gate.id,
      acceptanceDigest: gate.acceptanceDigest!, offset: 0, limit: 16384 };
    expect((await runtime.executeCommand({ ...read, acceptanceDigest: "bad" }, () => false)).ok).toBe(false);
    let text = "";
    while (text.length < gate.brief.length) {
      const { page } = await runtime.executeCommand({ ...read, offset: text.length }, () => false);
      expect(page?.text.length).toBeGreaterThan(0);
      text += page!.text;
    }
    expect(text).toBe(gate.brief);
    expect(text.endsWith("end")).toBe(true);
    expect(runtime.kernel.followUp(work.id, "只给译文")).toBe(true);
    await vi.waitFor(() => expect(work.steps.at(-1)?.reason, work.error).toBe("accept"));
    const current = work.steps.at(-1)!;
    expect(current.id).not.toBe(gate.id);
    expect(runtime.kernel.approve(work.id, gate.id, gate.acceptanceDigest)).toBe(false);
    expect(runtime.kernel.approve(work.id, current.id, gate.acceptanceDigest)).toBe(false);
    expect((await runtime.executeCommand(read, () => false)).ok).toBe(false);
    const approve = { type: "scheduler_work_approve" as const, decision: "allow" as const, workId: work.id, stepId: current.id,
      requestId: "accept", expectedRevision: 2, expectedAcceptanceDigest: current.acceptanceDigest, expectedMatterRevision: current.matterRevision };
    expect((await runtime.executeInteractiveCommand({ ...approve, expectedMatterRevision: 1 }, () => true)).ok).toBe(false);
    expect((await runtime.executeInteractiveCommand(approve, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.report?.text, work.error).toBe("new"));
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 20000);

test.each(["请双人","两人","双人分工","请双人协作","两人协作","双人并行","两人并行","协作"])("C02 two workers wait for a sibling reservation without halting %s", async prefix => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reservation-"));
  const calls: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      const step = run.admissionPrecondition!.step;
      calls.push(step.act);
      const result = delivered(run, step.act.includes("1+1") ? "2" : "4");
      return calls.length === 1 ? { ...result, done: ready.then(() => result.done) } : result;
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(prefix + (prefix.endsWith("人") ? "" : "，") + "分别计算 1+1 和 2+2", undefined, [], { budget: 1100 });
    expect(work.steps).toHaveLength(2);
    await vi.waitFor(() => expect(work.steps.some(s => s.why === "awaiting_parallel_reservation"), work.error).toBe(true));
    expect(calls).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"), { timeout: 3000 });
    expect(calls).toHaveLength(2);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().some(e => (e.event as any)?.type === "budget.halted")).toBe(false);
  } finally { release(); await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("C04 raw metering controls settlement and temporary contention", () => {
  const budget = localBudget(new Ledger(null), () => now);
  budget.configureTask("t", 100);
  const r = budget.reserveBudget("t", "a", 80);
  if (!r.allowed) throw Error(r.reason);
  expect(budget.reserveBudget("t", "b", 80)).toMatchObject({ allowed: false, reason: "budget_exceeded" });
  expect(budget.readonlyView("t").halted).toBe(false);
  const sent = budget.admitBridgeSend("t", "a", "d", r.reservationId, 1);
  if (!sent.admitted) throw Error(sent.reason);
  const receipt: PortableTokenReceipt = { receiptId: "r", operationId: "a", stepId: "s", participantId: "p", taskId: "t",
    reservationId: r.reservationId, budgetGeneration: 1, dispatchAdmittedSeq: sent.dispatchAdmittedSeq,
    category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "s", nativeUsageRef: null,
    tokens: 1, at: now, rawUsage: { uncachedInput: 10, cacheRead: 500, cacheWrite: 1, output: 10,
      reasoningIncludedInOutput: true, dedupStrategy: "raw_event" } };
  expect(() => budget.settleBudget(receipt)).toThrow("receipt_usage_mismatch");
  expect(budget.verifyReservationActive("t", "a", r.reservationId)).toBe(true);
  expect(budget.settleBudget({ ...receipt, rawUsage: null }).haltedNow).toBe(true);
  expect(budget.reserveBudget("t", "b", 1).allowed).toBe(false);
});

test("C04 planner OAuth gap does not disable a clean execution budget recovery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planner-gap-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(),
    quotaSources: { cc: async () => { throw Error("oauth_expired"); } },
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    await runtime.tide.refresh("cc", true);
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7", undefined, ["cc", "codex"], { budget: 100 });
    await vi.waitFor(() => expect(work.error).toContain("budget_exceeded"));
    const snapshot = SchedulerSnapshotSchema.parse(runtime.buildSnapshot()).works[0];
    expect(snapshot).toMatchObject({ used: null, usageIncomplete: true, plannerUsageIncomplete: true,
      pendingBudgetRequest: { oldMaxTokens: 100 } });
    expect(work.executionPlan!.plannerEngineUsed).toBe("codex");
    expect(runtime.approveLocalBudget(work.id, "more", 100, 5000, 1, runtime.issueInteractiveBudgetConfirmation(work.id, 100, 5000, 1)).resumed).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(work.used).toBeNull();
    expect(work.knownUsedTokens).toBe(3);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([["open", true], ["open", false], ["timeout", true], ["failed", false], ["ordinary", true], ["partial", true]] as const)("pending bridge settlement reconciles %s delayed=%s", async (terminal, delayed) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "settling-"));
  const file = path.join(root, "ledger.jsonl");
  const ledger = new Ledger(file);
  ledger.append("work.created", { id: "w", structured: true, text: "6*7", workdir: root, budget: 100 });
  const budget = localBudget(ledger, () => now);
  budget.configureTask("w", 100);
  const reserve = budget.reserveBudget("w", "op", 50);
  if (!reserve.allowed) throw Error(reserve.reason);
  const send = budget.admitBridgeSend("w", "op", "d", reserve.reservationId, 1);
  if (!send.admitted) throw Error(send.reason);
  ledger.append("operation.sending", { workId: "w", operationId: "op", dispatchId: "d", stepId: "s", engine: "cc" });
  const receipt: PortableTokenReceipt = { taskId: "w", operationId: "op", receiptId: "d-receipt", participantId: "owner",
    stepId: "s", reservationId: reserve.reservationId, dispatchAdmittedSeq: send.dispatchAdmittedSeq, budgetGeneration: 1,
    category: "execution", phaseTag: "dispatch", engine: "cc", nativeUsageRef: null, nativeSessionId: "native", tokens: 7,
    rawUsage: { uncachedInput: 4, output: 3, cacheRead: 0, cacheWrite: 0, reasoningIncludedInOutput: true, dedupStrategy: "raw_event" }, at: now };
  if (terminal !== "open") {
    ledger.append("operation.finished", { operationId: "op", dispatchId: "d", outcome: terminal });
    ledger.append("budget.receipt", { taskId: "w", stepId: "s", dispatchId: "d", operationId: "op", receiptId: "d-unresolved",
      category: "execution", engine: "cc", tokens: terminal === "partial" ? 3 : null, usageIncomplete: true,
      recoveredUnknown: terminal === "timeout" || terminal === "failed" });
  }
  ledger.append("send.settling", { workId: "w", receipt });
  let offline = delayed;
  const separate = new Ledger(null);
  for (const e of ledger.all()) if (e.type === "local.budget") separate.append(e.type, { event: e.event });
  const host = createPlanningHost(separate, () => now);
  const settle = host.budget.settleBudget;
  host.budget.settleBudget = value => { if (offline) throw Error("offline"); return settle(value); };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", quotaSources: {}, ...(delayed && { planning: host.planning }),
    stepRunner: () => { throw Error("unexpected launch"); } }, { canAskForTools: () => false });
  try {
    const work = runtime.kernel.works.get("w")!;
    if (delayed) {
      expect(work.pendingOperations).toHaveLength(1);
      expect(work.used).toBeNull();
      offline = false;
    }
    expect(runtime.retryPendingSettlements()).toBe(0);
    expect(runtime.retryPendingSettlements()).toBe(0);
    expect(work.pendingOperations).toBeUndefined();
    expect(work.usageIncomplete).toBeFalsy();
    expect(work.used).toBe(7);
    expect(work.knownUsedTokens).toBe(7);
    await runtime.stop();
    const replay = createSchedulerRuntime(root, { planningMode: "v2", quotaSources: {} }, { canAskForTools: () => false });
    try {
      const restored = replay.kernel.works.get("w")!;
      expect(restored.used).toBe(7);
      expect(restored.pendingOperations).toBeUndefined();
      expect(restored.usageIncomplete).toBeFalsy();
    } finally { await replay.stop(); }
    expect(new Ledger(file).all().filter(e => e.type === "send.settled")).toHaveLength(1);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["read", "write"])("hung report %s cannot block later commands", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hung-"));
  let rechecking = false, writes = 0;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", originSessionKey: "origin", quotaSources: {},
    reportSink: {
      async read() { return rechecking && mode === "read" ? new Promise(() => {}) : []; },
      async writeOnce() { writes++; if (rechecking) await new Promise(() => {}); },
    },
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7");
    await vi.waitFor(() => expect(work.error).toBe("report_pending"));
    rechecking = true;
    vi.useFakeTimers();
    const cmd = runtime.executeCommand({ type: "scheduler_report_recheck", requestId: "check", workId: work.id }, () => false);
    await vi.advanceTimersByTimeAsync(5001);
    expect((await cmd).ok).toBe(false);
    expect(writes).toBe(mode === "read" ? 1 : 2);
    expect(work.error).toBe("report_pending");
    expect((await runtime.executeCommand({ type: "scheduler_get_snapshot", requestId: "next" }, () => false)).ok).toBe(true);
  } finally { vi.useRealTimers(); await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("large completed report cannot evict actionable works and remains readable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "huge-report-"));
  const text = "x".repeat(1600000) + "end";
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, verifyDelivery: () => true,
    stepRunner: run => { run.beforeSend!(); return delivered(run, text); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const done = await runtime.kernel.create("描述项目");
    await vi.waitFor(() => expect(done.status, done.error).toBe("done"), { timeout: 10000 });
    const short = await runtime.kernel.create("6*7", undefined, [], { budget: 100 });
    await vi.waitFor(() => expect(short.error).toContain("budget_exceeded"));
    const snapshot = SchedulerSnapshotSchema.parse(runtime.buildSnapshot());
    const completed = snapshot.works.find(w => w.id === done.id)!;
    expect(completed.reportTruncated).toBe(true);
    completed.report = done.report;
    const wire = boundOutboundPayload({ type: "scheduler_snapshot", revision: 2, snapshot });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(1080000);
    expect(wire.snapshot?.works.find(w => w.id === done.id)).toMatchObject({ reportTruncated: true, reportLength: text.length });
    for (const level of [0,1,2,3,4]) expect(compactSchedulerSnapshot(snapshot, level).works.find(w => w.id === short.id)?.pendingBudgetRequest).toBeTruthy();
    const backlog = Array.from({ length: 110 }, (_, i) => ({ ...completed, id: "wait-" + i, status: "waiting_you" as const,
      report: undefined, text: "x".repeat(13000), createdAt: Date.now() + i,
      order: { scope: ["s".repeat(4000), "t".repeat(4000), "u".repeat(4000)], done: [], goal: "goal", deliverable: "file", askWhen: [] } }));
    const stress = { ...snapshot, works: [...backlog, snapshot.works.find(w => w.id === short.id)!] };
    expect(compactSchedulerSnapshot(stress, 4, 1).works[0].id).toBe(short.id);
    const clipped = boundOutboundPayload({ type: "scheduler_snapshot", revision: 3, snapshot: stress }).snapshot!;
    expect(clipped.works.some(w => w.id === short.id)).toBe(true);
    expect(clipped.omittedWorks).toBeGreaterThan(0);
    expect(clipped.workIndex?.ids).toContain(short.id);
    expect(runtime.buildSnapshot("origin", done.id).works.map(w => w.id)).toEqual([done.id]);
    const read = { type: "scheduler_poll_origin_report" as const, requestId: "read", workId: done.id,
      reportId: done.report!.reportId, originSessionKey: "origin", offset: 1600000, limit: 16 };
    expect((await runtime.executeCommand(read, () => false)).page).toMatchObject({ text: "end", digest: completed.reportDigest });
    expect((await runtime.executeCommand({ ...read, originSessionKey: "other" }, () => false)).ok).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 20000);

test("origin reporting rejects unavailable sinks before creating work", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no-sink-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", schedulerInbox: true, quotaSources: {} }, { canAskForTools: () => false });
  try {
    await expect(runtime.kernel.create("6*7", undefined, [], { originSessionKey: "a" })).rejects.toThrow("origin_report_sink_unavailable");
    expect(runtime.kernel.works.size).toBe(0);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().some(e => e.type === "work.created")).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("only a separate recipient can confirm exact report content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "origin-store-"));
  const sink = mailbox().reportSink;
  let allow = false;
  const write = sink.writeOnce;
  sink.writeOnce = async msg => { if (allow) await write(msg); };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", schedulerInbox: true, quotaSources: {}, reportSink: sink,
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42"); } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7", undefined, [], { originSessionKey: "a" });
    await vi.waitFor(() => expect(work.error).toBe("report_pending"));
    expect(await runtime.kernel.recheckReport(work.id)).toBe(false);
    allow = true;
    expect(await runtime.kernel.recheckReport(work.id)).toBe(true);
    expect(work.status).toBe("done");
    const report = work.report!;
    await sink.writeOnce({ ...report, text: "changed" });
    expect(await sink.read("a", report.reportId)).toEqual([report]);
    expect(await sink.read("b", report.reportId)).toEqual([]);
    expect(fs.existsSync(path.join(root, "origin-delivered"))).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["发送邮件给客户", "整理三行日程并发送邮件给客户"])("C05 bare mail revocation for %s", async initial => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "revoke-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null } }, { canAskForTools: () => false });
  try {
    const work = await runtime.kernel.create(initial);
    const prior = work.executionPlan!.steps[0];
    expect(runtime.kernel.followUp(work.id, "取消邮件")).toBe(true);
    expect(work.executionPlan!.steps[0]).toMatchObject({ operationId: prior.operationId, cancelledInRevision: 2 });
    const plan = work.executionPlan!;
    expect(plan.steps.some(s => s.requiredForAcceptance && s.kind === "external")).toBe(false);
    expect(plan.topology).toBe(initial.includes("日程") ? "direct_single" : "clarify_needed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("scope directory wildcard survives host parsing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-dir-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {} }, { canAskForTools: () => false });
  try {
    const work = await runtime.kernel.create("修改 src/*/");
    expect(work.executionPlan?.topology).toBe("awaiting_user_confirmation");
    expect(work.executionPlan?.steps[0].touchScope).toEqual(["src/*/"]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

// Pledge IDs are short. Work IDs and local paths can contain the same characters.
const pledgeTokens = (body: string) =>
  [...body.matchAll(/(?<![a-z0-9])p\d+(?![a-z0-9])/gi)].map(m => m[0].toLowerCase());

test("peer pledge checks distinguish references from other identifiers", () => {
  expect(pledgeTokens(JSON.stringify({ id: "workp29_2", path: "/project/wp2x" }))).toEqual([]);
  expect(pledgeTokens(JSON.stringify({ id: "p2", why: "冲突 P2，请等待", refs: ["p20", "p2"] })))
    .toEqual(["p2", "p2", "p20", "p2"]);
});

test("conversation board and execution prompt isolate peer pledges", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-origin-wp2x-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const prompts: string[] = [];
  const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", schedulerInbox: true,
    quotaSources: {}, allowedRoots: [project], reportSink: mailbox().reportSink,
    stepRunner: run => { run.beforeSend!(); prompts.push(run.prompt); return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    const kernel = runtime.kernel;
    kernel.setMode("confirm");
    const peer = await kernel.create("写入 hidden.txt", project, [], { originSessionKey: "left" });
    kernel.pledges.set("fixture", { id: "fixture", workId: peer.id, who: "cc", cwd: project, make: "private-plan",
      touch: ["hidden.txt"], given: [], madeAt: now, madeBy: "next", status: "live", breaches: [], revisions: [] });
    expect(runtime.buildSnapshot("left").pledges.map(p => p.id)).toContain("fixture");
    expect(runtime.buildSnapshot("right").pledges).toEqual([]);
    expect(runtime.buildSnapshot("").works).toEqual([]);
    const other = await kernel.create("6*7", project, [], { originSessionKey: "right" });
    kernel.go(other.id);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).not.toMatch(/private-plan|hidden\.txt/);
    const pending = await kernel.create("写入 shared.txt", project, [], { originSessionKey: "right" });
    const pledge = kernel.makePledge({ originSessionKey: "left", who: "private-user", make: "private-plan",
      cwd: project, touch: ["shared.txt"], minutes: 5 });
    if ("error" in pledge) throw Error(pledge.error);
    expect(kernel.ownsPledge(pledge.pledge.id, "right")).toBe(false);
    expect(kernel.ownsPledge(pledge.pledge.id, "left")).toBe(true);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: "approve",
      workId: pending.id, stepId: pending.steps[0].id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    kernel.go(pending.id);
    await vi.waitFor(() => expect(pending.steps[0].why).toBe("工作区存在占用或冲突，暂停等待释放"));
    const body = JSON.stringify(runtime.buildSnapshot("right"));
    expect(pledge.pledge.id).toMatch(/^p\d+$/);
    expect(pledgeTokens(JSON.stringify(runtime.buildSnapshot("left")))).toContain(pledge.pledge.id);
    expect(pledgeTokens(body)).not.toContain(pledge.pledge.id);
    expect(body).not.toMatch(/private-plan|private-user/);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("P08 arithmetic cannot expand write scope and C02 team requests stay multi-party", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-host-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {} }, { canAskForTools: () => false });
  try {
    for (const path of ["a.ts", "src/*", "*.ts"]) {
      const work = await runtime.kernel.create("修改 " + path + " 使 6 * 7 返回 42 和 3.14");
      expect(work.executionPlan!.steps[0].touchScope).toEqual([path]);
    }
    for (const prefix of ["请两人各自计算", "双人完成", "两人合作", "2人"]) {
      const plan = (await runtime.kernel.create(prefix + " 1+1 和 2+2")).executionPlan!;
      expect(plan.topology).toBe("parallel_dag");
      expect(plan.expectedParticipants).toHaveLength(2);
    }
    expect((await runtime.kernel.create("两人合作完成报告")).executionPlan?.topology).toBe("clarify_needed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("C05 ordinary followups retain revoked actions and independent request namespaces", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", reportSink: mailbox().reportSink, quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("confirm");
    for (const text of ["停止发送邮件，只交三行日程", "不用发邮件了，只交日程", "这次只交三行日程", "这次只输出三行日程", "现在只需要三行日程"]) {
      const work = await runtime.kernel.create("发送邮件给客户", undefined, [], { originSessionKey: text });
      const approval = { type: "scheduler_work_approve" as const, requestId: "same", workId: work.id,
        stepId: work.steps[0].id, expectedRevision: 1, decision: "allow" as const };
      expect((await runtime.executeInteractiveCommand(approval, () => true)).ok).toBe(true);
      const command = { type: "scheduler_work_followup" as const, workId: work.id, matterId: work.executionPlan!.matterId,
        matterRevision: 1, requestId: "follow", text };
      expect(await runtime.executeCommand(command, () => false)).toMatchObject({ ok: true });
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.kind)).toEqual(["research"]);
      expect(runtime.kernel.followUp(work.id, "用中文")).toBe(true);
      const plan = work.executionPlan!;
      expect(plan.matterRevision).toBe(3);
      const step = plan.steps.find(s => s.requiredForAcceptance)!;
      expect(step.readOnly).toBe(true);
      expect(step.forbiddenActions.join()).toContain("邮件");
      expect(step.hardConstraints.join()).toContain("邮件");
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([null, 3])("late receipt corrects incomplete usage once after restart, previous %s", partial => {
  const ledger = new Ledger(null);
  const fresh = () => localBudget(ledger, () => now, () => true, (receipt, dispatch) => receipt.nativeUsageRef === "reading" && dispatch === "dispatch");
  const budget = fresh();
  budget.configureTask("t", 100);
  const hold = budget.reserveBudget("t", "op", 10);
  if (!hold.allowed) throw Error();
  const { reservationId } = hold;
  const send = budget.admitBridgeSend("t", "op", "dispatch", reservationId, 1);
  if (!send.admitted) throw Error();
  const receipt: PortableTokenReceipt = { receiptId: "original", taskId: "t", operationId: "op", stepId: "step", participantId: "owner",
    reservationId, dispatchAdmittedSeq: send.dispatchAdmittedSeq, budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "cc",
    nativeSessionId: "s", nativeUsageRef: null, rawUsage: { uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 0,
      reasoningIncludedInOutput: true, dedupStrategy: "raw_event" }, tokens: 10, at: now };
  budget.settleBudget({ ...receipt, tokens: partial, rawUsage: partial ? { ...receipt.rawUsage!, uncachedInput: partial } : null, usageIncomplete: true });
  const grant = { grantKind: "budget_override" as const, grantId: "g", taskId: "t", approvedByUserId: "local",
    accountScope: null, hostAuthAssertionRef: "trusted", oldMaxTokens: 100, newMaxTokens: 200, budgetGeneration: 1,
    grantedAt: now, expiresAt: null, grantedBy: "user" as const };
  const auth = { userId: "local", accountScope: null, projectKey: "w", authorizedComputerIds: ["local"], authorizedEngines: engines,
    defaultComputerId: "local", currentAuthorizationRevision: 1, currentLearningRevocationVersion: 0, learningConsentMode: "off" as const };
  expect(budget.readonlyView("t").halted).toBe(true);
  expect(budget.approveBudgetResume("t", grant, auth, now).resumed).toBe(false);
  for (const invalid of [{ tokens: 11 }, { operationId: "wrong" }, { reservationId: "wrong" }, { dispatchAdmittedSeq: 0 }, { receiptId: "other" }])
    expect(() => budget.resolveIncompleteReceipt({ ...receipt, ...invalid })).toThrow();
  expect(() => fresh().resolveIncompleteReceipt({ ...receipt, tokens: 0, rawUsage: { ...receipt.rawUsage!, uncachedInput: 0 } })).toThrow();
  for (const invalid of [{ nativeSessionId: "" }, { nativeSessionId: "other" }, { nativeUsageRef: "forged" },
    { rawUsage: { ...receipt.rawUsage!, reasoningIncludedInOutput: undefined } }])
    expect(() => fresh().resolveIncompleteReceipt({ ...receipt, nativeUsageRef: "reading", ...invalid } as PortableTokenReceipt)).toThrow();
  expect(fresh().resolveIncompleteReceipt({ ...receipt, nativeUsageRef: "reading" }).delta).toBe(10 - (partial ?? 0));
  const corrected = { ...receipt, nativeUsageRef: "reading" };
  expect(fresh().resolveIncompleteReceipt(corrected).duplicate).toBe(true);
  expect(fresh().settleBudget(corrected).duplicate).toBe(true);
  expect(() => fresh().settleBudget({ ...corrected, tokens: 11 })).toThrow("receipt_mismatch");
  expect(ledger.all().filter(e => e.type === "budget.receipt_resolved")).toHaveLength(1);
  expect(fresh().approveBudgetResume("t", grant, auth, now).resumed).toBe(true);
  expect(fresh().readonlyView("t")).toMatchObject({ usedTokens: 10, halted: false });
  expect(fresh().listEvents("t").find(e => e.type === "budget.receipt")).toMatchObject({ tokens: 10, nativeUsageRef: "reading" });
  expect(listRawBudgetEvents(ledger, "t").find(e => e.type === "budget.receipt")).toMatchObject({ tokens: partial, usageIncomplete: true });
});

test("supplemental usage reconciles the kernel and local budget in the same process", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-resolution-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", verifyUsage: receipt => receipt.nativeUsageRef === "vendor-reading", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42", true); } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7");
    await vi.waitFor(() => expect(work.status).toBe("done"));
    expect(work.used).toBeNull();
    const event = new Ledger(path.join(root, "ledger.jsonl")).all().find(e => e.type === "send.settling")!;
    const { usageIncomplete, ...prior } = event.receipt as PortableTokenReceipt;
    const complete: PortableTokenReceipt = { ...prior, nativeUsageRef: "vendor-reading", tokens: 7,
      rawUsage: { uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2, reasoningIncludedInOutput: true, dedupStrategy: "raw_event" } };
    expect(runtime.resolveIncompleteReceipt(complete).delta).toBe(7);
    expect(runtime.resolveIncompleteReceipt(complete).duplicate).toBe(true);
    expect(work.pendingOperations).toBeUndefined();
    expect(work.used).toBe(7);
    expect(runtime.buildSnapshot().works[0].usageIncomplete).toBeFalsy();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("P03 and C02 parse controls independently of quoted examples and descriptions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-targets-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null } }, { canAskForTools: () => false });
  const create = (text: string) => runtime.kernel.create(text);
  try {
    for (const body of ['"*.ts"', "'*.ts'", "`*.ts`", "「*.ts」", "“*.ts”"]) {
      expect((await create("写入 a.txt 内容为 " + body)).executionPlan!.steps[0].touchScope).toEqual(["a.txt"]);
    }
    for (const action of ["写入 a.txt 并展示 *.ts 的用法", "请将内容写入 a.txt 并把 *.ts 作为示例", "写入 a.txt 和 *.ts 作为示例"])
      expect((await create(action)).executionPlan!.steps[0].touchScope).toEqual(["a.txt"]);
    expect((await create("修改 *.ts 并展示 *.js 的用法")).executionPlan!.topology).toBe("clarify_needed");
    for (const second of ["data.ts", "src/a.ts"]) {
      const work = await create("请两位分别修改 a.ts 和 " + second);
      expect(work.executionPlan!.steps.map(s => [s.touchScope, s.inputs])).toEqual([[["a.ts"], []], [[second], []]]);
      expect(runtime.kernel.followUp(work.id, "仅修改 b.ts")).toBe(true);
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.touchScope)).toEqual([["b.ts"]]);
    }
    expect((await create("修改 a.ts 输出示例 src/*/")).executionPlan!.steps[0].touchScope).toEqual(["a.ts"]);
    expect((await create("修改 *")).executionPlan!.topology).toBe("clarify_needed");
    for (const tail of [" 或 报告.txt", " other.log", " 及 未知", " 及"]) {
      expect((await create("写入 a.txt" + tail + " 内容为 hello")).executionPlan!.topology).toBe("clarify_needed");
    }
    const special = (await create("6 * 7 等于多少，特别要求独立复核")).executionPlan!;
    expect(special.requiresIndependentReview).toBe(true);
    expect(special.steps[0].forbiddenActions).toEqual([]);
    expect((await create("请特别注意先确认再修改 a.ts")).executionPlan!.topology).toBe("awaiting_user_confirmation");
    for (const n of ["两位", "两名", "2 人", "两个助手", "2 个 Agent"]) {
      const plan = (await create("请" + n + "分别计算 1+1 和 2+2")).executionPlan!;
      expect(plan.topology).toBe("parallel_dag");
      expect(plan.steps).toHaveLength(2);
    }
    for (const [initial, revoke, update] of [
      ["发送邮件给客户", "取消邮件，只交三行日程", "三行日程里注明发送邮件的时间"],
      ["先确认再修改 a.ts", "禁止修改 a.ts，只交方案", "补充修改方案"],
    ]) {
      const work = await create(initial);
      expect(runtime.kernel.followUp(work.id, revoke)).toBe(true);
      expect(runtime.kernel.followUp(work.id, update)).toBe(true);
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.readOnly)).toEqual([true]);
    }
    for (const [initial, description, conflict] of [
      ["三行日程，不要发送邮件", "三行日程里注明发送邮件的时间", "请发送邮件"],
      ["给出方案，不要改 a.ts", "补充修改方案", "请修改 a.ts"],
      ["proposal, do not edit a.ts", "details", "edit a.ts"],
      ["proposal, never modify src/", "details", "edit src/a.ts"],
      ["给出方案，禁止修改 a.ts", "补充修改方案", "请修改 a.ts"],
    ]) {
      const work = await create(initial);
      expect(runtime.kernel.followUp(work.id, description)).toBe(true);
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.readOnly)).toEqual([true]);
      expect(runtime.kernel.followUp(work.id, conflict)).toBe(true);
      expect(work.executionPlan!.topology).toBe("clarify_needed");
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("P06 cancellation and exclusive replacement at capacity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-limit-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {} }, { canAskForTools: () => false });
  try {
    const k = runtime.kernel;
    const work = await k.create("确认后写入 a.ts");
    const first = work.executionPlan!.steps[0];
    for (let i = 1; i < 200; i++) await k.create("确认后写入 file" + i + ".ts");
    expect([...k.works.values()].filter(w => w.status === "waiting_you")).toHaveLength(200);
    expect(k.followUp(work.id, "只修改 b.ts")).toBe(true);
    expect(work.executionPlan!.steps[0]).toMatchObject({ operationId: first.operationId, cancelledInRevision: 2 });
    expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.touchScope)).toEqual([["b.ts"]]);
    expect(k.followUp(work.id, "取消")).toBe(true);
    expect(work.status).toBe("cancelled");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 30000);

test("U02 complete external document and single-use interactive proof", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-confirm-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null } }, { canAskForTools: () => false });
  try {
    const other = await runtime.kernel.create("写入 b.ts");
    const unread = await runtime.kernel.create("写入 notes.txt 内容为 " + "正文".repeat(5000));
    const preview = compactSchedulerSnapshot(runtime.buildSnapshot(undefined, unread.id)).works[0].steps[0];
    expect(preview.truncated).toBe(true);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: "deny",
      workId: unread.id, stepId: preview.id, expectedRevision: 1, decision: "deny",
      expectedAcceptanceDigest: preview.acceptanceDigest, expectedMatterRevision: preview.matterRevision },
      (_, live) => live.acceptanceDigest === preview.acceptanceDigest)).ok).toBe(true);
    expect(unread.status).toBe("cancelled");
    const text = "发送邮件 " + "正文".repeat(11000) + " 收件人甲";
    const work = await runtime.kernel.create(text);
    const snapshot = compactSchedulerSnapshot(runtime.buildSnapshot(undefined, work.id));
    const gate = snapshot.works[0].steps[0];
    expect(gate.truncated).toBe(true);
    const read = { type: "scheduler_read_acceptance" as const, requestId: "read", workId: work.id, stepId: gate.id,
      offset: 0, limit: 16384, acceptanceDigest: gate.acceptanceDigest! };
    expect((await runtime.executeCommand({ ...read, acceptanceDigest: "bad" }, () => true)).ok).toBe(false);
    let full = "";
    while (full.length < gate.fullLength!) {
      const result = await runtime.executeCommand({ ...read, offset: full.length }, () => false);
      expect(result.page!.text.length).toBeGreaterThan(0);
      full += result.page!.text;
    }
    expect(full).toContain("收件人甲");
    expect(createHash("sha256").update(full).digest("hex")).toBe(gate.acceptanceDigest);
    const cmd = { type: "scheduler_work_approve" as const, requestId: "approve", decision: "allow" as const, workId: work.id,
      stepId: gate.id, expectedRevision: 1, expectedAcceptanceDigest: gate.acceptanceDigest, expectedMatterRevision: gate.matterRevision };
    const otherGate = runtime.buildSnapshot(undefined, other.id).works[0].steps[0];
    const foreign = runtime.issueInteractiveConfirmation(other.id, otherGate.id, "allow", otherGate.acceptanceDigest!);
    for (const token of [undefined, "fake", foreign])
      expect((await runtime.executeCommand(cmd, () => true, token)).error).toBe("missing_user_confirmation");
    const token = runtime.issueInteractiveConfirmation(work.id, gate.id, "allow", gate.acceptanceDigest!);
    expect((await runtime.executeCommand({ ...cmd, expectedAcceptanceDigest: "wrong" }, () => true, token)).ok).toBe(false);
    expect((await runtime.executeCommand(cmd, () => true, token)).ok).toBe(true);
    expect((await runtime.executeCommand(cmd, () => true, token)).error).toBe("missing_user_confirmation");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["unicode", "unicode-missing", "replace", "replace-missing", "log", "log-missing", "quoted", "quoted-missing", "new", "overwrite", "team", "literal", "file", "missing", "both", "cat", "wrong", "different", "separate", "bad-body", "mixed", "mixed-missing", "mixed-wrong", "mixed-omitted", "follow-text", "follow-file"])("review evidence from the default host: %s", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-granularity-"));
  const follow = mode.startsWith("follow-");
  const different = mode === "different" || mode === "separate" || mode === "bad-body";
  const mixed = mode.startsWith("mixed");
  const pair = /^(log|quoted|unicode)/.test(mode);
  const replace = mode.startsWith("replace");
  const create = mode === "new" || mode === "overwrite";
  const second = mode.startsWith("unicode") ? "报告.txt" : mode.startsWith("log") ? "b.log" : "b.txt";
  const task = replace ? "删除 old.txt并创建 planning-intent.json，独立复核" :
    mode.startsWith("unicode") ? "写入 a.txt 和 报告.txt 内容为 hello，独立复核" :
    create ? "创建 planning-intent.json，独立复核" :
    pair ? "写入 planning-intent.json 和 " + (second === "b.log" ? second : "\x60b.txt\x60") + " 内容为同一正文，独立复核" :
    mixed ? "写入 a.txt 内容为 hello，并创建 b.txt，独立复核" : different ? "写入 a.txt 内容为 hello，并写入 b.txt 内容为 world，独立复核" :
    follow ? mode === "follow-text" ? "精确输出 example.txt" : "写入 target.txt 内容为 OK" :
    mode === "team" ? "请两位分别计算 1+1 和 2+2，并且独立复核" :
    mode === "literal" ? "精确输出 example.txt，独立复核" : mode === "file" ? "写入 target.txt 内容为 OK，独立复核" :
    mode === "cat" ? "请翻译 cat 为中文，独立复核" : mode === "wrong" ? "请翻译 hello 为中文，独立复核" :
    "写入 a.txt 和 b.txt 内容为 OK，独立复核";
  const translated = mode === "cat" || mode === "wrong";
  const host = createPlanningHost(new Ledger(null), Date.now);
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", ...mailbox(), quotaSources: {},
    ...(mode === "separate" && {
      ...mailbox("scheduler-local"), issueApproval: host.issueApproval,
      planning(work: Parameters<typeof host.planning>[0]) {
        const request = host.planning(work);
        return { ...request, inputs: { ...request.inputs, assignments: [{ act: task, touchScope: ["a.txt", "b.txt"],
          acceptanceCriteria: ["写入 a.txt 内容为 hello", "写入 b.txt 内容为 world"] }] } };
      },
    }),
    stepRunner: run => {
      run.beforeSend!();
      const step = run.admissionPrecondition!.step;
      if (step.role === "reviewer") {
        const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        if (create) expect(targets[0]).toMatchObject({ actionKind: "create", existedBefore: false });
        if (replace) expect(targets.map((target: any) => [target.file.path, target.actionKind])).toEqual([["old.txt", "delete"], ["planning-intent.json", "create"]]);
        if (pair) expect(targets.map((target: any) => target.file.path).sort()).toEqual([second, mode.startsWith("unicode") ? "a.txt" : "planning-intent.json"].sort());
        if (different) expect(targets).toHaveLength(2);
        if (mixed) expect(targets.map((item: any) => item.file.path).sort()).toEqual(["a.txt", "b.txt"]);
        const checks = targets.map((target: any) => {
          const file = target.file?.path;
          const actual = target.file?.kind === "deleted" ? target.file.digest : file ? fs.readFileSync(path.join(run.cwd, file), "utf8") : target.output;
          return { ...target, path: file, actual, expected: actual, observationDigest: createHash("sha256").update(actual).digest("hex"),
            verifiedFacts: [{ clause: "翻译", evidence: actual, satisfied: true }] };
        });
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify(mode === "missing" || mode === "mixed-omitted" ? checks.slice(0, 1) : checks));
      }
      if (replace) {
        fs.unlinkSync(path.join(run.cwd, "old.txt"));
        if (!mode.endsWith("-missing")) fs.writeFileSync(path.join(run.cwd, "planning-intent.json"), "{}");
      } else if (pair) {
        const unicode = mode.startsWith("unicode");
        const body = unicode ? "hello" : "同一正文";
        fs.writeFileSync(path.join(run.cwd, unicode ? "a.txt" : "planning-intent.json"), body);
        if (!mode.endsWith("-missing")) fs.writeFileSync(path.join(run.cwd, second), body);
      } else if (mixed) {
        fs.writeFileSync(path.join(run.cwd, "a.txt"), mode === "mixed-wrong" ? "oops" : "hello");
        if (mode !== "mixed-missing") fs.writeFileSync(path.join(run.cwd, "b.txt"), "world");
      } else if (!step.readOnly) for (const file of step.touchScope) fs.writeFileSync(path.join(run.cwd, file),
        different ? file === "a.txt" || mode === "bad-body" ? "hello" : "world" : "OK");
      return delivered(run, translated ? mode === "cat" ? "猫" : "瞎编" :
        mode === "literal" || mode === "follow-text" ? "example.txt" : mode === "team" ? step.index ? "4" : "2" : "OK");
    },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    if (follow || replace || mode === "overwrite") runtime.kernel.setMode("confirm");
    const work = await runtime.kernel.create(task);
    if (replace || mode === "overwrite") {
      fs.mkdirSync(work.workdir, { recursive: true });
      fs.writeFileSync(path.join(work.workdir, replace ? "old.txt" : "planning-intent.json"), "exists");
      runtime.kernel.setMode("auto");
      if (work.status === "planned") runtime.kernel.go(work.id);
    }
    if (pair) expect(work.executionPlan!.steps[0].touchScope).toContain(second);
    if (follow) {
      runtime.kernel.setMode("auto");
      expect(runtime.kernel.followUp(work.id, "请独立复核")).toBe(true);
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.acceptanceCriteria)).toEqual([[task], [task]]);
      if (work.status === "planned") runtime.kernel.go(work.id);
    }
    if (mode === "team") expect(work.executionPlan!.steps.map(s => s.role)).toEqual(["owner", "worker", "reviewer"]);
    if (work.executionPlan?.topology === "awaiting_user_confirmation")
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, requestId: "file",
        stepId: work.steps[0].id, decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
    if (mode === "overwrite") {
      await vi.waitFor(() => expect(work.error).toContain("目标文件已存在"));
      expect(fs.readFileSync(path.join(work.workdir, "planning-intent.json"), "utf8")).toBe("exists");
      expect(work.report).toBeUndefined();
      return;
    }
    if ((pair || replace) && mode.endsWith("-missing")) {
      await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join()).toContain((replace ? "planning-intent.json" : second) + " 不存在"));
      expect(work.report).toBeUndefined();
      return;
    }
    if (mode === "mixed-missing") {
      await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join()).toContain("b.txt 不存在"));
      expect(work.report).toBeUndefined();
      return;
    }
    if (mode === "bad-body" || mode === "mixed-wrong") {
      await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join()).toContain("文件内容不符"));
      expect(work.report).toBeUndefined();
      return;
    }
    if (translated) {
      await vi.waitFor(() => expect(work.steps.at(-1)?.reason, work.error).toBe("accept"));
      const gate = work.steps.at(-1)!;
      expect(runtime.kernel.approve(work.id, gate.id, gate.acceptanceDigest)).toBe(true);
      await vi.waitFor(() => expect(work.error).toBe("review_pending"));
      const proof = runtime.buildSnapshot().works[0].steps.at(-1)!;
      expect(proof.brief).toContain("verifiedFacts");
      const command = { type: "scheduler_review_attest" as const, requestId: "verify", workId: work.id, stepId: proof.id,
        expectedRevision: 1, expectedMatterRevision: proof.matterRevision!, expectedAcceptanceDigest: proof.acceptanceDigest! };
      expect((await runtime.executeCommand(command, () => true)).ok).toBe(false);
      expect((await runtime.executeInteractiveCommand(command, () => false)).ok).toBe(false);
      expect((await runtime.executeInteractiveCommand({ ...command, expectedAcceptanceDigest: "bad" }, () => true)).ok).toBe(false);
      expect(work.report).toBeUndefined();
      if (mode === "wrong") {
        expect((await runtime.executeInteractiveCommand({ ...command, decision: "deny" }, () => true)).ok).toBe(true);
        expect(work.status).toBe("cancelled");
        expect(work.report).toBeUndefined();
        return;
      }
      expect((await runtime.executeInteractiveCommand(command, () => true)).ok).toBe(true);
      expect((await runtime.executeInteractiveCommand(command, () => true)).ok).toBe(false);
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(mode === "missing" || mode === "mixed-omitted" ? "failed" : "done"), { timeout: 4000 });
    if (mode === "missing" || mode === "mixed-omitted") expect(work.error).toContain("missing_review_evidence");
    if (mode === "literal") expect(work.report?.text).toBe("example.txt");
    if (mode === "cat") expect(work.report?.text).toBe("猫");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("C04 rejects stale challenges and preserves a capacity-blocked proof", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-budget-"));
  const start = () => createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); return delivered(run, "42"); } }, { canAskForTools: () => false });
  let runtime = start();
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("6*7", undefined, [], { budget: 100 });
    const pending = () => runtime.buildSnapshot(undefined, work.id).works[0].pendingBudgetRequest!;
    await vi.waitFor(() => expect(pending()).toBeDefined());
    const first = pending();
    const stale = { type: "scheduler_budget_approve" as const, decision: "allow" as const, workId: work.id, oldMaxTokens: 100,
      newMaxTokens: 5000, budgetGeneration: 1, requestId: "challenge", expectedPlanId: first.planId,
      expectedMatterRevision: first.matterRevision, expectedChallengeDigest: first.challengeDigest };
    expect(runtime.kernel.followUp(work.id, "只给数字")).toBe(true);
    await vi.waitFor(() => expect(pending()?.matterRevision).toBe(2));
    expect((await runtime.executeInteractiveCommand(stale, () => true)).error).toBe("stale_budget");
    const token = runtime.issueInteractiveBudgetConfirmation(work.id, 100, 5000, 1);
    let waiting = "";
    for (let i = 0; i < 200; i++) waiting = (await runtime.kernel.create("确认后写入 file" + i + ".ts")).id;
    expect(() => runtime.approveLocalBudget(work.id, "raise", 100, 5000, 1, token)).toThrow("budget_retry_unavailable");
    expect(pending().budgetGeneration).toBe(1);
    runtime.kernel.cancel(waiting);
    expect(runtime.approveLocalBudget(work.id, "raise", 100, 5000, 1, token).resumed).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    await runtime.stop();
    runtime = start();
    expect(runtime.kernel.works.get(work.id)?.status).toBe("done");
    expect(() => runtime.approveLocalBudget(work.id, "raise", 100, 5000, 1, token)).toThrow();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 60000);

test("reviewer names constrain only the reviewer and survive a revision", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "named-review-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: () => { throw Error("unexpected"); } }, { canAskForTools: () => false });
  const k = runtime.kernel;
  try {
    k.setMode("confirm");
    for (const [task, engine] of [["计算 1+1，交给 Codex 独立复核", "codex"], ["请用 Claude 独立复核 6*7", "cc"],
        ["计算 1+1，独立复核由 Codex", "codex"], ["计算 1+1，请指定 Codex 作为独立复核者", "codex"],
        ["计算 1+1，指定 Claude 为复核人", "cc"], ["计算 1+1，复核者为 Codex", "codex"], ["计算 1+1，Claude 担任 reviewer", "cc"]]) {
      const work = await k.create(task);
      expect(work.executionPlan!.steps.map(s => s.role)).toEqual(["owner", "reviewer"]);
      expect(work.executionPlan!.steps[0].pinnedEngine).not.toBe(engine);
      expect(work.executionPlan!.steps[1].pinnedEngine).toBe(engine);
      k.followUp(work.id, "现在只要三行日程");
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).at(-1)?.pinnedEngine).toBe(engine);
    }
    for (const text of ["计算 1+1，请指定 Codex 当本轮独立复核者", "用 Codex 计算 1+1 并交给 Codex 独立复核", "不要使用 Codex，计算 1+1，交给 Codex 复核", "计算 1+1，交给 Claude 和 Codex 复核"])
      expect((await k.create(text)).executionPlan!.topology, text).toBe("clarify_needed");
    for (const cancel of ["取消复核", "请现在取消复核", "请取消独立复核", "取消异构审查"]) {
      const reviewed = await k.create("请计算 6*7，独立复核");
      expect(k.followUp(reviewed.id, cancel)).toBe(true);
      expect(reviewed.executionPlan!.topology).toBe("direct_single");
      expect(reviewed.executionPlan!.workOrder.done).toEqual(["请计算 6*7"]);
      expect(k.followUp(reviewed.id, "指定 Claude 为复核人")).toBe(true);
      expect(reviewed.executionPlan!.steps.at(-1)?.pinnedEngine).toBe("cc");
      expect(k.followUp(reviewed.id, cancel)).toBe(true);
      expect(reviewed.executionPlan!.topology).toBe("direct_single");
      expect(reviewed.executionPlan!.steps.filter(s => s.requiredForAcceptance)).toHaveLength(1);
    }
    for (const update of ["取消复核，本轮只改 b.ts", "本轮只改 b.ts，取消复核", "本轮只改 b.ts并取消复核"]) {
      const work = await k.create("先确认再修改 a.ts，交给 Claude 独立复核");
      expect(k.followUp(work.id, update)).toBe(true);
      expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.touchScope)).toEqual([["b.ts"]]);
    }
    for (const update of ["不要取消复核", "请别取消独立复核", "禁止取消复核", "do not cancel review", "don't cancel review"]) {
      const keep = await k.create("计算 1+1，交给 Claude 独立复核");
      expect(k.followUp(keep.id, update)).toBe(true);
      expect(keep.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.pinnedEngine)).toEqual(["codex", "cc"]);
    }
    const conflict = await k.create("计算 1+1，交给 Claude 独立复核");
    k.followUp(conflict.id, "不要取消复核，取消复核");
    expect(conflict.executionPlan!.topology).toBe("clarify_needed");
    const team = await k.create("请两位分别计算 1+1 和 2+2，并且请一位独立复核");
    expect(team.executionPlan!.steps.map(s => s.role)).toEqual(["owner", "worker", "reviewer"]);
    const change = await k.create("先确认再修改 a.ts");
    const plan = change.executionPlan!;
    const cmd = { type: "scheduler_work_followup" as const, workId: change.id, requestId: "scope", matterId: plan.matterId,
      matterRevision: plan.matterRevision, text: "现在只修改 b.ts" };
    expect((await runtime.executeCommand(cmd, () => false)).ok).toBe(true);
    expect(change.executionPlan!.steps[0].cancelledInRevision).toBe(2);
    expect(change.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.touchScope)).toEqual([["b.ts"]]);
    expect((await runtime.executeCommand({ ...cmd, requestId: "late" }, () => false)).error).toBe("stale_matter");
    expect(k.followUp(change.id, "本轮只改 d.ts")).toBe(true);
    expect(change.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => s.touchScope)).toEqual([["d.ts"]]);
    for (const control of ["请两位独立复核", "先确认", "指定 codex"]) {
      const query = await k.create("精确输出 example.txt");
      expect(k.followUp(query.id, control)).toBe(true);
      const active = query.executionPlan!.steps.filter(s => s.requiredForAcceptance);
      expect(active[0].acceptanceCriteria).toEqual(["精确输出 example.txt"]);
      if (control === "请两位独立复核") expect(active.filter(s => s.role === "reviewer")).toHaveLength(2);
      if (control === "指定 codex") expect(active[0].pinnedEngine).toBe("codex");
      if (control === "先确认") expect(query.executionPlan!.topology).toBe("awaiting_user_confirmation");
    }
    k.setPrefs({ off: ["cc", "cursor", "grok", "pi"] });
    expect((await k.create("计算 1+1，交给 Codex 独立复核")).executionPlan!.topology).toBe("clarify_needed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["请解释 example.txt 的后缀", "请解释 example.json 的后缀", "请解释 JSON 与 XML 的区别", "请判断文本 abc 是否为合法 JSON", "用 JSON 格式和 XML 格式有何区别", "请解释如何输出 JSON", "用 JSON 格式有什么好处", "用 JSON 格式写数据有什么好处", "用 JSON 格式输出数据有什么好处？"])("natural-language explanation needs human acceptance: %s", async task => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "explain-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); return delivered(run, task.includes("是否") ? "不是" : task.includes("JSON") ? "方便解析" : "后缀 txt 表示文本文件"); } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task);
    await vi.waitFor(() => expect(work.steps.at(-1)?.reason, work.error).toBe("accept"));
    const gate = work.steps.at(-1)!;
    expect(runtime.kernel.approve(work.id, gate.id, gate.acceptanceDigest)).toBe(true);
    await vi.waitFor(() => expect(work.status).toBe("done"));
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  "计算 6*7，请两位独立复核，交给 Claude 和 Cursor 独立复核", "计算 6*7，交给 Claude 独立复核",
  "计算 1+1，让 Claude 对结果独立复核", "计算 1+1，指定 Claude 作复核人", "Calculate 1+1, use Claude as reviewer",
  '精确输出 "OK" Claude 作为独立复核者', '精确输出 "OK"，Claude 作为独立复核者', '精确输出 "OK"，并请用 Claude 独立复核', '精确输出 OK，Claude 作为独立复核者',
])("named reviewers retain their roles on redo and replay: %s", async task => {
  const multiple = task.includes("两位");
  const answer = task.includes("1+1") ? "2" : task.includes("OK") ? task.includes('"') ? '"OK"' : "OK" : "42";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-replay-"));
  const recipient = mailbox();
  const calls: StepRunOptions[] = [];
  const start = () => createSchedulerRuntime(root, { planningMode: "v2", ...recipient, quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      calls.push(run);
      const step = run.admissionPrecondition!.step;
      if (step.role !== "reviewer") return delivered(run, answer);
      if (step.matterRevision === 1) return delivered(run, "结论：不通过\nfailingInput: 5\nexpected: 0\nactual: 10");
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({ ...item, expected: answer, actual: answer }))));
    },
  }, { canAskForTools: () => false });
  let runtime = start();
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task);
    await vi.waitFor(() => expect(work.report?.matterRevision, work.error).toBe(2), { timeout: 5000 });
    const roles = (revision: number) => work.executionPlan!.steps.filter(s => s.matterRevision === revision).map(s => [s.role, s.pinnedEngine]);
    const expected = [["owner", "codex"], ["reviewer", "cc"], ...(multiple ? [["reviewer", "cursor"]] : [])];
    expect(roles(1)).toEqual(expected);
    expect(roles(2)).toEqual(expected);
    const turns = calls.length;
    await runtime.stop();
    runtime = start();
    const replayed = runtime.kernel.works.get(work.id)!;
    expect(replayed.executionPlan!.steps.filter(s => s.requiredForAcceptance).map(s => [s.role, s.pinnedEngine])).toEqual(expected);
    expect(replayed.report).toEqual(work.report);
    expect(calls).toHaveLength(turns);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([true, false])("literal instructions are not interpreted as engine bindings, correct=%s", async correct => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "literal-request-"));
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => { run.beforeSend!(); return delivered(run, correct ? '"use Codex"' : '""'); } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    runtime.kernel.setPrefs({ off: ["codex"] });
    const work = await runtime.kernel.create('精确输出 "use Codex"');
    expect(work.executionPlan!.workOrder.done).toEqual(['精确输出 "use Codex"']);
    expect(work.executionPlan!.topology).toBe("direct_single");
    await vi.waitFor(() => expect(work.status, work.error).toBe(correct ? "done" : "failed"));
    expect(work.report?.text).toBe(correct ? '"use Codex"' : undefined);
    runtime.kernel.setMode("confirm");
    for (const body of ["用 Codex 独立复核", "「请取消复核」", "“禁止修改 x.ts”", "'use Codex'", "\x60use Codex\x60"]) {
      for (const prefix of ["精确输出 ", "写入 safe.txt 内容为 "]) {
        const plan = (await runtime.kernel.create(prefix + body)).executionPlan!;
        expect(plan.workOrder.done).toEqual([prefix + body]);
        expect(plan.requiresIndependentReview).toBe(false);
        expect(plan.steps[0].forbiddenActions).toEqual([]);
        expect(plan.steps[0].readOnly).toBe(prefix.startsWith("精确"));
      }
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  ["精确输出 用 Codex 独立复核", "", "用 Codex 独立复核", true],
  ["精确输出 用 Codex 独立复核", "", "用 Codex", false],
  ["精确输出 hello，交给 Claude 独立复核", "请取消独立复核。", "hello", true],
  ...["不要取消复核", "请不要再取消复核", "不得取消复核", "不允许取消复核", "请不要擅自取消复核", "不得自行取消复核", "禁止随意取消复核", "不可自动取消复核", "不要轻易草率地取消复核", "请不要合并或取消复核", "请不要合并或者取消独立复核", "不要跳过或者取消独立复核", "请不要在计算后再取消复核", "请不要等计算之后再取消复核", "绝不取消复核", "无需取消复核", "不用再取消复核", "不必取消复核", "切忌取消复核", "绝对不取消复核", "请坚决不取消独立复核", "万万不要取消复核"].map(update => ["计算 1+1，交给 Claude 独立复核", update, "2", true]),
  ...["。", "！", "\n", "?", ";"].flatMap(sep => ['"OK"', '"OK"。独立复核。'].map(out =>
    ['精确输出 "OK"' + sep + "请让 Claude 复核。", "", out, out === '"OK"'])),
  ["计算 6*7，交给 Claude 独立复核", "改为计算 1+1 并取消复核", "2", true],
  ["计算 6*7，交给 Claude 独立复核", "改为计算 1+1 并取消复核", "42", false],
  ["请计算6*7，请只输出一个数字，独立复核", "", "42", true],
  ["请计算6*7，请只输出一个数字，独立复核", "", "41", false],
  ["请计算6*7，请只输出一个数字，独立复核", "", "答案是42", false],
  ["请只输出一个数字，请计算6*7，独立复核", "", "42", true],
  ["请计算6*7，只输出一个数字，独立复核", "", "42", true],
  ["请计算6*7，只输出一个数字，独立复核", "", "41", false],
  ["请帮我计算：6*7，只给一个数字，独立复核", "", "42", true],
  ["计算 6*7，结果只给数字，独立复核", "", "42", true],
  ["计算 6*7，结果只给数字，独立复核", "", "41", false],
  ["请计算6/2，只输出数字，独立复核", "", "3", true],
  ["计算1+2再乘3，独立复核", "", "7", false],
  ["计算6/2再加1再乘3，独立复核", "", "6", false],
  ["只输出一个数字", "", "42", true],
  ["只输出一个数字", "", "一个数字", false],
  ["只输出合法 JSON", "", "合法 JSON", false],
  ["只输出合法 JSON", "", "{}", true],
  ...["请以 JSON 返回结果", "请返回 JSON 表示是否通过", "计算 1+1，并以 JSON 返回结果", "请把结果以 JSON 返回", "请使用 JSON 格式返回结果", "请将结果以 JSON 返回", "请使用 JSON 格式写出 XML 的优点", "请使用 JSON 格式解释为什么要测试", "请用 JSON 格式回答 XML 有什么好处"].flatMap(task => [[task, "", "不是", false], [task, "", "{}", true]]),
  ["请用 JSON 格式解释 XML", "", "不是", false],
  ["请用 JSON 格式解释 XML", "", "{}", true],
  ["只输出三行日程", "", "?\n?\n?", false],
  ["只输出三行日程，独立复核", "", "没有日程\n没有日程\n没有日程", false],
  ...["这次只输出三行日程", "取消复核，这次只输出三行日程", "这次只输出三行日程，取消复核"].flatMap(update =>
    ["三行日程", "早餐\n午餐\n晚餐"].map(out => [update.includes("取消") ? "发送邮件给客户，交给 Claude 独立复核" : "发送邮件给客户", update, out, out.includes("\n")])),
] as [string, string, string, boolean][])("literal and format execution %s / %s / %s", async (task, update, out, pass) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "answer-format-"));
  let reviewCalls = 0;
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_external"); }, verify: () => null },
    stepRunner: run => {
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role !== "reviewer") return delivered(run, out);
      reviewCalls++;
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({ ...item, expected: out, actual: out }))));
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("confirm");
    const work = await runtime.kernel.create(task);
    runtime.kernel.setMode("auto");
    if (update) expect(runtime.kernel.followUp(work.id, update)).toBe(true);
    const active = work.executionPlan!.steps.filter(s => s.requiredForAcceptance);
    if (task.startsWith('精确输出 "OK"')) expect(active[0].acceptanceCriteria).toEqual(['精确输出 "OK"']);
    if (task.startsWith("计算 1+1，交给 Claude 独立复核") || task.startsWith('精确输出 "OK"')) expect(active.map(s => [s.role, s.pinnedEngine])).toEqual([["owner", "codex"], ["reviewer", "cc"]]);
    else expect(active.map(s => s.kind)).toEqual(task.endsWith("，独立复核") ? ["research", "review"] : ["research"]);
    if (work.status === "planned") runtime.kernel.go(work.id);
    if (pass && (out.includes("\n") || out === "{}")) {
      await vi.waitFor(() => expect(work.steps.at(-1)?.reason, work.error).toBe("accept"));
      expect(work.report).toBeUndefined();
      const gate = work.steps.at(-1)!;
      expect(runtime.kernel.approve(work.id, gate.id, gate.acceptanceDigest)).toBe(true);
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe(pass ? "done" : "failed"));
    expect(work.report?.text).toBe(pass ? out : undefined);
    if (!pass && task.includes("JSON")) expect(work.error).toContain("invalid_output");
    if (task.startsWith("计算 1+1，交给 Claude 独立复核")) expect(reviewCalls).toBe(1);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["preexisting", "created", "replaced"])("first baseline survives restart before an approved creation redo: %s", async scenario => {
  const existed = scenario === "preexisting";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "creation-redo-"));
  const recipient = mailbox();
  const name = "planning-intent.json";
  let attempts = 0, runnerCalls = 0;
  const start = () => createSchedulerRuntime(root, {
    planningMode: "v2", ...recipient, quotaSources: {},
    stepRunner: run => {
      runnerCalls++;
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role === "reviewer") {
        const [target] = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        expect(target.file).toMatchObject({ path: name, existedBefore: true, createdByMatter: true });
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify([{ ...target, path: name, actual: "ok", expected: "ok" }]));
      }
      fs.writeFileSync(path.join(run.cwd, name), ++attempts === 1 ? "bad" : "ok");
      return delivered(run, "ready");
    },
  }, { canAskForTools: () => false });
  let runtime = start();
  try {
    runtime.kernel.setMode("confirm");
    let work = await runtime.kernel.create("先确认再创建 " + name + " 内容为 ok，独立复核");
    fs.mkdirSync(work.workdir, { recursive: true });
    if (existed) fs.writeFileSync(path.join(work.workdir, name), "original");
    const approve = async () => {
      expect(work.executionPlan!.topology).toBe("awaiting_user_confirmation");
      const response = await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
        requestId: work.steps[0].id, stepId: work.steps[0].id, expectedRevision: work.executionPlan!.matterRevision, decision: "allow" }, () => true);
      expect(response.ok, response.error).toBe(true);
      if (work.status === "planned") runtime.kernel.go(work.id);
    };
    await approve();
    if (existed) await vi.waitFor(() => expect(work.error).toContain("目标文件已存在"));
    else await vi.waitFor(() => expect(work.reworkTicket?.fromMatterRevision, work.error).toBe(1));
    await runtime.stop();
    if (scenario === "replaced") fs.writeFileSync(path.join(work.workdir, name), "outside change");
    runtime = start();
    work = runtime.kernel.works.get(work.id)!;
    if (existed) expect(runtime.kernel.retry(work.id)).toBe(true);
    else await approve();
    if (scenario !== "created") {
      await vi.waitFor(() => expect(work.error).toContain("目标文件已存在"));
      expect(runnerCalls).toBe(existed ? 0 : 1);
      expect(fs.readFileSync(path.join(work.workdir, name), "utf8")).toBe(existed ? "original" : "outside change");
      const events = new Ledger(path.join(root, "ledger.jsonl")).all();
      expect(events.filter(e => e.type === "operation.sending")).toHaveLength(existed ? 0 : 1);
      expect(events.filter(e => e.type === "step.failed")).toHaveLength(existed ? 2 : 1);
      expect(work.report).toBeUndefined();
    } else {
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(attempts).toBe(2);
    }
    const rows = new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.baseline");
    expect(rows.map(e => e.files)).toEqual([{ [name]: existed }]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["directory-attachment", "polite", "attachment", "help", "all", "reviewed", "compact", "send-first", "missing", "path", "filename", "notice", "nested"])("ordered file and external segments: %s", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ordered-actions-"));
  const triple = ["directory-attachment", "polite", "help", "all", "missing", "reviewed", "compact"].includes(mode);
  const first = triple ? "a.txt" : mode === "filename" ? "发布说明.md" : mode === "notice" ? "通知书.txt" : "docs/发送记录.txt";
  const file = mode === "filename" ? "新建 " + first : (mode === "notice" ? "创建 " : "写入 ") + first + " 内容为 hello";
  const send = mode === "directory-attachment" ? "发送docs/报告.pdf 给客户" : mode === "attachment" ? "发送报告.pdf 给客户" : "发送邮件给客户";
  const last = mode === "polite" ? "请创建" : mode === "help" ? "再请帮忙创建" : mode === "missing" ? "再请创建" : "再创建";
  const task = mode === "send-first" ? "发送邮件给客户，再" + file : [file, ...(triple || mode === "path" || mode === "attachment" ? ["并" + send] : []), ...(triple ? [last + " b.txt"] : []), ...(mode === "reviewed" ? ["独立复核"] : [])].join(mode === "compact" ? "" : "，");
  const calls: string[] = [];
  const run = (options: StepRunOptions) => {
    options.beforeSend!();
    const step = options.admissionPrecondition!.step;
    if (step.role === "reviewer") {
      const targets = JSON.parse(options.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      expect(targets.map((item: any) => item.file?.path ?? item.actionReceiptId)).toEqual(["a.txt", "sent", "b.txt"]);
      return delivered(options, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: any) =>
        item.external ? { ...item, expected: "sent", actual: canonicalJsonStringify(item.external) } :
          { ...item, path: item.file.path, expected: "hello", actual: fs.readFileSync(path.join(options.cwd, item.file.path), "utf8") })));
    }
    calls.push(step.touchScope.join());
    if (step.kind !== "external" && !(mode === "missing" && step.index === 2)) {
      const target = path.join(options.cwd, step.touchScope[0]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "hello");
    }
    return delivered(options, "ok");
  };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run,
    externalAction: { run, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task, undefined, ["cc"]);
    const steps = work.executionPlan!.steps.filter(s => s.role !== "reviewer");
    if (mode === "reviewed") expect(work.executionPlan!.steps.at(-1)?.role).toBe("reviewer");
    const scopes = mode === "send-first" ? ["(external)", first] : [first, ...(triple || mode === "path" || mode === "attachment" ? ["(external)"] : []), ...(triple ? ["b.txt"] : [])];
    expect(steps.map(s => s.touchScope.join())).toEqual(scopes);
    const criteria = mode === "send-first" ? ["发送邮件给客户", file] : [file, send, "创建 b.txt"].slice(0, scopes.length);
    expect(steps.map(s => s.acceptanceCriteria)).toEqual(criteria.map(s => [s]));
    expect(steps.map(s => s.inputs)).toEqual([[], [0], [1]].slice(0, scopes.length));
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      requestId: step.stepId, stepId: step.stepId, workId: work.id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    if (mode === "missing") {
      await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join(), work.error).toContain("b.txt 不存在"));
      expect(work.report).toBeUndefined();
    } else await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(calls).toEqual(scopes);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["报告.txt", "docs/*.md", "docs/"].flatMap(target => [true, false].map(complete => ({ target, complete }))))(
  "all coordinated objects require changed artifacts and review $target $complete", async ({ target, complete }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "all-artifacts-"));
    const second = target.startsWith("docs/") ? "docs/a.md" : target;
    const paths = ["planning-intent.json", second];
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run => {
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role === "reviewer") {
        const checks = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        expect(checks.map((c: any) => c.file.path).sort()).toEqual([...paths].sort());
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify(checks.map((c: any) =>
          ({ ...c, path: c.file.path, expected: "hello", actual: fs.readFileSync(path.join(run.cwd, c.file.path), "utf8") }))));
      }
      for (const file of paths.slice(0, complete ? 2 : 1)) {
        fs.mkdirSync(path.dirname(path.join(run.cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(run.cwd, file), "hello");
      }
      return delivered(run, "ok");
    } }, { canAskForTools: () => false });
    try {
      runtime.kernel.setMode("auto");
      const work = await runtime.kernel.create("写入 planning-intent.json " + (target === second ? "及" : "和") + " " + target + " 内容为 hello，独立复核");
      expect(work.executionPlan!.steps[0].touchScope).toEqual([paths[0], target]);
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: "allow", workId: work.id,
        expectedRevision: 1, stepId: work.steps[0].id, decision: "allow" }, () => true)).ok).toBe(true);
      if (complete) await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      else {
        await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join(), work.error).toContain(target));
        expect(work.report).toBeUndefined();
      }
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test.each([true, false])("narrowing executes only the replacement file, preserve review %s", async preserve => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "narrow-before-control-"));
  const calls: string[][] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role === "reviewer") {
        const [item] = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify([{ ...item, path: "b.ts", expected: "changed", actual: "changed",
          observationDigest: createHash("sha256").update("changed").digest("hex"),
          verifiedFacts: [{ clause: "b.ts", evidence: "changed", satisfied: true }] }]));
      }
      calls.push([...run.admissionPrecondition!.step.touchScope]);
      fs.writeFileSync(path.join(run.cwd, "b.ts"), "changed");
      return delivered(run, "ok");
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("先确认再修改 a.ts，交给 Claude 独立复核");
    fs.mkdirSync(work.workdir, { recursive: true });
    for (const file of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(work.workdir, file), "original");
    expect(runtime.kernel.followUp(work.id, "本轮只改 b.ts并" + (preserve ? "请不要再" : "") + "取消复核")).toBe(true);
    expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance && s.role === "reviewer").map(s => s.pinnedEngine)).toEqual(preserve ? ["cc"] : []);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, requestId: "narrow",
      stepId: work.steps[0].id, decision: "allow", expectedRevision: 2 }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.steps[0].status, work.error).toBe("done"));
    await vi.waitFor(() => expect(work.status === "done" || work.steps.at(-1)?.reason === "accept", work.error).toBe(true));
    const gate = work.steps.at(-1)!;
    if (gate.reason === "accept") expect(runtime.kernel.approve(work.id, gate.id, gate.acceptanceDigest)).toBe(true);
    if (preserve) {
      await vi.waitFor(() => expect(work.error).toBe("review_pending"));
      const challenge = runtime.kernel.reviewChallenge(work.id)!;
      expect(JSON.parse(challenge.brief)).toMatchObject({ reviewer: "cc", matterRevision: 2 });
      expect(await runtime.kernel.attestReview(work.id, challenge)).toBe(true);
    }
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(calls).toEqual([["b.ts"]]);
    expect(fs.readFileSync(path.join(work.workdir, "a.ts"), "utf8")).toBe("original");
    expect(fs.readFileSync(path.join(work.workdir, "b.ts"), "utf8")).toBe("changed");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["planning-intent.json", "删除planning-intent.json", ""])("action-shaped object creation checks collisions before dispatch %s", async existing => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "object-chain-"));
  let calls = 0;
  const names = ["a.txt", "删除planning-intent.json"];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      calls++;
      run.beforeSend!();
      for (const name of names) fs.writeFileSync(path.join(run.cwd, name), "new");
      return delivered(run, "ok");
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("创建 a.txt 和 删除planning-intent.json");
    expect(work.executionPlan!.steps[0].touchScope).toEqual(names);
    fs.mkdirSync(work.workdir, { recursive: true });
    if (existing) fs.writeFileSync(path.join(work.workdir, existing), "original");
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, requestId: "allow",
      stepId: work.steps[0].id, decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe(existing ? "failed" : "done"));
    expect(calls).toBe(existing ? 0 : 1);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(calls);
    if (existing) expect(fs.readFileSync(path.join(work.workdir, existing), "utf8")).toBe("original");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["再帮我给用户发送文档/报告.pdf", "请给客户发送文档/报告.pdf", "请帮我发送文档/报告.pdf 给客户", "先向客户发送文档/报告.pdf", "先发送文档/报告.pdf 给客户", "请先发送文档/报告.pdf 给客户", "发送报告.pdf 给客户", "发送文档/报告.pdf 给客户", "发送 文档/报告.pdf 给客户"])("attachment dispatch and total revocation %s", async taskText => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recipient-"));
  const run = vi.fn((options: StepRunOptions) => { options.beforeSend!(); return delivered(options, "ok"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run,
    externalAction: { run, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("发送邮件给客户，交给 Claude 独立复核");
    expect(runtime.kernel.followUp(work.id, "不要发送邮件并取消复核")).toBe(true);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance)).toHaveLength(0);
    for (const task of ["发布说明.md", "发送邮件给客户，另外 b.txt", "删除规划.md", "发送文档/报告.pdf", "发送邮件给客户，再请在 docs/ 删除 a.txt 和 b.txt", "发送邮件给客户，再请在 docs/ 和 src/ 删除 a.txt", "发送邮件给客户，再请在 docs 删除 a.txt"])
      expect((await runtime.kernel.create(task)).executionPlan!.topology, task).toBe("clarify_needed");
    expect(run).not.toHaveBeenCalled();
    runtime.kernel.setMode("confirm");
    const browse = await runtime.kernel.create("查看 发送/record.txt");
    expect(browse.executionPlan!.steps[0]).toMatchObject({ kind: "research", readOnly: true });
    runtime.kernel.cancel(browse.id);
    runtime.kernel.setMode("auto");
    const send = await runtime.kernel.create(taskText);
    expect(send.executionPlan!.steps.map(s => s.kind)).toEqual(["external"]);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: send.id, requestId: "allow",
      stepId: send.steps[0].id, decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(send.status, send.error).toBe("done"));
    expect(run).toHaveBeenCalledTimes(1);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("long non-example input scales with length", () => {
  const host = createPlanningHost(new Ledger(null), Date.now);
  for (const token of ["x", "_", ".", "/", "a/"]) {
    const times = [2000, 4000, 8000].map(n => {
      const work = { id: "bench", workdir: ".", prefer: [], text: token.repeat(n / token.length) } as Parameters<typeof host.planning>[0];
      host.planning(work);
      return Array.from({ length: 5 }, () => {
        const start = performance.now();
        host.planning(work);
        return performance.now() - start;
      }).sort((a, b) => a - b)[2];
    });
    expect(times[2], token + ": " + times.join()).toBeLessThan(8 * times[0] + 12);
  }
});

test.each(["修改", "删除"])("tracked clean wildcard %s shares the baseline with independent review", async action => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tracked-pattern-"));
  const repo = path.join(root, "checkout");
  const project = path.join(repo, "packages/harness/src/portable");
  const state = path.join(root, "state");
  const name = "engines.ts";
  const deleting = action === "删除";
  let reviewed = false;
  const runtime = createSchedulerRuntime(state, { planningMode: "v2", ...mailbox(), quotaSources: {}, allowedRoots: [project],
    stepRunner: run => {
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role === "reviewer") {
        const [item] = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        expect(item).toMatchObject({ existedBefore: true, file: { path: name, existedBefore: true } });
        reviewed = true;
        const actual = deleting ? "deleted" : "changed";
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify([{ ...item, path: name, expected: actual, actual }]));
      }
      if (deleting) fs.unlinkSync(path.join(run.cwd, name));
      else fs.writeFileSync(path.join(run.cwd, name), "changed");
      return delivered(run, "ok");
    } }, { canAskForTools: () => false });
  try {
    // Use a local checkout to exercise a clean index and a non-empty workdir prefix.
    const source = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    execFileSync("git", ["clone", "--quiet", "--shared", source, repo]);
    expect(execFileSync("git", ["-C", project, "status", "--porcelain"]).length).toBe(0);
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(action + " *.ts，独立复核", project);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id, requestId: "allow",
      stepId: work.steps[0].id, decision: "allow", expectedRevision: 1 }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error ?? work.reworkTicket?.failedCriteria.join()).toBe("done"), { timeout: 5000 });
    expect(reviewed).toBe(true);
    expect(new Ledger(path.join(state, "ledger.jsonl")).all().find(e => e.type === "operation.baseline")?.files).toMatchObject({ [name]: true });
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
}, 15000);

test.each(["absent", "usage", "both"])("ambiguous action directory never dispatches a deletion: %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ambiguous-directory-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const state = path.join(root, "state");
  const runner = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(state, { planningMode: "v2", ...mailbox(), quotaSources: {},
    allowedRoots: [project], stepRunner: runner }, { canAskForTools: () => false });
  try {
    const files = scenario === "both" ? ["usage", "删除usage"] : scenario === "usage" ? ["usage"] : [];
    for (const dir of files) {
      fs.mkdirSync(path.join(project, dir));
      fs.writeFileSync(path.join(project, dir, "claude-session.jsonl"), "original");
    }
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("写入报告.txt 和 删除usage/claude-session.jsonl", project);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    expect(work.executionPlan!.steps.filter(s => s.requiredForAcceptance)).toHaveLength(0);
    expect(runner).not.toHaveBeenCalled();
    expect(new Ledger(path.join(state, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    for (const dir of files)
      expect(fs.readFileSync(path.join(project, dir, "claude-session.jsonl"), "utf8")).toBe("original");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(['请在 "目录备份/" 删除 ', '在 "文件夹备份/" 删除 ', '在 "目录 备份/" 删除 ', '在目录 "目录备份/" 删除 ',
  "在 目录/ 删除 ", "在目录 docs/ 里 删除 ", "只允许在 docs/ 删除 ", "仅限于 docs/ 删除 ", "only 在 docs/ 删除 ",
  "请在 临时 目录下 删除 ", "在 临时/ 删除 ", "在 售后 里 删除 ", "请现在在 docs/ 删除 ", "亲自在 docs/ 删除 ", "发送邮件给客户并在 docs 里 删除 ", "发送邮件给客户并在 docs 目录下 删除 ", "发送邮件给客户，再请在 docs/ 删除 ", "发送邮件给客户并在 docs/ 目录下 删除 ", '请在 "docs/" 删除 ']
  .flatMap(prefix => [true, false].map(exists => ({ prefix, exists }))))("nested delete $prefix exists=$exists", async ({ prefix, exists }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "located-delete-"));
  const directory = prefix.match(/目录 ?备份|文件夹备份|目录(?=\/)|临时|售后/)?.[0] ?? "docs";
  const name = "planning-intent.json", nested = directory + "/" + name;
  const calls: string[] = [];
  const run = (options: StepRunOptions) => {
    const step = options.admissionPrecondition!.step;
    calls.push(step.touchScope.join());
    options.beforeSend!();
    if (step.kind !== "external") {
      expect(step.touchScope).toEqual([nested]);
      fs.unlinkSync(path.join(options.cwd, nested));
    }
    return delivered(options, "ok");
  };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run,
    externalAction: { run, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const external = prefix.startsWith("发送");
    const work = await runtime.kernel.create(prefix + name);
    const steps = work.executionPlan!.steps;
    expect(steps.map(s => [s.touchScope, s.acceptanceCriteria, s.inputs])).toEqual([
      ...(external ? [[["(external)"], ["发送邮件给客户"], []]] : []),
      [[nested], [prefix.replace(/^发送邮件给客户(?:，再请|并)/, "") + name], external ? [0] : []],
    ]);
    fs.mkdirSync(work.workdir, { recursive: true });
    fs.writeFileSync(path.join(work.workdir, name), "original");
    const siblings = ["备份", "目录备份", "文件夹备份", "目录 备份", "目录", "文件夹"].filter(d => d !== directory);
    for (const sibling of siblings) {
      fs.mkdirSync(path.join(work.workdir, sibling));
      fs.writeFileSync(path.join(work.workdir, sibling, name), sibling);
    }
    if (exists) {
      fs.mkdirSync(path.join(work.workdir, directory));
      fs.writeFileSync(path.join(work.workdir, nested), "target");
    }
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      requestId: step.stepId, stepId: step.stepId, workId: work.id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe(exists ? "done" : "failed"));
    expect(calls).toEqual([...(external ? ["(external)"] : []), ...(exists ? [nested] : [])]);
    expect(fs.readFileSync(path.join(work.workdir, name), "utf8")).toBe("original");
    expect(fs.existsSync(path.join(work.workdir, nested))).toBe(false);
    for (const sibling of siblings) expect(fs.readFileSync(path.join(work.workdir, sibling, name), "utf8")).toBe(sibling);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(calls.length);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["complete", "missing-file", "attachment", "missing-receipt", "newline", "exclamation", "newline-no-receipt", "exclamation-no-receipt", "question", "question-no-receipt"])("prefixed write must deliver before sending: %s", async scenario => {
  const complete = scenario !== "missing-file";
  const missingReceipt = scenario === "missing-receipt" || scenario.endsWith("-no-receipt");
  const separator = scenario.startsWith("newline") ? "\n" : scenario.startsWith("exclamation") ? "！" : scenario.startsWith("question") ? "?" : "，";
  const attachment = scenario === "attachment" || missingReceipt || separator !== "，";
  const send = attachment ? "发送文档/报告.pdf 给客户" : "发送邮件给客户";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prefixed-actions-"));
  const calls: string[] = [];
  const run = (options: StepRunOptions) => {
    const step = options.admissionPrecondition!.step;
    calls.push(step.kind);
    options.beforeSend!();
    const file = path.join(options.cwd, "报告.txt");
    if (step.kind === "external") expect(fs.readFileSync(file, "utf8")).toBe("hello");
    else if (complete) fs.writeFileSync(file, "hello");
    return delivered(options, "ok");
  };
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: run,
    externalAction: { run, verify: args => missingReceipt ? null : ({ ...args, delivered: true, actionReceiptId: "sent" }) } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("先写入报告.txt 内容为 hello" + separator + "再" + (separator !== "，" ? "劳驾您" : attachment ? "帮我" : "") + send);
    const steps = work.executionPlan!.steps;
    expect(steps.map(s => [s.kind, s.inputs, s.touchScope, s.acceptanceCriteria])).toEqual([
      ["write", [], ["报告.txt"], ["先写入报告.txt 内容为 hello"]],
      ["external", [0], ["(external)"], [send]],
    ]);
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      requestId: step.stepId, stepId: step.stepId, workId: work.id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    if (missingReceipt) {
      await vi.waitFor(() => expect(work.status).toBe("failed"));
      expect(work.report).toBeUndefined();
    } else if (complete) await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    else {
      await vi.waitFor(() => expect(work.reworkTicket?.failedCriteria.join(), work.error).toContain("报告.txt"));
      expect(work.report).toBeUndefined();
    }
    expect(calls).toEqual(complete ? ["write", "external"] : ["write"]);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("unbound directory and orphaned file clauses cannot authorize a root operation or standalone send", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unbound-location-"));
  const project = path.join(root, "project"), state = path.join(root, "state");
  fs.mkdirSync(project);
  const file = path.join(project, "planning-intent.json");
  fs.writeFileSync(file, "original");
  fs.mkdirSync(path.join(project, "docs"));
  fs.writeFileSync(path.join(project, "docs/planning-intent.json"), "nested");
  fs.mkdirSync(path.join(project, "src"));
  fs.writeFileSync(path.join(project, "src/planning-intent.json"), "outside");
  const runner = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(state, { planningMode: "v2", ...mailbox(), quotaSources: {}, allowedRoots: [project],
    stepRunner: runner, externalAction: { run: runner, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    for (const task of [
      "只能在 docs/ 目录下，先创建 a.txt，再删除 src/planning-intent.json",
      "仅限在 docs/ 目录下，先创建 a.txt，发送邮件给客户，再删除 planning-intent.json",
      "仅允许在 docs/ 目录下，先创建 a.txt；再删除 planning-intent.json",
      "发送邮件给客户，再只准在 docs/ 创建 a.txt，再删除 src/planning-intent.json",
      "only 在 docs/ 创建 a.txt。删除 planning-intent.json",
      "请在 临时 删除 planning-intent.json", "请在 售后 删除 planning-intent.json",
      ...["。", "；", "\n", "，发送邮件给客户，再"].flatMap(sep =>
        ["删除 planning-intent.json", "删除 src/planning-intent.json", "仅在 src/ 删除 planning-intent.json"]
          .map(tail => "请仅在 docs/ 目录下，先创建 a.txt" + sep + tail)),
      "请现在在 docs 删除 planning-intent.json", "在 docs 或 src，随后删除 planning-intent.json",
      "在 docs 或 src，请务必删除 planning-intent.json", "在 docs 或 src，尽量尽快删除 planning-intent.json",
      "在 docs 或 src/ 删除 planning-intent.json", "在 docs 或 src，随后创建 a.txt，再删除 planning-intent.json",
      "请仅在 docs/ 目录下，先创建 a.txt，再删除 src/b.txt", "请仅在 docs/ 目录下，先创建 a.txt，再在 src/ 删除 b.txt",
      "在 docs/ 创建 a.txt，再删除 planning-intent.json", "在 docs/ 删除 a.txt 和 b.txt",
      "发送邮件给客户并在 docs 和 src 里 删除 planning-intent.json",
      "发送邮件给客户并在 docs 删除 planning-intent.json", "发送邮件给客户并在 docs 或 src 删除 planning-intent.json",
      "发送邮件给客户并在 my docs 删除 planning-intent.json",
      "发送邮件给客户并在 docs 或 src，删除 planning-intent.json",
      "发送邮件给客户并在 my docs，删除 planning-intent.json",
      "发送邮件给客户并在 docs 或 src、删除 planning-intent.json",
      "发送邮件给客户并在 my docs, 删除 planning-intent.json",
      "发送邮件给客户并在docs 或 src，再删除 planning-intent.json",
      "发送邮件给客户并在my docs，删除 planning-intent.json",
      "发送邮件给客户并在my docs，再删除 planning-intent.json",
      '先写入报告.txt 内容为 "hello\n再劳驾您发送文档/报告.pdf 给客户',
      "先写入报告.txt 内容为 hello\n再恳请您发送文档/报告.pdf 给客户",
      "先写入报告.txt 内容为 hello！再恳请您发送文档/报告.pdf 给客户", "写入 a.txt 内容为 hello；请酌情给客户",
      "写入 a.txt 内容为 hello，酌情修改 b.txt", "疑似发送文档/报告.pdf", "请在文件夹下 删除 planning-intent.json",
      '请在 "docs" 目录中 删除 planning-intent.json', "报告.txt 内容为 hello，再发送邮件给客户"]) {
      const work = await runtime.kernel.create(task, project);
      expect(work.executionPlan!.topology, task).toBe("clarify_needed");
      expect(work.executionPlan!.steps.filter(step => step.requiredForAcceptance)).toHaveLength(0);
    }
    expect(runner).not.toHaveBeenCalled();
    expect(new Ledger(path.join(state, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    expect(fs.readFileSync(path.join(project, "docs/planning-intent.json"), "utf8")).toBe("nested");
    expect(fs.readFileSync(path.join(project, "src/planning-intent.json"), "utf8")).toBe("outside");
    expect(fs.readFileSync(file, "utf8")).toBe("original");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["请勿擅自提交并取消复核", "禁止提交并取消复核", "不要提交并取消复核",
  "取消复核，行吗？", "取消独立复核, 可以吗?", "取消复核、这样行不行", "取消复核，您怎么看？",
  "取消复核\n？", "取消复核，\n可以吗？", "取消独立复核\r\n行吗？", "取消复核\r\n好吗",
  "取消复核，  、\n可以吗", "取消复核，稍后，您怎么看？",
  "取消复核？", "取消独立复核?", "请取消复核好吗", "是否取消复核", "还要不要取消独立复核"])(
  "ambiguous cancellation cannot silently discharge the reviewer: %s", async update => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-question-"));
    const runner = vi.fn(() => { throw Error("unexpected_dispatch"); });
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: runner }, { canAskForTools: () => false });
    try {
      runtime.kernel.setMode("confirm");
      const work = await runtime.kernel.create("计算 1+1，交给 Claude 独立复核");
      expect(work.executionPlan!.steps.map(s => [s.role, s.pinnedEngine])).toEqual([["owner", "codex"], ["reviewer", "cc"]]);
      runtime.kernel.setMode("auto");
      expect(runtime.kernel.followUp(work.id, update)).toBe(true);
      expect(work.executionPlan!.topology).toBe("clarify_needed");
      expect(work.status).toBe("waiting_you");
      expect(work.report).toBeUndefined();
      expect(runner).not.toHaveBeenCalled();
      expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test.each(["\n", "！", "?"])("quoted report content does not send an attachment: %j", async separator => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quoted-report-"));
  const body = '"hello' + separator + '再劳驾您发送文档/报告.pdf 给客户"';
  const external = vi.fn(() => { throw Error("unexpected_send"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      fs.writeFileSync(path.join(run.cwd, "报告.txt"), body);
      return delivered(run, "ok");
    }, externalAction: { run: external, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const task = "先写入报告.txt 内容为 " + body;
    const work = await runtime.kernel.create(task);
    expect(work.executionPlan!.steps.map(s => [s.kind, s.acceptanceCriteria])).toEqual([["write", [task]]]);
    const stepId = work.steps[0].id;
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", stepId, requestId: stepId,
      workId: work.id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(fs.readFileSync(path.join(work.workdir, "报告.txt"), "utf8")).toBe(body);
    expect(external).not.toHaveBeenCalled();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["请仅在 docs/ 目录下，", "在 docs 里，", '请仅在 "docs/" 目录下，',
  "发送邮件给客户，并仅在 docs/ 目录下，", "双人分工仅在 docs/ 目录下，"])("group scope survives approval and verification: %s", async prefix => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "group-location-"));
  const project = path.join(root, "project");
  const name = "planning-intent.json", nested = "docs/" + name;
  fs.mkdirSync(path.join(project, "docs"), { recursive: true });
  fs.writeFileSync(path.join(project, name), "root");
  fs.writeFileSync(path.join(project, nested), "nested");
  const run = (options: StepRunOptions) => {
    const step = options.admissionPrecondition!.step;
    options.beforeSend!();
    if (step.touchScope.includes("docs/a.txt")) fs.writeFileSync(path.join(project, "docs/a.txt"), "created");
    if (step.touchScope.includes(nested)) fs.unlinkSync(path.join(project, nested));
    return delivered(options, "ok");
  };
  const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", ...mailbox(), quotaSources: {},
    allowedRoots: [project], stepRunner: run, externalAction: { run, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) } },
    { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(prefix + "先创建 a.txt，再删除 " + name, project);
    const steps = work.executionPlan!.steps;
    expect(steps.flatMap(s => s.touchScope)).toEqual([...(prefix.startsWith("发送") ? ["(external)"] : []), "docs/a.txt", nested]);
    if (steps.length > 1) expect(steps.at(-1)!.acceptanceCriteria.join()).toContain("docs/");
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      requestId: step.stepId, stepId: step.stepId, workId: work.id, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(fs.readFileSync(path.join(project, name), "utf8")).toBe("root");
    expect(fs.readFileSync(path.join(project, "docs/a.txt"), "utf8")).toBe("created");
    expect(fs.existsSync(path.join(project, nested))).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["在结果为3的情况下", "仅在测试通过的情况下", "在出现异常的前提下", "当测试失败的情形下",
  "只在结果为3的条件下", "测试通过之前", "在结果出来以前", "仅在测试前"]
  .flatMap(condition => ["，", "；", ";"].map(sep => condition + sep + "取消复核")).concat([
  "等测试通过，取消复核", "等到结果出来，取消复核", "在结果为3时；取消复核", "如果结果是3；取消复核",
  "等测试通过；取消复核", "等到结果出来; 取消复核", "取消复核；等测试通过", "在结果等于3时，取消复核", "仅在结果为3时，取消复核", "在测试通过后，取消复核",
  "出现报错时取消复核", "测试结束的时候取消复核", "测试完后取消复核", "条件成立时，取消复核",
  "取消复核，在结果等于3时", "取消复核，测试通过之后", "取消复核，结果不对的话",
  "如果结果是3，取消复核", "如果测试失败，取消复核", "当结果报错时取消复核", "除非结果不对，否则不要取消复核",
  "如果 Claude 不可用，取消复核并只修改 a.txt", "如果 Claude 不可用或 Codex 可用，取消复核", "取消复核，假如测试失败",
  "if the result is 3, cancel review"]))("conditional review must not dispatch unknown branch: %s", async condition => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-unknown-"));
  const runner = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {}, stepRunner: runner }, { canAskForTools: () => false });
  try {
    const task = "计算 1+1，交给 Claude 独立复核";
    runtime.kernel.setMode("confirm");
    const work = await runtime.kernel.create(task);
    runtime.kernel.setMode("auto");
    expect(runtime.kernel.followUp(work.id, condition)).toBe(true);
    expect(work.executionPlan!.workOrder.done).toEqual(["计算 1+1"]);
    expect(work.executionPlan!.requiresIndependentReview).toBe(true);
    for (const item of [work, await runtime.kernel.create(task + "，" + condition)]) {
      expect(item.executionPlan!.topology).toBe("clarify_needed");
      expect(item.status).toBe("waiting_you");
    }
    expect(runner).not.toHaveBeenCalled();
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["healthy", "two", "down", "oauth_expired", "off", "codex-off", "fresh", "fresh-off", "postfix"])(
  "conditional review evaluates availability once: %s", async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-available-"));
    const calls: string[] = [];
    let down = false;
    const host = createPlanningHost(new Ledger(null), Date.now, undefined, engine =>
      engine === "cc" && down ? { engine, healthy: false, authStatus: "down" } : { engine, healthy: true, authStatus: "ok" });
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(mode === "down" ? "scheduler-local" : "origin"),
      ...(mode === "down" && { planning: host.planning, followUpRequest: host.followUpRequest, issueApproval: host.issueApproval }),
      quotaSources: mode === "oauth_expired" ? { cc: async () => { throw Error("oauth_expired"); } } : {},
      stepRunner: run => {
        run.beforeSend!();
        const step = run.admissionPrecondition!.step;
        calls.push(step.role + "/" + run.engine);
        if (step.role !== "reviewer") return delivered(run, "2");
        const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) => ({ ...item, expected: "2", actual: "2" }))));
      } }, { canAskForTools: () => false });
    try {
      const task = "计算 1+1，交给 Claude 独立复核" + (mode === "two" ? "，2位独立复核" : "");
      const condition = mode === "codex-off" ? "如果 Codex 可用，取消复核" :
        mode === "postfix" ? "取消复核，如果 Claude 不可用" : "如果 Claude 不可用，取消复核";
      const k = runtime.kernel;
      k.setMode("confirm");
      if (mode === "fresh-off") k.setPrefs({ off: ["cc"] });
      const fresh = mode.startsWith("fresh");
      const work = await k.create(fresh ? task + "，" + condition : task);
      if (mode === "off" || mode === "codex-off") k.setPrefs({ off: [mode === "off" ? "cc" : "codex"] });
      if (mode === "oauth_expired") await runtime.tide.refresh("cc", true);
      down = true;
      k.setMode("auto");
      if (!fresh) expect(k.followUp(work.id, condition)).toBe(true);
      const count = mode === "two" ? 2 : ["down", "oauth_expired", "off", "fresh-off"].includes(mode) ? 0 : 1;
      const plan = work.executionPlan!;
      expect(plan.steps.filter(s => s.requiredForAcceptance && s.role === "reviewer")).toHaveLength(count);
      if (!count) expect(plan.topology).toBe("direct_single");
      if (work.status === "planned") k.go(work.id);
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(calls.filter(c => c.startsWith("reviewer/"))).toHaveLength(count);
      if (count) expect(calls).toContain("reviewer/cc");
      expect(calls).toHaveLength(count + 1);
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

const reviewedArithmetic = new Map([
  ["算一下6/2", "3"], ["算6/2", "3"], ["算一下6/(1+1)", "3"], [" calculate 6/2", "3"],
  ["1+2再乘3", "9"], ["6/2再加1再乘3", "12"], ["1+2再加2*3", "9"],
  ["：计算6除以0", null], ["：计算6再除0", null], ["：计算6*(1+1", null],
  ["：6再除0", null], ["：算一下6+", null], ["：calculate 6*(1+1", null], ["算6/0", null],
  ["6/(1+1)", "3"], ["6/-2", "-3"], ["6/2再加1", "4"], ["6/2×3", "9"], [" (6+2)/2", "4"],
  ["6/（1+1）", "3"], ["6/2再减1", "2"], ["6/2再乘3", "9"], ["6/2再除3", "1"], ["6/2÷3", "1"],
  [" 6 / ( 1 + 1 )", "3"], ["6/0", null], ["6/(1+1", null], ["6/（2-2）", null],
]);

test.each([
  ...Array.from(reviewedArithmetic, ([expr, answer]) =>
    ["initial", "请两位独立复核" + expr, answer === null ? null : 2] as const),
  ["initial", "只输出一个数字，请计算6/0，独立复核", null],
  ["initial", "请只输出一个数字，计算6/0，独立复核", null],
  ["initial", "请计算：6/0，独立复核", null],
  ["initial", "请帮我计算6/0，独立复核", null],
  ["initial", "请两位独立复核：请计算：6除以0", null],
  ["initial", "请两位独立复核烦请计算：6/0", null],
  ["initial", "请计算6/0，独立复核", null],
  ["initial", "请两位独立复核：请计算6除以0", null],
  ["initial", "请计算6*(1+1，独立复核", null],
  ["initial", "请两位独立复核：6/0", null],
  ["initial", "请两位独立复核6/0 交给 Claude 独立复核", null],
  ["initial", "请两位独立复核6/(1+1) 交给 Claude 独立复核", 2],
  ["initial", "复核人员名单", null],
  ["initial", "请两位独立复核6/2", 2],
  ["initial", "请两位独立复核计算6/2", 2],
  ["initial", "计算6/2 独立复核", 1],
  ["initial", "由 Cursor 独立复核6/2", 1],
  ["initial", "请两位独立复核：计算 1+1 交给 Claude 独立复核", 2],
  ["initial", "请两位独立复核：计算 1+1，交给 Claude 独立复核", 2],
  ["initial", "计算 1+1 交给 Claude 独立复核：请两位独立复核", 2],
  ["initial", "请两位独立复核：计算 1+1，请三位独立复核", null],
  ["initial", "请两位独立复核：计算 1+1 请三位独立复核", null],
  ["initial", "交给 Codex 独立复核：计算 1+1 交给 Claude 独立复核", null],
  ["initial", "计算 1+1，交给 Claude 独立复核.", 1],
  ["initial", "计算 6/2 独立复核", 1],
  ["initial", "计算 1.5+2.5 独立复核", 1],
  ["initial", "计算 1.5+2.5 请两位独立复核", 2],
  ["initial", "请两位独立复核：计算 1+1", 2],
  ["initial", "请 2 位独立复核：计算 1+1", 2],
  ["initial", "计算 1+1：请两位独立复核", 2],
  ["initial", "请 2 位独立复核: 计算 1+1", 2],
  ["initial", "请多位独立复核：计算 1+1", null],
  ["initial", "请 0 位独立复核：计算 1+1", null],
  ["down", "如果 Claude 不可用，取消复核。改为请两位独立复核：计算 2+2", 2],
  ["down", "如果 Claude 不可用，取消复核。改为由 Cursor 独立复核", 1],
  ["down", "如果 Claude 不可用，取消复核。改为由两位独立复核", 2],
  ["down", "如果 Claude 不可用，取消复核。改为请 2 位独立复核", 2],
  ["down", "如果 Claude 不可用，取消复核。改为让 2 位 独立 复核", 2],
  ["down", "如果 Claude 不可用，取消复核。改为仅由 Cursor 和 Grok 两位独立复核", 2],
  ["down", "改为特别要求交由 两 位 独立复核", 2],
  ["down", "如果 Claude 不可用，取消复核。改为只交给 2 位 独立复核", 2],
  ["down", "换成只指定 Cursor 和 Grok 2 位独立复核", 2],
  ["alone", "如果 Claude 不可用，取消复核。改为由两位独立复核", null],
  ["down", "如果 Claude 不可用，取消复核。改为请两位独立复核", 2],
  ["down", "如果 Claude 不可用，取消复核。替换为由 Codex 独立复核", 1],
  ["down", "如果 Claude 不可用，取消复核。换成 Cursor 独立复核", 1],
  ["down", "如果 Claude 不可用，取消复核。改为计算 2+2，由 Cursor 独立复核", 1],
  ["down", "改为由 Cursor 独立复核", 1],
  ["alone", "如果 Claude 不可用，取消复核。改为请两位独立复核", null],
  ["alone", "如果 Claude 不可用，取消复核。改为由 Cursor 独立复核", null],
  ["fresh", "如果 Claude 不可用，取消复核", 0],
  ["healthy", "如果 Claude 不可用；取消复核", 1],
  ["down", "如果 Claude 不可用，取消复核。改为计算 2+2，独立复核", 1],
  ["down", "如果 Claude 不可用，取消复核。请两位独立复核", 2],
  ["down", "仅在 Claude 不可用时，取消复核。交给 Cursor 异构复核", 1],
  ["down", "在 Claude 不可用时，取消复核", 0],
  ["down", "仅在 Claude 不可用时，取消复核", 0],
  ["fresh", "如果 Claude 不可用，取消复核。请两位独立复核", 2],
  ["healthy", "如果 Claude 不可用，取消复核。请两位独立复核", 2],
  ["healthy", "在 Claude 不可用时，取消复核", 1],
  ["healthy", "仅在 Claude 不可用时，取消复核", 1],
  ["alone", "如果 Claude 不可用，取消复核。改为计算 2+2，独立复核", null],
  ["alone", "如果 Claude 不可用，取消复核。请两位独立复核", null],
  ["down", "如果 Claude 不可用，取消复核。交给 Claude 独立复核", null],
  ["down", "如果 Claude 不可用，取消复核。不要取消复核", null],
  ["down", "如果 Claude 不可用，取消复核。用 Codex 计算 1+1，交给 Codex 复核", null],
] as const)("review reset preserves new requirements: %s %s", async (mode, change, count) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-reset-"));
  const calls: string[] = [];
  const operand = change.replace(/^请两位独立复核/, "").replace(/ 交给 Claude 独立复核$/, "");
  const criterion = reviewedArithmetic.has(operand) ? operand.trim() : change.match(/(?:计算\s*)?\d+(?:\.\d+)?[+/]\d+(?:\.\d+)?/)?.[0] ?? "计算 1+1";
  const expression = criterion.replace(/^计算\s*/, "");
  const answer = reviewedArithmetic.get(operand) ?? (expression === "6/2" ? "3" : expression === "1+1" ? "2" : "4");
  let enabled = true;
  const host = createPlanningHost(new Ledger(null), Date.now, undefined, engine => {
    const healthy = enabled || engine === "codex" || (mode !== "alone" && engine !== "cc");
    return { engine, healthy, authStatus: healthy ? "ok" : "down" };
  });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox("scheduler-local"), quotaSources: {},
    planning: host.planning, followUpRequest: host.followUpRequest, issueApproval: host.issueApproval,
    stepRunner: run => {
      calls.push(run.engine);
      run.beforeSend!();
      if (run.admissionPrecondition!.step.role !== "reviewer") return delivered(run, answer);
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) =>
        ({ ...item, expected: answer, actual: answer }))));
    } }, { canAskForTools: () => false });
  try {
    const k = runtime.kernel;
    k.setMode("confirm");
    const task = "计算 1+1，交给 Claude 独立复核";
    enabled = mode !== "fresh";
    const work = await k.create(mode === "initial" ? change : mode === "fresh" ? task + "；" + change : task);
    enabled = mode === "healthy" || mode === "initial";
    k.setMode("auto");
    if (mode !== "fresh" && mode !== "initial") expect(k.followUp(work.id, change)).toBe(true);
    const plan = work.executionPlan!;
    if (count === null) {
      expect(plan.topology).toBe("clarify_needed");
      expect(work.status).toBe("waiting_you");
      expect(calls).toEqual([]);
      expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
      return;
    }
    const reviewers = plan.steps.filter(s => s.requiredForAcceptance && s.role === "reviewer").map(s => s.pinnedEngine);
    expect(reviewers).toHaveLength(count);
    if (count) expect(plan.topology).not.toBe("direct_single");
    else expect(plan.topology).toBe("direct_single");
    if (mode === "healthy" || mode === "initial" && change.includes("Claude")) expect(reviewers).toContain("cc");
    else if (mode !== "initial") expect(reviewers).not.toContain("cc");
    if (count) {
      expect(plan.requiresIndependentReview).toBe(true);
      expect(plan.acceptanceSteps.find(s => s.requiredForAcceptance)?.minIndependentJudgments).toBe(count);
    }
    if (change.includes("Grok")) expect(reviewers).toEqual(["cursor", "grok"]);
    else if (change.includes("Cursor")) expect(reviewers).toEqual(["cursor"]);
    if (change.includes("Codex")) expect(reviewers).toEqual(["codex"]);
    for (const step of plan.steps.filter(s => s.requiredForAcceptance))
      expect(step.acceptanceCriteria).toEqual([criterion]);
    expect(new Set(reviewers).size).toBe(count);
    expect(reviewers).not.toContain(plan.steps.find(s => s.requiredForAcceptance && s.role === "owner")!.pinnedEngine);
    if (work.status === "planned") k.go(work.id);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(work.report?.text).toBe(answer);
    expect(calls).toHaveLength(1 + count);
    expect(calls.slice(1).sort()).toEqual(reviewers.sort());
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  ["planning-intent用Claude.json", "planning-intent.json"],
  ["docs/用Claude/a.txt", "docs/a.txt"],
  ["复核planning-intent.json", "planning-intent.json"],
  ["复核目录/planning-intent.json", "目录/planning-intent.json"],
  ["独立复核/a.txt", "a.txt"],
  ["review-notes.txt", "notes.txt"],
  ["审查记录.md", "记录.md"],
  ["评审/notes.txt", "notes.txt"],
])("reviewer replacement preserves the exact delete target %s", async (target, sibling) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-path-"));
  const project = path.join(root, "project");
  for (const name of [target, sibling, "planning-intent.json"]) {
    fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
    fs.writeFileSync(path.join(project, name), name);
  }
  const calls: string[] = [];
  const criterion = "删除 " + target;
  const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", ...mailbox(), quotaSources: {},
    allowedRoots: [project], stepRunner: run => {
      const step = run.admissionPrecondition!.step;
      calls.push(step.role + "/" + run.engine);
      run.beforeSend!();
      if (step.role === "reviewer") {
        const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
        expect(targets).toMatchObject([{ criterion, actionKind: "delete", file: { path: target, kind: "deleted" } }]);
        return delivered(run, "结论：通过\nchecks: " + JSON.stringify([{ ...targets[0], path: target, expected: "deleted", actual: "deleted" }]));
      }
      expect(step.touchScope).toEqual([target]);
      fs.unlinkSync(path.join(run.cwd, step.touchScope[0]));
      return delivered(run, "ok");
    } }, { canAskForTools: () => false });
  try {
    const k = runtime.kernel;
    k.setMode("auto");
    const embedded = target.includes("用Claude");
    const next = embedded ? "Grok" : "Cursor";
    const task = criterion + (embedded ? "，交给 Cursor 独立复核" : "，交给 Claude 独立复核");
    const work = await k.create(task, project);
    expect(work.executionPlan!.steps.find(s => s.role === "reviewer")?.pinnedEngine).toBe(embedded ? "cursor" : "cc");
    expect(work.executionPlan!.workOrder.done).toEqual([criterion]);
    expect(work.executionPlan!.steps[0].touchScope).toEqual([target]);
    expect(k.followUp(work.id, "改为由 " + next + " 独立复核")).toBe(true);
    const steps = work.executionPlan!.steps.filter(s => s.requiredForAcceptance);
    expect(steps.map(s => s.acceptanceCriteria)).toEqual([[criterion], [criterion]]);
    expect(steps[0].touchScope).toEqual([target]);
    expect(steps[1].pinnedEngine).toBe(next.toLowerCase());
    expect(calls).toEqual([]);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
      requestId: "approve", stepId: steps[0].stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(calls).toEqual(["owner/" + steps[0].pinnedEngine, "reviewer/" + next.toLowerCase()]);
    expect(fs.existsSync(path.join(project, target))).toBe(false);
    for (const name of [sibling, "planning-intent.json"])
      expect(fs.readFileSync(path.join(project, name), "utf8")).toBe(name);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  ["删除 planning-intent.json", "改为由 Cursor 独立复核"],
  ["修改 复核planning-intent.json", "改为由 Cursor 独立复核"],
  ["删除 planning-intent.json", "先确认"],
  ["修改 复核planning-intent.json", "请两位独立复核"],
])("non-replacement revision blocks a changed historical file intent: %s %s", async (drift, change) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-drift-"));
    const host = createPlanningHost(new Ledger(null), Date.now);
    const runner = vi.fn(() => { throw Error("unexpected_dispatch"); });
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox("scheduler-local"), quotaSources: {},
      planning: host.planning, issueApproval: host.issueApproval, stepRunner: runner,
      // Simulate history loss while retaining the kernel's frozen work order.
      followUpRequest: (work, text) => host.followUpRequest({ ...work, text: drift }, text),
    }, { canAskForTools: () => false });
    try {
      runtime.kernel.setMode("auto");
      const work = await runtime.kernel.create("删除 复核planning-intent.json，交给 Claude 独立复核");
      expect(work.executionPlan!.workOrder.done).toEqual(["删除 复核planning-intent.json"]);
      expect(runtime.kernel.followUp(work.id, change)).toBe(true);
      expect(work.executionPlan!.topology).toBe("clarify_needed");
      expect(runner).not.toHaveBeenCalled();
      expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test("review prefixes and participant counts do not narrow the business goal", () => {
  const host = createPlanningHost(new Ledger(null), Date.now, undefined, engine =>
    ({ engine, healthy: engine !== "cc", authStatus: engine === "cc" ? "down" : "ok" }));
  const work = { id: "review", workdir: ".", prefer: [], text: "计算 1+1，交给 Claude 独立复核" } as Parameters<typeof host.planning>[0];
  for (const intro of ["请", "特别要求", "仅", "只"]) for (const by of ["由", "让", "交给", "交由", "指定", "使用", "用"])
    for (const count of [" 2 位 ", "两位", " 两 位 "]) for (const names of ["", " Cursor 和 Grok "])
      for (const role of ["独立复核", "独立 复核"]) {
        const change = "如果 Claude 不可用，取消复核。改为" + intro + by + names + count + role;
        const { intent, inputs } = host.planning(work, change);
        expect(intent.clarified, change).toBe(true);
        expect(intent.acceptanceCriteria, change).toEqual(["计算 1+1"]);
        expect(intent.explicitCollaboration?.minIndependentJudgments, change).toBe(2);
        expect(inputs?.reviewerEngines, change).toEqual(names ? ["cursor", "grok"] : []);
      }
});

test.each([
  "删除 docs/Claude/Codex.txt", "删除 docs/禁止使用Claude/Codex.txt",
  "删除 planning-intent用Claude.json", "删除 docs/用Claude/a.txt", "删除 独立复核/notes.txt",
  "删除 独立复核6/2.txt", "删除 6/2/用Claude.json", "删除 a并用Claude.json", "删除 foo不要用Claude.json", "在 用Claude 里 删除 a.txt",
])("engine and review words inside file objects are not controls: %s", task => {
  const host = createPlanningHost(new Ledger(null), Date.now);
  const work = { id: "paths", workdir: ".", prefer: [], text: task } as Parameters<typeof host.planning>[0];
  const { intent, inputs } = host.planning(work);
  expect(intent.clarified).toBe(true);
  expect(intent.acceptanceCriteria).toEqual([task]);
  expect(intent.pinnedEngine).toBeUndefined();
  expect(intent.explicitCollaboration?.requiresIndependentReview).not.toBe(true);
  expect(inputs?.reviewerEngines).toEqual([]);
  const assigned = host.planning({ ...work, text: "用 Codex " + task + "，交给 Claude 独立复核." });
  expect(assigned.intent.clarified).toBe(true);
  expect(assigned.intent.acceptanceCriteria).toEqual([task]);
  expect(assigned.intent.pinnedEngine).toBe("codex");
  expect(assigned.inputs?.reviewerEngines).toEqual(["cc"]);
});

test.each(["usage/不要用Claude.json", "usage/禁止删除.json", "usage/取消发布.txt", "usage/邮件取消.txt"])(
  "replacement approval cannot widen a single file to its parent: %s", async target => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "replacement-scope-"));
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(project, "usage"), { recursive: true });
    fs.writeFileSync(path.join(project, target), "target");
    fs.writeFileSync(path.join(project, "usage/keep.txt"), "keep");
    const calls: string[][] = [];
    const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", ...mailbox(),
      quotaSources: {}, allowedRoots: [project], stepRunner: run => {
        const scope = run.admissionPrecondition!.step.touchScope;
        calls.push([...scope]);
        expect(scope).toEqual([target]);
        run.beforeSend!();
        fs.unlinkSync(path.join(run.cwd, scope[0]));
        return delivered(run, "ok");
      } }, { canAskForTools: () => false });
    try {
      const k = runtime.kernel;
      k.setMode("confirm");
      const work = await k.create("计算 1+1", project);
      k.setMode("auto");
      expect(k.followUp(work.id, "改为删除 " + target)).toBe(true);
      const plan = work.executionPlan!;
      expect(plan.workOrder.done).toEqual(["删除 " + target]);
      const step = plan.steps.find(s => s.requiredForAcceptance)!;
      expect(step.touchScope).toEqual([target]);
      expect(step.acceptanceCriteria).toEqual(["删除 " + target]);
      expect(calls).toEqual([]);
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
        requestId: "approve", stepId: step.stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(calls).toEqual([[target]]);
      expect(fs.existsSync(path.join(project, target))).toBe(false);
      expect(fs.readFileSync(path.join(project, "usage/keep.txt"), "utf8")).toBe("keep");
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test.each(["请两位独立复核：计算 1+1 交给 Claude 独立复核", "计算 1+1 交给 Claude 独立复核：请两位独立复核",
  "请两位独立复核：计算 1+1，交给 Claude 独立复核"])("both reviewer controls survive parsing: %s", text => {
  const host = createPlanningHost(new Ledger(null), Date.now);
  const work = { id: "both", workdir: ".", prefer: [], text } as Parameters<typeof host.planning>[0];
  const { intent, inputs } = host.planning(work);
  expect(intent.pinnedEngine).toBeUndefined();
  expect(inputs?.reviewerEngines).toEqual(["cc"]);
  expect(intent.explicitCollaboration?.minIndependentJudgments).toBe(2);
  expect(intent.acceptanceCriteria).toEqual(["计算 1+1"]);
  const reset = host.planning(work, "改为由 Cursor 独立复核");
  expect(reset.intent.acceptanceCriteria).toEqual(["计算 1+1"]);
  expect(reset.inputs?.reviewerEngines).toEqual(["cursor"]);
});

test.each([
  ["再次发布.txt", "，", "取消邮件"], ["并且通知.txt", "并且", "取消邮件"],
  ["然后发信.txt", "然后", "取消邮件"], ["以及通知.txt", "以及", "取消邮件"],
  ["再次发布.txt", "再", "取消邮件"], ["并且通知.txt", "，", "取消删除"],
  ["再次发布.txt", "再", "取消删除，仅发邮件"],
])("partial cancellation retains the exact surviving action: %s %s %s", async (name, link, change) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "partial-cancel-"));
  const project = path.join(root, "project");
  const target = "usage/" + name;
  const files = new Set([target, "usage/再次发布.txt", "usage/并且通知.txt", "usage/keep.txt"]);
  fs.mkdirSync(path.join(project, "usage"), { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(project, file), file);
  const remove = change === "取消邮件";
  const write = vi.fn((run: StepRunOptions) => {
    expect(remove).toBe(true);
    const scope = run.admissionPrecondition!.step.touchScope;
    expect(scope).toEqual([target]);
    run.beforeSend!();
    fs.unlinkSync(path.join(run.cwd, scope[0]));
    return delivered(run, "ok");
  });
  const send = vi.fn((run: StepRunOptions) => {
    expect(remove).toBe(false);
    run.beforeSend!();
    return delivered(run, "sent");
  });
  const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", ...mailbox(),
    quotaSources: {}, allowedRoots: [project], stepRunner: write,
    externalAction: { run: send, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) },
  }, { canAskForTools: () => false });
  try {
    const k = runtime.kernel;
    k.setMode("auto");
    const work = await k.create("删除 " + target + link + "发送邮件给客户", project);
    expect(work.executionPlan!.steps.map(s => s.touchScope)).toEqual([[target], ["(external)"]]);
    expect(k.followUp(work.id, change)).toBe(true);
    const steps = work.executionPlan!.steps.filter(s => s.requiredForAcceptance);
    expect(steps.map(s => s.touchScope)).toEqual([[remove ? target : "(external)"]]);
    expect(steps[0].acceptanceCriteria).toEqual([remove ? "删除 " + target : "发送邮件给客户"]);
    expect(write).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
      requestId: "approve", stepId: steps[0].stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(write).toHaveBeenCalledTimes(remove ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(remove ? 0 : 1);
    for (const file of files) {
      if (remove && file === target) expect(fs.existsSync(path.join(project, file))).toBe(false);
      else expect(fs.readFileSync(path.join(project, file), "utf8")).toBe(file);
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([["在 2026/ 目录下 删除 a.txt", "2026/a.txt"], ["删除 6/2.txt", "6/2.txt"], ["删除 v2/a.txt", "v2/a.txt"]])(
  "numeric path remains a write target: %s", (text, target) => {
    const host = createPlanningHost(new Ledger(null), Date.now);
    const work = { id: "numbers", workdir: ".", prefer: [], text } as Parameters<typeof host.planning>[0];
    const { intent, inputs } = host.planning(work);
    expect(intent.clarified).toBe(true);
    expect(intent.acceptanceCriteria).toEqual([text]);
    expect(inputs?.targetScope).toEqual([target]);
  });

test("cancelling mail rejects a truncated file target even if the reconstructed history agrees", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cancel-drift-"));
  const host = createPlanningHost(new Ledger(null), Date.now, undefined, undefined, undefined, true);
  const run = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox("scheduler-local"), quotaSources: {},
    planning: host.planning, issueApproval: host.issueApproval, stepRunner: run, externalAction: { run, verify: () => null },
    followUpRequest: (work, text) => host.followUpRequest({ ...work, text: "删除 usage/，发送邮件给客户" }, text),
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("删除 usage/再次发布.txt，发送邮件给客户");
    expect(work.executionPlan!.steps[0].touchScope).toEqual(["usage/再次发布.txt"]);
    expect(runtime.kernel.followUp(work.id, "取消邮件")).toBe(true);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    expect(run).not.toHaveBeenCalled();
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

const emailAction = "发送邮件给客户";
const deleteAction = "删除 planning-intent.json";
test.each([
  ["发送邮件给客户，抄送财务", "仅发送邮件给客户，禁止抄送财务", null],
  ["发送邮件给客户，抄送财务", "仅发送邮件给客户，抄送法务", null],
  ["发送邮件给客户，抄送财务", "仅发送邮件给客户", null],
  ["发送邮件给客户并抄送财务", "仅发邮件", null],
  ["发送邮件给客户并且密送监管", "仅发送邮件给客户", null],
  ["发送邮件给客户，抄送财务", "取消删除，仅发送邮件给客户，抄送财务", ["发送邮件给客户，抄送财务"]],
  ["发送邮件给客户，密送审计", "只保留发送邮件给客户", null],
  ["发送邮件给客户，密送监管", "仅发送邮件给客户，抄送监管", null],
  ["发送邮件给客户，密送监管", "仅发送邮件给客户，密送监管，禁止密送监管", null],
  ["发送邮件给客户，cc 财务，bcc 审计", "仅发送邮件给客户，抄送财务", null],
  ["发送邮件给客户，cc 财务，bcc 审计", "只保留发送邮件给客户，密送审计，抄送财务", ["发送邮件给客户，cc 财务，bcc 审计"]],
  ["发送邮件给客户：周报，抄送财务", "仅发送邮件给客户，抄送财务", ["发送邮件给客户：周报，抄送财务"]],
  ["发送邮件给客户，密送审计", "仅保留发送邮件给客户，密送审计，禁止抄送和密送", null],
  ["发送邮件给客户，抄送财务", "仅保留发送邮件给客户，抄送财务，禁止密送和抄送", null],
  ["给客户发个邮件和一条短信", "仅发送邮件给客户", ["给客户发个邮件"]],
  ["给客户发个邮件和一条短信", "仅发送短信给客户", ["给客户发一条短信"]],
  ["发给客户一封邮件，再发给财务一条短信", "仅发送邮件给客户", ["发给客户一封邮件"]],
  ["发给客户一封邮件，再发给财务一条短信", "仅发送邮件给财务", null],
  ["发送邮件给客户，抄送全员", "取消删除，仅发送邮件给客户，抄送全员，禁止密送财务", ["发送邮件给客户，抄送全员"]],
  ["给客户发个邮件和一条短信", "仅给客户发邮件或短信", null],
  ["给客户发个邮件和一条短信", "只保留给客户发邮件或者短信", null],
  ["发送邮件给客户和财务", "仅发送邮件给客户或财务", null],
  ["发送邮件给客户和财务", "只发送邮件给客户或者财务", null],
  ["给客户发邮件和短信，再发布公告", "取消删除，取消给客户发邮件或者短信", ["发布公告"]],
  ["给客户发个邮件，一条短信", "仅发送邮件给客户", ["给客户发个邮件"]],
  ["发一封邮件给客户和一条短信给财务", "仅给财务发短信", ["发一条短信给财务"]],
  ["给客户发邮件和短信，再发布公告", "取消删除，仅给客户发邮件和短信", ["给客户发邮件", "给客户发短信"]],
  ["给客户发邮件和短信，再发布公告", "取消删除，取消给客户发邮件和短信", ["发布公告"]],
  ["给客户发邮件，再发布公告", "仅给客户发邮件和短信", null],
  ["发送给客户一封邮件，再发布公告", "仅给客户发邮件", ["发送给客户一封邮件"]],
  ["发送邮件给客户，再发布公告", "仅把一封邮件发给客户", ["发送邮件给客户"]],
  ["把一条短信发给客户，再发布公告", "仅给客户发短信", ["把一条短信发给客户"]],
  ["发邮件给客户，再发布公告", "取消删除，取消将电子邮件发给客户", ["发布公告"]],
  ["发送邮件给客户，抄 送财务", "取消删除，仅发送邮件给客户，抄送财务，禁止密 送财务", ["发送邮件给客户，抄 送财务"]],
  ["- 发送邮件给客户：周报\n- 发送邮件给财务：月报", "仅发送邮件给客户", ["发送邮件给客户：周报"]],
  ["1. 发送邮件给客户：周报\r\n2. 发送邮件给财务：月报", "仅发送邮件给客户", ["发送邮件给客户：周报"]],
  ["发送邮件给客户，抄送至财务", "仅发送邮件给客户，抄送财务.", ["发送邮件给客户，抄送至财务"]],
  ["发送邮件给客户，再发布公告", "仅把这封邮件直接发给客户", ["发送邮件给客户"]],
  ["将短信直接发给客户，再发布公告", "取消删除，取消给客户发短信", ["发布公告"]],
  ["发送邮件给客户：周报\n发送邮件给财务：月报", "仅发送邮件给客户", ["发送邮件给客户：周报"]],
  ["发送邮件给客户：周报\r\n发送邮件给财务：月报", "仅发送邮件给客户", ["发送邮件给客户：周报"]],
  ["把一封邮件和一条短信发给客户", "仅给客户发邮件", ["把一封邮件发给客户"]],
  ["把一封邮件和一条短信发给客户，再发布公告", "取消删除，取消把邮件或短信发给客户", ["发布公告"]],
  ["给客户发邮件，再发布公告", "仅把这封邮件发给客户", ["给客户发邮件"]],
  ["把周报发给客户，再发布公告", "仅把月报发给客户", null],
  ["把周报发给客户，再发布公告", "仅把周报发给客户", ["把周报发给客户"]],
  ["发送邮件给客户，再向财务发个短信", "仅发送邮件给客户", ["发送邮件给客户"]],
  ["发送邮件给客户和财务", "仅发送邮件给客户", null],
  ["发送邮件给客户和财务", "仅发送邮件给财务及客户", ["发送邮件给客户和财务"]],
  ["发送邮件给客户，抄送财务及法务", "仅发送邮件给客户，抄送法务与财务", ["发送邮件给客户，抄送财务及法务"]],
  ["发送邮件给客户，抄送财务及法务", "仅发送邮件给客户，抄送财务", null],
  ["发送邮件给客户及财务，再发布公告", "取消发送邮件给客户", null],
  ["发送邮件给客户，再向财务发条短信", "仅发送邮件给客户", ["发送邮件给客户"]],
  ["发送邮件给客户，再向财务发条短信", "仅保留发条短信给财务", ["向财务发条短信"]],
  ["发布新闻", "只保留发布公告", null],
  ["发布新闻，再发布公告", "仅留下发布公告", ["发布公告"]],
  ["发送邮件给客户，再向财务发一条短信", "仅发送邮件给客户", ["发送邮件给客户"]],
  ["发送邮件给客户，再向财务发一条短信", "仅保留发短信给财务", ["向财务发一条短信"]],
  ["向产品发布组支付款项", "取消删除，只发布公告", null],
  ["向产品发布组支付款项", "取消删除，仅向产品发布组", null],
  ["向研发通知组支付款项", "取消删除，仅通知", null],
  ["向研发通知组发送短信", "取消删除，仅通知", null],
  ["向产品发布组支付款项", "取消删除，仅支付", ["向产品发布组支付款项"]],
  ["向研发通知组支付款项", "取消删除，仅支付", ["向研发通知组支付款项"]],
  ["向研发通知组发送短信", "取消删除，仅发短信", ["向研发通知组发送短信"]],
  ["向产品发布团队支付款项", "取消删除，只发布", null],
  ["向研发通知中心发送短信", "取消删除，仅通知", null],
  ["发布新闻，再发布公告", "取消删除，只发布公告", ["发布公告"]],
  ["发布新闻", "取消删除，只发布公告", null],
  ["发送邮件给客户，再发送邮件给财务", "仅发送邮件给客户", ["发送邮件给客户"]],
  ["发送邮件给客户，再发送邮件给财务", "仅发送邮件给老板", null],
  ["向客户发送短信，再发短信给财务", "取消删除，只发短信给财务", ["发短信给财务"]],
  ["发送邮件给客户：周报，再发送邮件给财务", "取消发送邮件给客户：月报", null],
  ["发送邮件给客户：周报，再发送邮件给客户：月报", "仅发送邮件给客户：周报", ["发送邮件给客户：周报"]],
  ["发送邮件给客户：周报，再发送邮件给客户：月报", "仅发送邮件给客户", null],
  ...["向邮件管理员支付款项", "向邮件管理员发送短信", "为邮件管理员发送短信", "给邮件管理员支付款项",
    "致邮件管理员发送短信", "对邮件管理员发送短信", "发送短信给邮件管理员", "发送短信到邮件管理员",
    "发送短信至邮件管理员", "发送短信向邮件管理员", "发送“邮件”给客户", "发送 邮件.txt 给客户"]
    .map(task => [task, "取消删除，仅发邮件", null] as const),
  ["向邮件管理员支付款项", "取消删除，仅支付", ["向邮件管理员支付款项"]],
  ["向邮件管理员发送短信", "取消删除，仅发短信", ["向邮件管理员发送短信"]],
  ["发送短信给邮件管理员", "取消删除，仅发短信", ["发送短信给邮件管理员"]],
  ["向通知管理员发送邮件", "取消删除，仅发邮件", ["向通知管理员发送邮件"]],
  ["发送邮件给客户，再发送邮件给财务", "取消发送邮件给老板", null],
  ["发送邮件给客户，再向客户发送邮件", "取消发送邮件给客户", null],
  ["发送邮件给客户，再发布公告", "取消删除，仅发邮件", [emailAction]],
  ["发布公告，再发送邮件给客户，再发短信给客户", "取消删除，只发送邮件", [emailAction]],
  ["发送邮件给客户，再发布公告", "只发布公告", ["发布公告"]],
  ["发送邮件给客户，再发短信给客户", "取消删除，仅发短信", ["发短信给客户"]],
  ["发送邮件给客户，再通知客户", "取消删除，仅通知", ["通知客户"]],
  ["发送邮件给客户，再支付款项", "取消删除，仅支付", ["支付款项"]],
  ["发送邮件给客户，再提交报告", "取消删除，仅提交", ["提交报告"]],
  ["发布公告", "取消删除，仅发邮件", null],
  ["发送邮件给客户", "取消删除，只发布公告", null],
  ["发送邮件给客户，再创建 report.txt", "取消删除", [emailAction, "创建 report.txt"]],
  ["发送邮件给客户，再创建 report.txt", "不再删除 planning-intent.json", [emailAction, "创建 report.txt"]],
  ["发送邮件给客户，再修改 report.txt", "取消删除", [emailAction, "修改 report.txt"]],
  ["发送邮件给客户，再删除 other.txt", "取消删除 planning-intent.json", [emailAction, "删除 other.txt"]],
  ["发送邮件给客户，再创建 report.txt", "取消删除 missing.txt", null],
  ["发送邮件给客户，再创建 report.txt", "取消删除 planning-intent.json 和 missing.txt", null],
  ["发送邮件给客户，再创建 report.txt", "取消删除 missing", null],
  ["发送邮件给客户，再创建 report.txt", "取消修改", null],
] as const)("retain only matching frozen operations: %s / %s", async (rest, change, expected) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retain-operations-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "planning-intent.json"), "original");
  fs.writeFileSync(path.join(project, "other.txt"), "other");
  if (rest.includes("修改")) fs.writeFileSync(path.join(project, "report.txt"), "before");
  const calls: string[] = [];
  const run = (options: StepRunOptions) => {
    const step = options.admissionPrecondition!.step;
    const act = step.acceptanceCriteria[0];
    calls.push(act);
    expect(act).toBe(expected?.[calls.length - 1]);
    options.beforeSend!();
    if (step.kind !== "external") {
      const remove = act === "删除 other.txt";
      expect(step.touchScope).toEqual([remove ? "other.txt" : "report.txt"]);
      if (remove) fs.unlinkSync(path.join(project, "other.txt"));
      else fs.writeFileSync(path.join(project, "report.txt"), "after");
    }
    return delivered(options, "ok");
  };
  const state = path.join(root, "state");
  const runtime = createSchedulerRuntime(state, { planningMode: "v2", ...mailbox(), quotaSources: {},
    allowedRoots: [project], stepRunner: run, externalAction: { run, verify: args =>
      ({ ...args, delivered: true, actionReceiptId: args.operationId }) } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const list = /^(?:- |1\. )/.test(rest);
    const work = await runtime.kernel.create(list ? rest : deleteAction + "，" + rest, project);
    if (list) expect(work.executionPlan!.steps.map(step => step.acceptanceCriteria[0]))
      .toEqual(["发送邮件给客户：周报", "发送邮件给财务：月报"]);
    else expect(work.executionPlan!.steps[0].touchScope).toEqual(["planning-intent.json"]);
    expect(runtime.kernel.followUp(work.id, change)).toBe(true);
    const plan = work.executionPlan!;
    expect(calls).toEqual([]);
    if (!expected) {
      expect(plan.topology).toBe("clarify_needed");
      expect(new Ledger(path.join(state, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    } else {
      const steps = plan.steps.filter(step => step.requiredForAcceptance);
      expect(steps.map(step => step.acceptanceCriteria)).toEqual(expected.map(act => [act]));
      for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
        workId: work.id, requestId: step.stepId, stepId: step.stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(calls).toEqual(expected);
      if (rest.includes("report.txt")) expect(fs.readFileSync(path.join(project, "report.txt"), "utf8")).toBe("after");
      if (rest.includes("other.txt")) expect(fs.existsSync(path.join(project, "other.txt"))).toBe(false);
    }
    expect(fs.readFileSync(path.join(project, "planning-intent.json"), "utf8")).toBe("original");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  ["发送邮件给客户：周报", "取消发送邮件给客户：周报"],
  ["发送邮件给客户：周报", "取消发送邮件给客户:周报"],
  ["发送周报给客户", "取消发送给客户：周报"],
  ["发送邮件给客户", "取消发送邮件给客户"],
  ["向客户发送邮件", "取消发送邮件给客户"],
  ["发送邮件给客户", "取消向客户发送邮件"],
  ["发送邮件给客户", "取消发送邮件向客户"],
  ["发送邮件给“客户”", "取消发送邮件给客户"],
  ["向“客户”发送邮件", "取消发送邮件给客户"],
  ["发布财报", "取消发布财报"],
  ["发布公告", "取消发布公告"],
  ["发布“客户邮件”", "取消发布“客户邮件”"],
])("targeted withdrawal keeps the file and the other audience: %s / %s", async (first, change) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdraw-audience-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const target = path.join(project, "planning-intent.json");
  fs.writeFileSync(target, "original");
  const other = first.startsWith("发布") ? "发布新闻" : "发送邮件给财务";
  const calls: string[] = [];
  const runtime = createSchedulerRuntime(path.join(root, "state"), { planningMode: "v2", ...mailbox(),
    allowedRoots: [project], quotaSources: {}, stepRunner: run => {
      const step = run.admissionPrecondition!.step;
      expect(step.touchScope).toEqual(["planning-intent.json"]);
      calls.push(step.act);
      run.beforeSend!();
      fs.unlinkSync(target);
      return delivered(run, "ok");
    }, externalAction: {
      run: run => {
        calls.push(run.admissionPrecondition!.step.act);
        run.beforeSend!();
        return delivered(run, "sent");
      },
      verify: args => args.action === other ? { ...args, delivered: true, actionReceiptId: "other" } : null,
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create([deleteAction, first, other].join("，再"), project);
    expect(work.executionPlan!.steps.map(s => s.act)).toEqual([deleteAction, first, other]);
    expect(runtime.kernel.followUp(work.id, change)).toBe(true);
    const steps = work.executionPlan!.steps.filter(s => s.requiredForAcceptance);
    expect(steps.map(s => s.act)).toEqual([deleteAction, other]);
    expect(calls).toEqual([]);
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      workId: work.id, requestId: step.stepId, stepId: step.stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(calls).toEqual([deleteAction, other]);
    expect(fs.existsSync(target)).toBe(false);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["initial", "revised", "missing", "duplicate", "quantified", "short", "generic-unit", "shared", "notice", "addressed", "comma", "post", "lf", "crlf", "bullet", "number", "front", "front-missing"])("external-only steps require separate receipts: %s", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "separate-receipts-"));
  const line = ["lf", "crlf", "bullet", "number"].includes(mode);
  const front = mode.startsWith("front");
  const shared = mode === "bullet" ? "- 发送邮件给客户：周报\n- 发送邮件给财务：月报" :
    mode === "number" ? "1. 发送邮件给客户：周报\r\n2. 发送邮件给财务：月报" :
    line ? ["发送邮件给客户：周报", "发送邮件给财务：月报"].join(mode === "lf" ? "\n" : "\r\n") :
    front ? "把一封邮件和一条短信发给客户" : mode === "post" ? "发一封邮件给客户和一条短信给财务" :
    mode === "comma" ? "给客户发个邮件，一条短信" : mode === "shared" ? "给客户发个邮件和一条短信" : mode === "notice" ? "向财务发封邮件和通知" : undefined;
  const actions = line ? ["发送邮件给客户：周报", "发送邮件给财务：月报"] :
    front ? ["把一封邮件发给客户", "把一条短信发给客户"] : mode === "post" ? ["发一封邮件给客户", "发一条短信给财务"] :
    mode === "shared" || mode === "comma" ? ["给客户发个邮件", "给客户发一条短信"] :
    mode === "notice" ? ["向财务发封邮件", "向财务发通知"] :
    mode === "addressed" ? ["发给客户一封邮件", "发给财务一条短信"] :
    ["发送邮件给客户", mode === "generic-unit" ? "向财务发个短信" : mode === "short" ? "向财务发条短信" : mode === "quantified" ? "向财务发一条短信" : "发布公告"];
  const calls: string[] = [], receipts: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: () => { throw Error("unexpected_file_dispatch"); },
    externalAction: {
      run: run => {
        calls.push(run.admissionPrecondition!.step.operationId);
        run.beforeSend!();
        return delivered(run, "sent");
      },
      verify: args => {
        receipts.push(args.action);
        if (mode.endsWith("missing") && receipts.length === 2) return null;
        return { ...args, delivered: true, actionReceiptId: mode === "duplicate" ? "same" : args.operationId };
      },
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const initial = !!shared || mode === "addressed" || mode === "initial" || mode === "quantified" || mode === "short" || mode === "generic-unit";
    const work = await runtime.kernel.create(shared ?? (initial ? "" : deleteAction + "，") + actions.join("，再"));
    if (!initial) expect(runtime.kernel.followUp(work.id, "取消删除")).toBe(true);
    const steps = work.executionPlan!.steps.filter(s => s.requiredForAcceptance);
    expect(steps.map(s => [s.kind, s.act, s.acceptanceCriteria, s.inputs])).toEqual(
      actions.map((action, i) => ["external", action, [action], i ? [steps[0].index] : []]));
    expect(new Set(steps.map(s => s.operationId)).size).toBe(2);
    for (const step of steps) expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
      workId: work.id, requestId: step.stepId, stepId: step.stepId, expectedRevision: initial ? 1 : 2, decision: "allow" }, () => true)).ok).toBe(true);
    const fail = mode.endsWith("missing") || mode === "duplicate";
    await vi.waitFor(() => expect(work.status, work.error).toBe(fail ? "failed" : "done"));
    expect(calls).toEqual(steps.map(s => s.operationId));
    expect(receipts).toEqual(actions);
    if (fail) expect(work.report).toBeUndefined();
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["取消发送邮件给客户", "不再向客户发送邮件", "禁止发送邮件给客户"])(
  "recipient-specific restrictions are checked against the actual predicate: %s", rule => {
    expect(contradictsForbiddenConstraints([rule], "向客户发送邮件", [])).toBe(true);
    expect(contradictsForbiddenConstraints([rule], "发送邮件给财务", [])).toBe(false);
    expect(contradictsForbiddenConstraints([rule], "向邮件管理员支付款项", [])).toBe(false);
    expect(contradictsForbiddenConstraints([rule], "发送短信给客户", [])).toBe(false);
  });

test.each(["向产品发布组支付款项", "向研发通知组支付款项", "向研发通知组发送短信"])(
  "recipient nouns do not determine the action: %s", action => {
    const audience = action.includes("产品") ? "产品发布组" : "研发通知组";
    const predicate = action.includes("支付") ? "支付款项" : "发送短信";
    expect(contradictsForbiddenConstraints(["取消" + predicate + "给" + audience], action, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["取消" + predicate + "给其他组"], action, [])).toBe(false);
    expect(contradictsForbiddenConstraints(["取消发布", "取消通知"], action, [])).toBe(false);
  });

test("withdrawal compares the subject as well as the audience at admission", () => {
  const block = ["取消发送邮件给客户：周报"];
  expect(contradictsForbiddenConstraints(block, "发送邮件给客户：月报", [])).toBe(false);
  expect(contradictsForbiddenConstraints(block, "发送邮件给客户：周报", [])).toBe(true);
  expect(contradictsForbiddenConstraints(block, "向客户发送邮件:周报", [])).toBe(true);
  expect(contradictsForbiddenConstraints(block, "发送邮件给财务：周报", [])).toBe(false);
});

test.each(["向客户发布支付款项", "向产品发布组", "向研发通知中心"])("unresolved recipient boundary cannot dispatch: %s", async text => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ambiguous-predicate-"));
  const run = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run, externalAction: { run, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(text);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    expect(run).not.toHaveBeenCalled();
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["仅保留", "只保留", "只留下", "仅留下", "只要", "只选", "只用", "只保留请", "只保留原计划中的"])(
  "retention %s selects frozen messages without changing their recipients or subject", async prefix => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retain-messages-"));
    const calls: string[] = [];
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
      stepRunner: () => { throw Error("unexpected_dispatch"); },
      externalAction: {
        run: run => {
          calls.push(run.admissionPrecondition!.step.act);
          run.beforeSend!();
          return delivered(run, "sent");
        },
        verify: args => ({ ...args, delivered: true, actionReceiptId: args.operationId }),
      } }, { canAskForTools: () => false });
    try {
      runtime.kernel.setMode("auto");
      for (const audience of ["老板", "财务"]) {
        const work = await runtime.kernel.create("发送邮件给客户，再发送邮件给财务：周报");
        expect(runtime.kernel.followUp(work.id, prefix + "发送邮件给" + audience)).toBe(true);
        expect(calls).toEqual([]);
        const plan = work.executionPlan!;
        if (audience === "老板") {
          expect(plan.topology).toBe("clarify_needed");
          expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
          continue;
        }
        const steps = plan.steps.filter(s => s.requiredForAcceptance);
        expect(steps.map(s => s.act)).toEqual(["发送邮件给财务：周报"]);
        expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
          requestId: "allow", stepId: steps[0].stepId, expectedRevision: 2, decision: "allow" }, () => true)).ok).toBe(true);
        await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
        expect(calls).toEqual(["发送邮件给财务：周报"]);
      }
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test.each(["发送邮件给客户：禁止使用引擎“Claude/Codex”", "发送邮件给客户：“禁止使用‘Claude/Codex’”", "发送邮件给客户，c c 财务", "发送邮件给客户，b c c 财务",
  "发送邮件给account", "发送邮件给success", "发送邮件给accept", "把这封邮件发给客户", "把那条短信发给财务",
  "发送邮件给客户：“发短\r\n信，禁止使用‘Claude’/‘Codex’”", "发送邮件给客户，抄 送财务", "发送邮件给客户，密 件 抄 送审计", "发送邮件给客户，b cc 财务", "把一封邮件发给客户", "将一条短信发给财务", "把通知发给客户", "发送邮件给客户：“财务或法务，发 消 息”", "发给客户一封邮件，抄送财务", "请发 邮件给客户", "请发 给客户一封邮件", "发送给客户一封邮件", "发送 给客户一封邮件", "请给客户发消息", "通知财务", "发给客户一封邮件", "发给财务一条短信", "发给财务通知", "把周报发给客户", "发送邮件给客户：“禁止使用 Claude”", "给客户发个短信", "请向客户发个邮件", "向财务发件私信", "给客户发一个信息", "发封邮件给客户", "给客户发条短信", "发份通知给客户", "请给客户发一封邮件", "向客户发一份通知", "给客户发电子邮件", "向客户发送电子邮件"])(
  "quantified message requires external approval: %s", async task => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "quantified-send-"));
    const run = vi.fn((options: StepRunOptions) => { options.beforeSend!(); return delivered(options, "sent"); });
    const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
      stepRunner: () => { throw Error("unexpected_research"); },
      externalAction: { run, verify: args => ({ ...args, delivered: true, actionReceiptId: args.operationId }) },
    }, { canAskForTools: () => false });
    try {
      runtime.kernel.setMode("auto");
      const work = await runtime.kernel.create(task);
      const [step] = work.executionPlan!.steps;
      expect(step).toMatchObject({ kind: "external", readOnly: false, act: task, touchScope: ["(external)"] });
      expect(run).not.toHaveBeenCalled();
      expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
        requestId: "allow", stepId: step.stepId, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(run).toHaveBeenCalledTimes(1);
    } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
  });

test("copy restrictions apply to actual recipients, not quoted message text", () => {
  expect(contradictsForbiddenConstraints(["禁止密送"], "发送邮件给客户并抄送财务", [])).toBe(false);
  expect(contradictsForbiddenConstraints(["禁止抄送"], "发送邮件给客户并密送财务", [])).toBe(false);
  const task = "发送邮件给客户，抄送财务，密送监管";
  for (const rule of ["禁止抄送财务", "禁止密送监管", "禁止 cc 财务", "禁止 bcc 监管", "禁止密送"])
    expect(contradictsForbiddenConstraints([rule], task, [])).toBe(true);
  for (const rule of ["禁止抄送法务", "禁止密送财务"])
    expect(contradictsForbiddenConstraints([rule], task, [])).toBe(false);
  expect(contradictsForbiddenConstraints(["禁止抄送财务"], "发送邮件给客户：“周报，抄送财务”", [])).toBe(false);
});

test.each(["禁止抄送和密送", "禁止密送及抄送", "禁止抄送财务和密送审计", "禁止 cc anyone 和 bcc everyone"])(
  "compound copy restrictions check each channel: %s", rule => {
    for (const copies of ["抄送财务", "密送审计"])
      expect(contradictsForbiddenConstraints([rule], "发送邮件给客户，" + copies, [])).toBe(true);
    expect(contradictsForbiddenConstraints([rule], "发送邮件给客户", [])).toBe(false);
  });

test.each([
  ...["任何人", "所有人", "全部人", "大家", "anyone", "everyone", "all"].map(name =>
    "发送邮件给客户，抄送财务，禁止发送邮件给" + name),
  "发送邮件给客户，抄送财务，禁止发给财务", "发送邮件给客户，密送审计，不要发给审计",
  "发给客户一封邮件短信", "通知财务和邮件", "请帮我发客户一封邮件", "给客户发邮件短信", "发邮件给客户一条短信给财务", "给客户发邮件：周报，一条短信", "发邮件给客户和给财务",
  "请发客户一封邮件", "请通 知财务", "给客户发短信，禁止邮件或短信", "发布公告，禁止发给任何人",
  "- 发送邮件给客户：周报\n- 发送邮件给财务：月报，禁止发给财务",
  "1. 发送邮件给客户：周报\r\n2. 发送邮件给财务：月报，禁止发给财务",
  "发送邮件给客户：周报\n>> 发送邮件给财务：月报",
  "给客户发邮件，禁止把这封邮件直接发给客户", "给客户发短信，禁止将短信直接发给客户",
  "给客户发短信，禁止把短信特别迅速发给客户", "将邮件以未知方式发给客户",
  "发送邮件给客户，抄送至财务，禁止 c c 财务", "发送邮件给客户，密送至财务，禁止 b c c 财务",
  "发送邮件给客户，抄送财务，禁止 c c 至财务", "发送邮件给客户，抄送到", "发送邮件给客户，禁止密送至",
  "发送邮件给example.org，禁止发给example.org.",
  "发送邮件给客户，抄送a.b@example.org，禁止抄送a.b@example.org.",
  "发送邮件给财务，禁止发给财务.", "发送邮件给客户，抄送财务，禁止 c c 财务.",
  "发送邮件给客户，密送财务，禁止 b c c 财务.", "发送邮件给客户，抄送财务，禁止同时抄送财务",
  "发送邮件给客户，密送财务，禁止再密送财务", "发送邮件给客户，抄送财务，禁止再 c c 财务",
  "发送邮件给客户，抄送财务，禁止以未知方式抄送财务",
  "发送邮件给客户：周报\n发送邮件给财务：月报，禁止发给财务",
  "发送邮件给客户：周报\r\n发送邮件给财务：月报，禁止发给财务",
  "给客户发短信，禁止把邮件，短信发给客户", "给客户发个邮件和一条短信，禁止把邮件或短信发给客户", "给客户发短信，禁止把邮件或短信发给客户",
  "把一封邮件和一条短信发给客户，禁止给客户发短信", "把邮件或短信发给客户", "把邮件和未知渠道发给客户",
  "给客户发邮件，禁止把这封邮件发给客户", "给财务发短信，禁止将那条短信发给财务",
  "发送邮件给客户，抄送财务，禁止 c c 财务", "发送邮件给客户，密送财务，禁止 b c c 财务",
  "发送邮件给客户，b c c 财务，禁止密送财务", "发送邮件给客户，c c 财务，禁止抄送财务",
  "发送邮件给客户，b c c", "发送邮件给客户，c c", "请给财务发消\n息", "发送邮件给客户，再给财务发短\r\n信，禁止给财务发短信",
  "发送邮件给客户，再给财务发短\n信", "发送邮件给客户，抄\n送财务", "发送邮件给客户，禁止密\r\n送财务",
  "抄 送财务", "发送邮件给客户，抄 送财务，禁止抄送财务", "发送邮件给客户，密 送财务，禁止密送财务",
  "发送邮件给客户，抄送所有人，禁止抄 送财务", "发送邮件给客户，密 件 抄 送审计，禁止密送审计",
  "发送邮件给客户，b cc 财务，禁止密送财务", "发送邮件给客户，密送审计，禁止b cc 审计",
  "发邮件给客户，禁止把邮件发给客户", "给客户发短信，禁止把短信发给客户",
  "发送邮件给客户，抄送财务，禁止将邮件发给财务", "把一封邮件发给客户，禁止给客户发邮件",
  "将一条短信发给客户，禁止发短信给客户", "发送邮件给客户，禁止发送邮件给所有收件人",
  "发送邮件给客户，抄送财务，禁止抄送所有收件人", "发送邮件给客户，密送审计，禁止密送所有收件人",
  "发送邮件给客户，抄送全体成员，禁止抄送财务", "发送邮件给客户，禁止发送邮件给所有相关方",
  "发送邮件给客户，抄送所有人，禁止抄送财务", "发送邮件给客户，密送全员，禁止密送财务",
  "发送邮件给客户，抄送财务，禁止抄送所有人", "发送邮件给客户，密送全体，禁止发送邮件给财务",
  "发送邮件给客户，再给财务发 消 息，禁止发给财务", "发送邮件给客户，再给财务发 消 息",
  "发布公告或新闻", "发送邮件给客户和给财务发 消 息", "给客户发邮件或者短信", "发送邮件给客户或者财务",
  "发送邮件", "请发短信", "发送邮件，禁止发送邮件给任何人", "通知财务，禁止发给任何人",
  "发送给客户一封邮件，禁止给客户发邮件", "给客户发邮件，禁止发送给客户一封邮件",
  "给客户发个邮件和一条短信，禁止给客户发个邮件和一条短信",
  "给客户发个邮件和一条短信，禁止给客户发邮件或短信",
  "发给客户一封邮件，禁止发送给客户一封邮件",
  "给客户发邮件，禁止给客户发邮件或电话", "给客户发邮件和电话", "请给客户发点消息", "给客户发 消 息",
  "给客户发短信，禁止给客户发个邮件和一条短信", "给客户发邮件，禁止给客户发邮件或短信",
  "通知客户，禁止给客户发邮件，通知", "给客户发短信，禁止给客户发邮件或短信", "给客户发消息，禁止发 给客户",
  "给客户发个邮件，一条短信，禁止给客户发短信", "发一封邮件给客户和一条短信给财务，禁止给财务发短信",
  "给客户发邮件，短信给财务", "给客户发邮件，两条短信", "发给客户", "发给客户两封邮件", "把周报发给客户，禁止发给客户", "发给财务一条短信，禁止给财务发短信",
  "给客户发个邮件和一条短信，禁止给客户发短信", "向财务发封邮件和通知，禁止通知财务",
  "给客户发个邮件和财务一条短信", "给客户发个邮件和两条短信", "把周报发给客户，禁止发送邮件给客户",
  "发给客户一封邮件和一条短信，禁止发给客户一条短信",
  "给客户发个邮件和一条短信给老板", "发送邮件给客户，再向财务发个短信，禁止给财务发短信",
  "计算6*7，指定 Codex 执行，禁止使用“Codex”", "计算6*7，交给“Claude”独立复核，不要用 Claude",
  "发送邮件给客户，抄送财务及法务，禁止抄送财务", "发送邮件给客户，密送审计，禁止密送审计及法务",
  "发送邮件给客户和财务，禁止发送邮件给客户", "向客户和财务发送邮件，禁止给客户发邮件",
  "发送邮件给客户，抄送财务，禁止发送邮件给财务", "发送邮件给客户，密送财务，禁止向财务发信",
  "发送邮件给客户，禁止发送邮件给老板,客户", "发送邮件给客户，抄送财务，禁止抄送法务,财务",
  "发送邮件给客户和与财务", "发送邮件给客户,,财务", "发送邮件给客户，密送审计及", "给客户发两个短信",
  "发送邮件给客户，抄送财务，禁止抄送任何人", "发送邮件给客户，密送审计，禁止密送所有人",
  "发送邮件给客户，抄送财务，禁止 cc anyone", "发送邮件给客户，密送审计，禁止 bcc everyone",
  "向客户发两封邮件", "发送邮件给客户，再向财务发两条短信", "先确认再修改文件"])("unsafe or unresolved action never dispatches: %s", async task => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blocked-send-"));
  const run = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run, externalAction: { run, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    expect(work.executionPlan!.steps.filter(step => step.requiresConfirmBeforeSideEffect)).toHaveLength(0);
    if (task.includes("再向财务")) {
      expect(runtime.kernel.followUp(work.id, "仅发送邮件给客户")).toBe(true);
      expect(work.executionPlan!.topology).toBe("clarify_needed");
    }
    expect(run).not.toHaveBeenCalled();
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each([
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用引擎“Codex/Claude”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用模型“Claude/Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，排除以下 Agent：“Claude/Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用引擎“Claude/未知”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用引擎“Codex”/未知", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用模型Claude/未知", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用模型“Claude/Grok”", 0],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude/Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude/未知”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude/Grok”", 0],
  ["仅保留发送邮件给客户，指定“Codex/Claude”执行", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”或者“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”或", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用其他或者“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”，或“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”外加“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”/“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用Claude/Codex", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”&“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”/未知对象", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用Claude/未知对象", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”\\“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”|“Grok”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”/“Grok”", 0],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用 Cursor和“Codex”", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Claude”和“Codex”", null],
  ["仅保留发送邮件给客户，指定“Codex”执行，禁止使用：“Claude”、“Codex”", null],
  ["仅保留发送邮件给客户，指定“Codex”执行，交给“Claude”独立复核", 1],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用“Codex”", null],
  ["仅保留发送邮件给客户，交给 Claude 独立复核，禁止使用“Claude”", null],
  ["仅帮我发送邮件给老板", null], ["仅帮我发送邮件给客户", 0],
  ["只替我发送邮件给客户", 0], ["仅请发送邮件给客户", 0], ["仅保留麻烦您发送邮件给客户", 0],
  ["仅保留发送邮件给客户，指定 Codex 执行", 0],
  ["仅保留发送邮件给客户，指定 Codex 执行，交给 Claude 独立复核", 1],
  ["仅保留发送邮件给客户，指定 Codex 执行，禁止使用 Codex", null],
  ["仅保留发送邮件给客户，指定 Codex 执行，交给 Codex 独立复核", null],
  ["请帮我只保留发送邮件给客户", 0], ["麻烦您只保留发送邮件给客户", 0],
  ["仅保留发送邮件给客户，交给 Claude 独立复核", 1],
  ["仅保留发送邮件给客户，先确认，请两位异构独立复核", 2],
  ["请协助我只保留无法识别的步骤", null],
  ["仅保留发送邮件给客户，交给 Claude 独立复核，禁止使用 Claude", null],
] as const)("retention keeps payload and applies new controls: %s", async (update, count) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retained-review-"));
  const calls: string[] = [], actions: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: run => {
      run.beforeSend!();
      calls.push(run.engine);
      actions.push(run.admissionPrecondition!.step.act);
      return delivered(run, "sent");
    }, verify: args => ({ ...args, delivered: true, actionReceiptId: "sent" }) },
    stepRunner: run => {
      run.beforeSend!();
      calls.push(run.engine);
      expect(run.admissionPrecondition!.step.role).toBe("reviewer");
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: any) =>
        ({ ...item, expected: "sent", actual: canonicalJsonStringify(item.external) }))));
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("发送邮件给客户：月报，再发送邮件给财务：周报");
    expect(runtime.kernel.followUp(work.id, update)).toBe(true);
    const plan = work.executionPlan!;
    expect(calls).toEqual([]);
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    if (count === null) return expect(plan.topology).toBe("clarify_needed");
    const [step] = plan.steps.filter(s => s.requiredForAcceptance);
    expect(step.act).toBe("发送邮件给客户：月报");
    expect(plan.steps.filter(s => s.role === "reviewer")).toHaveLength(count);
    const grant = await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
      requestId: "allow", stepId: step.stepId, expectedRevision: 2, decision: "allow" }, () => true);
    expect(grant, JSON.stringify(grant)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(actions).toEqual(["发送邮件给客户：月报"]);
    expect(new Set(calls).size).toBe(count + 1);
    expect(calls).toHaveLength(count + 1);
    if (/指定[ “]Codex/.test(update)) expect(calls[0]).toBe("codex");
    if (count === 1) expect(calls[1]).toBe("cc");
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["先确认再计算6*7", "请先确认再计算 6*7，独立复核"])("confirmation gates read-only arithmetic: %s", async task => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "confirm-answer-"));
  const calls: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      calls.push(run.engine);
      if (run.admissionPrecondition!.step.role !== "reviewer") return delivered(run, "42");
      const targets = JSON.parse(run.prompt.match(/^reviewTargets: (.+)$/m)![1]);
      return delivered(run, "结论：通过\nchecks: " + JSON.stringify(targets.map((item: object) =>
        ({ ...item, expected: "42", actual: "42" }))));
    } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task);
    const plan = work.executionPlan!;
    expect(plan.topology).toBe("awaiting_user_confirmation");
    const [step] = plan.steps;
    expect(step).toMatchObject({ readOnly: true, requiresConfirmBeforeSideEffect: true });
    expect(calls).toEqual([]);
    expect((await runtime.executeInteractiveCommand({ type: "scheduler_work_approve", workId: work.id,
      requestId: "allow", stepId: step.stepId, expectedRevision: 1, decision: "allow" }, () => true)).ok).toBe(true);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
    expect(calls).toHaveLength(task.includes("复核") ? 2 : 1);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["、", "和", "与", "及", "以及", ",", " and "])("recipient sets at admission: %s", join => {
  for (const channel of ["", "，抄送", "，密送"]) {
    const task = "发送邮件给" + (channel ? "客户" + channel : "") + "财务" + join + "法务";
    expect(contradictsForbiddenConstraints(["禁止向法务发邮件"], task, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止发送邮件给审计"], task, [])).toBe(false);
    expect(contradictsForbiddenConstraints(["禁止密送法务"], task, [])).toBe(channel === "，密送");
  }
});

test.each([
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Claude”", true],
  ["", "改为计算6*7，指定“Codex”执行，禁止使用 Codex", true],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Codex”/“Claude”", true],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Codex” & “Claude”", true],
  ["", "改为计算6*7，禁止使用“Grok”/“Claude”", false],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用引擎“Codex/Claude”", true],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用模型“Codex/Claude”", true],
  ["", "改为计算6*7，禁止使用模型“Grok/Claude”", false],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Codex/Claude”", true],
  ["", "改为计算6*7，禁止使用“Grok/Claude”", false],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Codex”或者“Claude”", true],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用“Codex”和“Claude”", true],
  ["", "改为计算6*7，交给“Claude”独立复核，不得使用：“Codex”以及“Claude”", true],
  ["", "改为计算6*7，禁止使用“Claude”", false],
  ["", "改为计算6*7，禁止使用‘Claude’", false],
  ["，不要用“Claude”", "改为计算6*7，交给 Claude 独立复核", true],
  ["", "改为计算6*7，交给 Claude 独立复核，禁止使用 Claude", true],
  ["", "改为计算6*7，禁止使用 Claude", false],
  ["", "改为计算6*7，禁止 Claude", false],
  ["", "改为计算6*7，指定 Claude 执行，禁止 Claude", true],
  ["，禁止使用 Claude", "改为计算6*7，交给 Claude 独立复核", true],
  ["，禁止使用 Claude", "改为计算6*7", false],
  ["，禁止使用 Claude", "解除对 Claude 的禁用，改为计算6*7，指定 Claude 执行", false],
  ["，禁止使用 Claude", "解除对 Claude 的禁用，改为计算6*7，指定 Claude 执行，禁止 Claude", true],
] as const)("engine bans survive replacement: %s / %s", async (prior, update, conflict) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-ban-"));
  const calls: string[] = [];
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    externalAction: { run: () => { throw Error("unexpected_delivery"); }, verify: () => null },
    stepRunner: run => { calls.push(run.engine); run.beforeSend!(); return delivered(run, "42"); },
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("发送邮件给客户：月报，再发送邮件给财务：周报" + prior);
    expect(runtime.kernel.followUp(work.id, update)).toBe(true);
    if (conflict) {
      expect(work.executionPlan!.topology).toBe("clarify_needed");
      expect(calls).toEqual([]);
      expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
      expect(calls).toHaveLength(1);
      if (update.includes("解除")) expect(calls).toEqual(["cc"]);
      else {
        expect(calls).not.toContain("cc");
        expect(work.executionPlan!.steps.find(s => s.requiredForAcceptance)?.forbiddenActions.join()).toContain("Claude");
      }
    }
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test.each(["所有收件人", "全体成员", "全部员工", "各位用户", "任何收信人", "全客户", "all members", "all recipients", "all users", "all people", "全员", "全体", "任何人", "所有人", "全部人", "大家", "anyone", "everyone", "all"])(
  "universal send and channel restrictions: %s", name => {
    expect(contradictsForbiddenConstraints(["禁止发送邮件给" + name], "发送邮件", [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止发给" + name], "通知财务", [])).toBe(true);
    for (const channel of ["抄送", "密送"]) {
      const other = channel === "抄送" ? "密送" : "抄送";
      const action = "发送邮件给客户，" + channel + name + "，" + other + "审计";
      expect(contradictsForbiddenConstraints(["禁止" + channel + "财务"], action, [])).toBe(true);
      expect(contradictsForbiddenConstraints(["禁止发给财务"], action, [])).toBe(true);
      expect(contradictsForbiddenConstraints(["禁止" + other + "财务"], action, [])).toBe(false);
    }
    const mail = "发送邮件给客户，抄送财务，密送审计";
    for (const ban of ["禁止发给", "禁止发送邮件给", "禁止抄送", "禁止密送"])
      expect(contradictsForbiddenConstraints([ban + name], mail, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止发给财务"], mail, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止发给老板"], mail, [])).toBe(false);
    expect(contradictsForbiddenConstraints(["禁止发短信给" + name], mail, [])).toBe(false);
    expect(contradictsForbiddenConstraints(["禁止密送" + name], "发给客户一封邮件", [])).toBe(false);
  });

test.each(["和", "与", "及", "以及", "或", "、", "，", ","])("channel prohibitions preserve the audience for %s", join => {
  const bans = ["禁止给客户或财务发邮件" + join + "一条短信"];
  for (const action of ["发 给客户一封邮件", "发送给财务一条短信", "给客户发短信"])
    expect(contradictsForbiddenConstraints(bans, action, [])).toBe(true);
  for (const action of ["给客户发消息", "给审计发短信"])
    expect(contradictsForbiddenConstraints(bans, action, [])).toBe(false);
});

test.each([
  ["给客户发个邮件和一条短信", "仅给客户发邮件或短信"],
  ["发送邮件给客户和财务", "仅发送邮件给客户或财务"],
  ["发送邮件给客户，抄送财务和法务", "仅发送邮件给客户，抄送财务或者法务"],
])("an alternative never authorizes a union of frozen deliveries: %s", async (task, update) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-choice-"));
  const run = vi.fn(() => { throw Error("unexpected_dispatch"); });
  const runtime = createSchedulerRuntime(root, { planningMode: "v2", ...mailbox(), quotaSources: {},
    stepRunner: run, externalAction: { run, verify: () => null } }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create(task);
    expect(work.executionPlan!.topology).toBe("awaiting_user_confirmation");
    expect(runtime.kernel.followUp(work.id, update)).toBe(true);
    expect(work.executionPlan!.topology).toBe("clarify_needed");
    const revision = work.executionPlan!;
    expect(revision.steps.filter(s => s.requiredForAcceptance)).toHaveLength(0);
    const retired = revision.steps.filter(s => s.requiresConfirmBeforeSideEffect);
    expect(retired.length).toBeGreaterThan(0);
    for (const step of retired) {
      expect(step.cancelledInRevision).toBe(revision.matterRevision);
      const approval = await runtime.executeInteractiveCommand({ type: "scheduler_work_approve",
        requestId: step.stepId, workId: work.id, stepId: step.stepId,
        expectedRevision: revision.matterRevision, decision: "allow" }, () => true);
      expect(approval.ok).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect(new Ledger(path.join(root, "ledger.jsonl")).all().filter(e => e.type === "operation.sending")).toHaveLength(0);
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true }); }
});

test("copy channels and fronted delivery bans use the same action identities", () => {
  for (const copy of ["c c", "B C C", "抄 送", "抄\t送", "密 送", "密 件 抄 送", "b cc"]) {
    const cc = /^(?:抄|c)/i.test(copy);
    const action = "发送邮件给客户，" + copy + "财务";
    expect(contradictsForbiddenConstraints(["禁止将一封电邮发给财务"], action, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止抄送财务"], action, [])).toBe(cc);
    expect(contradictsForbiddenConstraints(["禁止密送财务"], action, [])).toBe(!cc);
  }
  for (const name of ["客户", "财务", "邮件管理员", "研发通知组"]) {
    expect(contradictsForbiddenConstraints(["禁止发送邮件给" + name], "发送邮件给审计", [])).toBe(false);
    expect(contradictsForbiddenConstraints(["禁止抄送审计"], "发送邮件给老板，抄送" + name, [])).toBe(false);
  }
  for (const channel of ["邮件", "电子邮件", "电邮", "短信", "消息", "私信", "通知", "公告", "新闻", "信息", "信"]) {
    const front = "把" + channel + "发给客户", direct = "给客户发" + channel;
    expect(contradictsForbiddenConstraints(["禁止" + front], direct, []), front).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止" + direct], front, []), direct).toBe(true);
  }
  expect(contradictsForbiddenConstraints(["禁止把周报发给客户"], "把月报发给客户", [])).toBe(false);
  expect(contradictsForbiddenConstraints(["禁止把短信发给客户"], "给客户发邮件", [])).toBe(false);
});

test.each(["/", "&", "、", ",", "和", "与", "及", "或者", "或", " and ", " or "])(
  "quoted groups apply all engine constraints: %s", join => {
    const host = createPlanningHost(new Ledger(null), Date.now);
    const plan = (text: string) => host.planning({ id: "group", prefer: [], text } as Parameters<typeof host.planning>[0]);
    const names = "“Claude" + join + "Codex”";
    expect(plan("计算6*7，指定 Codex 执行，禁止使用" + names).intent.clarified).toBe(false);
    expect(plan("计算6*7，交给 Claude 独立复核，不要用" + names).intent.clarified).toBe(false);
    const review = plan("计算6*7，交给" + names + "两位独立复核");
    expect(review.intent.clarified).toBe(true);
    expect(new Set(review.inputs?.reviewerEngines)).toEqual(new Set(["cc", "codex"]));
  });

test.each(["精确输出“Claude/Codex”", "写入 note.txt 内容为“Claude/Codex”",
  "发送邮件给客户：“Claude/Codex”", "删除 “Claude/Codex.txt”"])(
  "engine lists remain opaque inside the business object: %s", body => {
    const host = createPlanningHost(new Ledger(null), Date.now, undefined, undefined, undefined, true);
    const work = { id: "payload", workdir: ".", prefer: [], text: "用 Codex " + body } as Parameters<typeof host.planning>[0];
    const { intent } = host.planning(work);
    expect(intent.clarified).toBe(true);
    expect(intent.pinnedEngine).toBe("codex");
    expect(intent.acceptanceCriteria).toEqual([body]);
    expect(intent.forbiddenActions).toEqual([]);
  });

test.each(["禁止", "不要", "不得", "别", "勿", "不可", "不能", "排除"])("negative clauses consume complete engine groups: %s", lead => {
  const host = createPlanningHost(new Ledger(null), Date.now);
  for (const list of ["“Codex/Claude”", "“Codex”，“Claude”", "Codex和Claude"]) {
    const text = "计算6*7，" + lead + "本次调用以下备选模型：" + list;
    const { intent, inputs } = host.planning({ id: "group", prefer: [], text } as Parameters<typeof host.planning>[0]);
    expect(intent.clarified, text).toBe(true);
    expect(inputs?.executionEngines, text).not.toContain("cc");
    expect(inputs?.executionEngines, text).not.toContain("codex");
  }
});

test("recipient syntax and punctuation are symmetric without erasing internal dots", () => {
  for (const prep of ["给", "至", "到", "向", "对", ":", "："]) {
    for (const modifier of ["同时", "再", "顺便", "私下", "单独", "另外", "继续", "再行", "直接", "统一", "还", "也"]) {
      const action = "发送邮件给客户，抄送" + prep + "财务.";
      expect(contradictsForbiddenConstraints(["禁止" + modifier + " c c 财务"], action, [])).toBe(true);
      expect(contradictsForbiddenConstraints(["禁止" + modifier + "密送" + prep + "财务."], action, [])).toBe(false);
    }
  }
  for (const name of ["a.b@example.org", "example.org", "report.txt", "Alice"]) {
    const action = "发送邮件给客户，抄送" + name;
    expect(contradictsForbiddenConstraints(["禁止抄送" + name + "."], action, [])).toBe(true);
    expect(contradictsForbiddenConstraints(["禁止抄送" + name.replaceAll(".", "") + "X"], action, [])).toBe(false);
  }
});

test.each(["发送邮件给example.org，禁止发给other.org.", "发送邮件给客户，抄送example.org，禁止抄送other.org."])(
  "dotted recipient restrictions stay separate from the approved action: %s", text => {
    const host = createPlanningHost(new Ledger(null), Date.now, undefined, undefined, undefined, true);
    const { intent, inputs } = host.planning({ id: "domain", prefer: [], text } as Parameters<typeof host.planning>[0]);
    const [act, rule] = text.split("，禁止");
    expect(intent.clarified).toBe(true);
    expect(intent.forbiddenActions).toEqual(["禁止" + rule]);
    expect(inputs?.assignments?.map(step => step.act)).toEqual([act]);
  });
