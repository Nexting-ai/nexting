import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  DEFAULT_CACHE_TTL_MS, DispatchDecisionEngine, estimateDispatchCost, filterHumanMessage,
  isSyntheticSession, Ledger, MAX_DISPATCH_CANDIDATES, SessionSnapshotStore, TaskBudgetController, type QuotaSnapshot,
} from "../src/index.js";

const T0 = 1_780_000_000_000, tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

test("snapshot store tracks event-driven lifecycles, plain/multi-repo folders, noise filtering, recoverable close, cache TTL, and turn guards", () => {
  let now = T0;
  const store = new SessionSnapshotStore({ cacheTtlMs: DEFAULT_CACHE_TTL_MS, now: () => now });
  expect(store.register({ sessionId: "s_plain", engine: "codex", computerId: "mac-1", workspaceDir: "/work/plain-notes/" }, now)?.workspaceDir).toBe("/work/plain-notes");
  store.register({
    sessionId: "s_git", engine: "cc", computerId: "mac-1", workspaceDir: "/work/multi-repo/service-a",
    gitContext: { repoRoot: "/work/multi-repo/service-a", branch: "feat/auth", worktree: "/work/wt/auth" }, workItemId: "wi_42",
  }, now);
  expect(isSyntheticSession({ sessionId: "__synthetic__probe", workspaceDir: "/work/app" })).toBe(true);
  expect(store.register({ sessionId: "test-harness-1", engine: "cc", computerId: "mac-1", workspaceDir: "/work/app" }, now)).toBeNull();
  expect(store.apply({ type: "turn_started", sessionId: "s_syn2", engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", synthetic: true })).toBeNull();

  for (const noisy of [
    "<skill name=\"review\">banner</skill>", "[Skill: lint-check] autoloaded",
    "![screenshot](/var/folders/cap.png)", "[Image: pasted clipboard]",
    "<SYSTEM_MESSAGE>hook fired</SYSTEM_MESSAGE>", "[System notification] build finished", "[synthetic-test] warmup turn",
  ]) expect(filterHumanMessage(noisy)).toBeNull();
  expect(filterHumanMessage("  Fix token   reconciliation in   ledger.ts  ")).toBe("Fix token reconciliation in ledger.ts");

  store.apply({ type: "turn_started", sessionId: "s_git", turnId: "t1", at: now, humanMessage: "Implement auth token validator", contextTokens: 12_000 });
  expect(store.get("s_git")).toMatchObject({ lifecycle: "working", activeTurnId: "t1" });
  store.apply({ type: "turn_started", sessionId: "s_git", turnId: "t2", at: now + 1_000, humanMessage: "[System] background hook" });
  expect(store.get("s_git")?.lastHumanMessage).toBe("Implement auth token validator");

  // A completion must identify the active turn.
  store.apply({ type: "turn_completed", sessionId: "s_git", turnId: "t1", at: now + 1_500 });
  store.apply({ type: "waiting_user", sessionId: "s_git", turnId: "t2", at: now + 500 });
  expect(store.get("s_git")).toMatchObject({ lifecycle: "working", activeTurnId: "t2" });
  store.apply({ type: "waiting_user", sessionId: "s_git", turnId: "t2", at: now + 2_000 });
  expect(store.get("s_git")?.lifecycle).toBe("waiting_user");

  now += 10_000;
  store.apply({
    type: "turn_completed", sessionId: "s_git", turnId: "t2", at: now,
    toolEditedFiles: ["src/auth.ts", "src/token.ts"], shellTouchedFiles: ["src/token.ts", "scripts/migrate.sh"],
    linkedPullRequests: ["https://github.com/example/repo/pull/7"], contextTokens: 24_000,
  });
  const idle = store.get("s_git")!;
  expect([idle.lifecycle, idle.activeTurnId, idle.cacheState, idle.touchedFiles, idle.linkedPullRequests]).toEqual([
    "idle_open", undefined, "hot", ["src/auth.ts", "src/token.ts", "scripts/migrate.sh"], ["https://github.com/example/repo/pull/7"],
  ]);

  store.apply({ type: "window_closed", sessionId: "s_git", at: now + 5_000 });
  expect(store.get("s_git")).toMatchObject({ lifecycle: "closed_recoverable", cacheState: "hot", contextTokens: 24_000, workItemId: "wi_42" });
  now += DEFAULT_CACHE_TTL_MS + 1;
  expect(store.get("s_git")?.cacheState).toBe("cold");
  expect(() => store.apply({ type: "turn_started", sessionId: "s_git", at: now + 10_000, contextTokens: Number.NaN })).toThrow(RangeError);

  store.get("s_git")!.touchedFiles.push("mutated.ts");
  expect(store.get("s_git")!.touchedFiles).not.toContain("mutated.ts");
  store.apply({ type: "archived", sessionId: "s_plain", at: now });
  expect([store.list().map(c => c.sessionId), store.list({ includeArchived: true }).map(c => c.sessionId).sort()]).toEqual([["s_git"], ["s_git", "s_plain"]]);
});

test("dispatch engine handles BigInt IDs, re-entrant/throwing deliver, fresh post-turn drain costs, and no silent fallback", () => {
  let now = T0, cursorReady = false, ccReady = true, deliveries = 0;
  const store = new SessionSnapshotStore({ now: () => now });
  const budget = new TaskBudgetController({ defaultMaxTokens: 50_000, now: () => now });
  const engine = new DispatchDecisionEngine({ snapshots: store, budget, isEngineReady: id => (id === "cursor" ? cursorReady : id === "cc" ? ccReady : true), now: () => now });

  for (let i = 1; i <= 7; i++) {
    const id = `s_${i}`;
    store.apply({
      type: "turn_started", sessionId: id, engine: "cc", computerId: "mac-1", workspaceDir: "/work/monorepo",
      at: now, humanMessage: i === 1 ? "Touch auth validation module 1" : `Touch module ${i} auth`,
    });
    store.apply({ type: "turn_completed", sessionId: id, at: now, toolEditedFiles: [`src/mod${i}.ts`, ...(i <= 2 ? ["src/auth.ts"] : [])], contextTokens: 20_000 });
  }
  expect(estimateDispatchCost("resume_hot", 20_000, "Update src/auth.ts").estimatedTokens)
    .toBeLessThan(estimateDispatchCost("resume_cold", 20_000, "Update src/auth.ts").estimatedTokens);
  expect(() => estimateDispatchCost("open_new", -1, "bad")).toThrow(RangeError);
  expect(() => estimateDispatchCost("open_new", 0, "bad", { promptTokens: Number.NaN })).toThrow(RangeError);

  // Re-entrant decide(dsp_1) inside deliver observes reserved delivery_uncertain without double-delivering.
  let reentrantStatus = "";
  const immediate = engine.decide({
    dispatchId: "dsp_1", taskId: "t_1", prompt: "Update src/auth.ts validation", workspaceDir: "/work/monorepo", targetFiles: ["src/auth.ts"],
    deliver: () => {
      deliveries += 1;
      reentrantStatus = engine.decide({ dispatchId: "dsp_1", taskId: "t_1", prompt: "Update src/auth.ts validation", workspaceDir: "/work/monorepo" }).status;
      return { status: "delivered", sessionId: "s_1", computerId: "mac-1" };
    },
  });
  const duplicateCall = engine.decide({
    dispatchId: "dsp_1", taskId: "t_1", prompt: "Update src/auth.ts validation", workspaceDir: "/work/monorepo",
    deliver: () => { deliveries += 1; return { status: "delivered", sessionId: "s_1", computerId: "mac-1" }; },
  });
  expect([deliveries, reentrantStatus, duplicateCall.record, immediate.candidates.length, immediate.status, immediate.selectedSession?.sessionId]).toEqual([
    1, "delivery_uncertain", immediate.record, MAX_DISPATCH_CANDIDATES, "dispatched", "s_1",
  ]);
  expect([immediate.decoratedPrompt.startsWith(immediate.record.provenanceBanner), Object.isFrozen(immediate.record), immediate.reason.endsWith(".")]).toEqual([true, true, true]);
  expect(immediate.reason.slice(0, -1)).not.toMatch(/[.!?]\s/);

  const reconciled = engine.reconcileTokens("dsp_1", { input: 500, cacheRead: 10_000, cacheWrite: 0, output: 300 })!;
  expect([immediate.record.actualTokens, reconciled.actualTokens, Object.isFrozen(reconciled)]).toEqual([null, 1_800, true]);

  // Huge caller-supplied dsp_<MAX_SAFE_INTEGER+1> cannot break BigInt auto-ID sequence; throwing deliver settles to delivery_uncertain.
  store.apply({ type: "process_exited", sessionId: "s_1", at: now });
  let throwCount = 0;
  const thrown = engine.decide({
    dispatchId: "dsp_9007199254740992", taskId: "t_1", prompt: "Throws", workspaceDir: "/work/monorepo", targetSessionId: "s_1",
    deliver: () => { throwCount += 1; throw new Error("ECONNRESET"); },
  });
  const retryThrown = engine.decide({
    dispatchId: "dsp_9007199254740992", taskId: "t_1", prompt: "Throws", workspaceDir: "/work/monorepo", targetSessionId: "s_1",
    deliver: () => { throwCount += 1; return { status: "delivered", sessionId: "s_1", computerId: "mac-1" }; },
  });
  const autoAfterHuge = engine.decide({ taskId: "t_1", prompt: "Followup on s_1", workspaceDir: "/work/monorepo", targetSessionId: "s_1" });
  expect([throwCount, thrown.status, retryThrown.status, autoAfterHuge.record.dispatchId, autoAfterHuge.status]).toEqual([
    1, "delivery_uncertain", "delivery_uncertain", "dsp_2", "dispatched",
  ]);

  // Queueing on busy session, then growing context + expiring TTL before drain re-estimates fresh cold cost!
  store.apply({ type: "turn_started", sessionId: "s_1", at: now + 10, humanMessage: "Busy turn" });
  budget.configureTask("t_fresh_cost", 15_000);
  const qFresh = engine.decide({ taskId: "t_fresh_cost", prompt: "Queued while small", workspaceDir: "/work/monorepo", targetSessionId: "s_1" });
  const qThrow = engine.decide({ taskId: "t_1", prompt: "Queued throw", workspaceDir: "/work/monorepo", targetSessionId: "s_1" });
  const qOffline = engine.decide({ taskId: "t_1", prompt: "Queued offline", workspaceDir: "/work/monorepo", targetSessionId: "s_1" });
  expect([qFresh.status, qFresh.record.estimatedTokens < 5_000, engine.drainNextIfIdle("s_1")]).toEqual(["queued", true, null]);

  store.apply({ type: "turn_completed", sessionId: "s_1", at: now + 500, contextTokens: 25_000 });
  now += DEFAULT_CACHE_TTL_MS + 1_000;
  const drainedBudget = engine.drainNextIfIdle("s_1")!;
  const drainedThrow = engine.drainNextIfIdle("s_1", () => { throw new Error("pipe broken"); })!;
  ccReady = false;
  const drainedOffline = engine.drainNextIfIdle("s_1")!;
  ccReady = true;
  expect([
    drainedBudget.status, drainedBudget.record.action, drainedBudget.record.estimatedTokens > 25_000,
    drainedThrow.status, engine.getRecord(qThrow.record.dispatchId)?.status,
    drainedOffline.status, engine.getRecord(qOffline.record.dispatchId)?.status,
  ]).toEqual(["budget_exceeded", "resume_cold", true, "delivery_uncertain", "delivery_uncertain", "target_unavailable", "target_unavailable"]);

  expect(engine.decide({ taskId: "t_2", prompt: "Use cursor only", workspaceDir: "/work/other", engine: "cursor" }).status).toBe("target_unavailable");
  cursorReady = true;
  expect(engine.decide({ taskId: "t_2", prompt: "Run on cursor", workspaceDir: "/work/fresh", engine: "cursor", deliver: () => ({ status: "delivery_uncertain" }) }).status).toBe("delivery_uncertain");
});

test("budget controller writes ledger before mutating memory, validates quota numbers/timestamps, fences stale refreshes, and replays", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-budget-"));
  tmpDirs.push(dir);
  const ledgerFile = path.join(dir, "ledger.jsonl");
  let now = T0, failOnce = true, resolveSlow!: (snap: QuotaSnapshot) => void;
  const ledger = new Ledger(ledgerFile), origAppend = ledger.append.bind(ledger);
  const ctrl = new TaskBudgetController({ defaultMaxTokens: 10_000, ledger, now: () => now });

  expect(() => ctrl.configureTask("task_a", Number.NaN)).toThrow(RangeError);
  expect(() => ctrl.recordReceipt({ receiptId: "bad", taskId: "task_a", tokens: -5 })).toThrow(RangeError);
  ctrl.configureTask("task_a", 2_000);

  ledger.append = ((type: string, payload?: Record<string, unknown>, ts?: number) => {
    if (failOnce) { failOnce = false; throw new Error("ENOSPC"); }
    return origAppend(type, payload, ts);
  }) as typeof ledger.append;
  expect(() => ctrl.recordReceipt({ receiptId: "r_plan", taskId: "task_a", category: "scheduler", tokens: 400 })).toThrow("ENOSPC");
  expect(ctrl.taskView("task_a").totalTokens).toBe(0);
  expect(ctrl.recordReceipt({ receiptId: "r_plan", taskId: "task_a", category: "scheduler", tokens: 400 }).duplicate).toBe(false);
  expect(ctrl.recordReceipt({ receiptId: "r_plan", taskId: "task_a", category: "scheduler", tokens: 400 }).duplicate).toBe(true);

  ctrl.recordReceipt({ receiptId: "r_step1", taskId: "task_a", category: "execution", usage: { input: 900, cacheRead: 1_000, cacheWrite: 0, output: 200 } });
  ctrl.recordReceipt({ receiptId: "r_verify1", taskId: "task_a", category: "verification", tokens: 350 });
  expect(ctrl.canDispatch("task_a", 100)).toEqual({ allowed: false, reason: "budget_exceeded", remainingTokens: 50, maxTokens: 2_000, usedTokens: 1_950 });

  const slowRefresh = ctrl.refreshQuota("cc", () => new Promise<QuotaSnapshot>(r => { resolveSlow = r; }));
  now += 5_000;
  await ctrl.refreshQuota("cc", async () => ({
    engine: "cc", sourceMode: "subscription", sourceAt: now, observedAt: now,
    windows: [{ id: "five_hour", label: "5h", usedPercent: 100, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
  }));
  resolveSlow({
    engine: "cc", sourceMode: "subscription", sourceAt: T0, observedAt: T0,
    windows: [{ id: "five_hour", label: "5h", usedPercent: 20, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
  });
  await slowRefresh;
  expect([ctrl.quotaState("cc").lastValidQuota?.windows[0]?.usedPercent, ctrl.hasAvailableQuota("cc")]).toEqual([100, false]);

  // NaN sourceAt or negative usedPercent cannot poison capturedAt or overwrite lastValidQuota.
  const nanSource = ctrl.observeQuota("cc", {
    engine: "cc", sourceMode: "subscription", sourceAt: Number.NaN, observedAt: now + 1_000,
    windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
  });
  const negPct = ctrl.observeQuota("cc", {
    engine: "cc", sourceMode: "subscription", sourceAt: now + 2_000, observedAt: now + 2_000,
    windows: [{ id: "five_hour", label: "5h", usedPercent: -10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
  });
  expect([nanSource.stale, nanSource.staleReason, nanSource.capturedAt, negPct.stale, negPct.capturedAt, negPct.lastValidQuota?.windows[0]?.usedPercent]).toEqual([
    true, "invalid_quota_timestamp", T0 + 5_000, true, T0 + 5_000, 100,
  ]);

  const recovered = new TaskBudgetController({ ledger: new Ledger(ledgerFile), now: () => now });
  expect(recovered.taskView("task_a")).toMatchObject({ totalTokens: 1_950, halted: true, haltReason: "budget_exceeded" });
  expect(recovered.quotaState("cc")).toMatchObject({ capturedAt: T0 + 5_000, stale: true });
  expect(recovered.quotaState("cc").lastValidQuota?.windows[0]?.usedPercent).toBe(100);
});
