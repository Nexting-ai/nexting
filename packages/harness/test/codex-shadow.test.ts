import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  CODEX_SHADOW_VERSION,
  checkRedLines,
  computeCodexBillingTokens,
  DispatchDecisionEngine,
  evaluateCodexShadowAdvice,
  Ledger,
  loadBenchTaskSet,
  loadRunArtifacts,
  readCodexSession,
  runBench,
  SessionSnapshotStore,
  summarizeCodexShadowRecords,
  type BenchEngineAdapter,
  type BenchTaskSet,
  type DeliveryOutcome,
  type DispatchRequest,
  type Usage,
} from "../src/index.js";

const weightedTokens = (u: Usage) => u.input + Math.round(u.cacheRead * 0.1) + Math.round(u.cacheWrite * 1.25) + u.output;

const T0 = 1_796_600_000_000;
const WS = "/work/pinclaw";
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix = "codex-shadow-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeHarness(ledgerFile?: string) {
  const clock = { now: T0 };
  const store = new SessionSnapshotStore({ now: () => clock.now });
  const deliveries: Array<Parameters<NonNullable<DispatchRequest["deliver"]>>[0]> = [];
  const deliver = (target: Parameters<NonNullable<DispatchRequest["deliver"]>>[0]): DeliveryOutcome => {
    deliveries.push(target);
    return { status: "delivered", sessionId: target.sessionId ?? "created", computerId: target.computerId ?? "mac-1" };
  };
  const makeEngine = () =>
    new DispatchDecisionEngine({
      snapshots: store,
      now: () => clock.now,
      ...(ledgerFile ? { ledger: new Ledger(ledgerFile) } : {}),
    });
  const seedCodexIdle = (
    sessionId: string,
    opts: { ctx?: number; model?: string; files?: string[]; dir?: string } = {},
  ) => {
    store.apply({
      type: "turn_started",
      sessionId,
      engine: "codex",
      computerId: "mac-1",
      workspaceDir: opts.dir ?? WS,
      model: opts.model ?? "gpt-6.2-sol",
      at: clock.now,
      humanMessage: `diagnose ${sessionId}`,
    });
    store.apply({
      type: "turn_completed",
      sessionId,
      at: clock.now,
      toolEditedFiles: opts.files ?? ["scripts/lib/bridge-eval/grader.mjs"],
      contextTokens: opts.ctx ?? 74_000,
      model: opts.model ?? "gpt-6.2-sol",
    });
  };
  return { clock, store, deliveries, deliver, makeEngine, seedCodexIdle };
}

describe("Codex shadow mode v1", () => {
  test("strict non-interference: shadow advice never alters actual routing, action, estimate, or delivery", () => {
    const h = makeHarness();
    const engine = h.makeEngine();
    h.seedCodexIdle("codex_bloated", { ctx: 200_000 });
    h.clock.now += 65 * 60_000; // cold + bloated -> shadow strongly recommends open_new

    const d = engine.decide({
      taskId: "t_shadow_1",
      prompt: "fix scripts/lib/bridge-eval/grader.mjs",
      workspaceDir: WS,
      targetFiles: ["scripts/lib/bridge-eval/grader.mjs"],
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
      deliver: h.deliver,
    });

    // Actual routing stays 100% unchanged (resume_cold on codex_bloated)
    expect(d.status).toBe("dispatched");
    expect(d.action).toBe("resume_cold");
    expect(d.selectedSession?.sessionId).toBe("codex_bloated");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]).toMatchObject({
      sessionId: "codex_bloated",
      engine: "codex",
      action: "resume_cold",
    });

    // Shadow record captures the open_new recommendation without switching
    const advice = d.record.shadowAdvice;
    expect(advice).not.toBeNull();
    expect(advice).toMatchObject({
      version: CODEX_SHADOW_VERSION,
      mode: "shadow",
      actualAction: "resume_cold",
      recommendedAction: "open_new",
      wouldSwitch: true,
      safeForAutoSwitch: true,
      guardrail: null,
      boundaryTier: "v4_whitelist",
      inMeasuredContextBand: false,
      model: "gpt-6.2-sol",
      modelVerified: true,
      contextTokens: 200_000,
      idleMs: 65 * 60_000,
    });
    expect(advice!.estimatedBudgetSavingsPct).toBeGreaterThan(50);
    expect(advice!.estimatedBillingSavingsPct).toBeGreaterThan(45);
  });

  test("verified 60m boundary: 20m and 40m at ~73k keep resume, 60m crosses >=10% budget threshold", () => {
    const h = makeHarness();
    const engine = h.makeEngine();

    for (const [idleMin, expectSwitch, expectGuardrail, expectTier] of [
      [20, false, null, "none"],
      [40, false, "below_min_savings", "none"],
      [60, true, null, "verified_60m"],
    ] as const) {
      const sid = `codex_${idleMin}m`;
      h.clock.now = T0;
      h.seedCodexIdle(sid, { ctx: 73_200, dir: `${WS}/${sid}` });
      h.clock.now += idleMin * 60_000;
      const d = engine.decide({
        taskId: `t_${idleMin}`,
        prompt: "fix invariant regression",
        workspaceDir: `${WS}/${sid}`,
        engine: "codex",
        expectedFollowupSteps: 5,
        contextHandoff: { reliability: "self_contained" },
      });
      expect(d.selectedSession?.sessionId).toBe(sid);
      expect(d.record.shadowAdvice?.wouldSwitch).toBe(expectSwitch);
      expect(d.record.shadowAdvice?.guardrail).toBe(expectGuardrail);
      expect(d.record.shadowAdvice?.boundaryTier).toBe(expectTier);
      expect(d.record.shadowAdvice?.inMeasuredContextBand).toBe(true);
      if (idleMin === 60) {
        expect(d.record.shadowAdvice?.recommendedAction).toBe("open_new");
        expect(d.record.shadowAdvice?.estimatedBudgetSavingsPct).toBeGreaterThanOrEqual(10);
      }
    }
  });

  test.each([
    {
      contextTokens: 85_000,
      action: "open_new",
      boundaryTier: "verified_60m",
      guardrail: null,
      inMeasuredContextBand: true,
    },
    {
      contextTokens: 100_000,
      action: "resume_hot", // The session snapshot TTL includes exactly 60 minutes.
      boundaryTier: "cost_model_only",
      guardrail: "outside_verified_boundary",
      inMeasuredContextBand: false,
    },
  ])("codex_smart_v1 routes $contextTokens tokens after 60m as $action", ({
    contextTokens,
    action,
    boundaryTier,
    guardrail,
    inMeasuredContextBand,
  }) => {
    const h = makeHarness();
    const engine = new DispatchDecisionEngine({
      snapshots: h.store,
      codexRoutingPolicy: "codex_smart_v1",
      now: () => h.clock.now,
    });
    h.seedCodexIdle("codex_60m", { ctx: contextTokens });
    h.clock.now += 60 * 60_000;

    const decision = engine.decide({
      taskId: "t_measured_60m",
      prompt: "fix invariant regression",
      workspaceDir: WS,
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
    });

    expect(decision.action).toBe(action);
    expect(decision.record.shadowAdvice).toMatchObject({
      boundaryTier,
      guardrail,
      inMeasuredContextBand,
      safeForAutoSwitch: inMeasuredContextBand,
      costModelPreferredAction: "open_new",
    });
  });

  test("guardrails: explicit user targetSessionId and unreliable context handoff always default to resume", () => {
    const h = makeHarness();
    const engine = h.makeEngine();
    h.seedCodexIdle("codex_pinned", { ctx: 180_000 });
    h.clock.now += 120 * 60_000;

    // 1. User pinned targetSessionId -> preserved, guardrail recorded
    const pinned = engine.decide({
      taskId: "t_pin",
      prompt: "continue on pinned session",
      workspaceDir: WS,
      targetSessionId: "codex_pinned",
      contextHandoff: { reliability: "self_contained" },
    });
    expect(pinned.record.shadowAdvice?.wouldSwitch).toBe(false);
    expect(pinned.record.shadowAdvice?.guardrail).toBe("explicit_target_session");
    expect(pinned.record.shadowAdvice?.recommendedAction).toBe("resume_cold");
    expect(pinned.record.shadowAdvice?.costModelPreferredAction).toBe("open_new");

    // Advance session activity so auto-dispatch can re-select it without hold
    h.store.apply({ type: "turn_started", sessionId: "codex_pinned", at: ++h.clock.now });
    h.store.apply({ type: "turn_completed", sessionId: "codex_pinned", at: ++h.clock.now, contextTokens: 110_067 });
    h.clock.now += 48 * 3_600_000;

    // 2. Unreliable handoff (Task-04 tacit constraints without verified brief) -> blocked
    const unreliable = engine.decide({
      taskId: "t_tacit",
      prompt: "implement the agreed rules from earlier discussion",
      workspaceDir: WS,
      engine: "codex",
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "unreliable" },
    });
    expect(unreliable.record.shadowAdvice?.wouldSwitch).toBe(false);
    expect(unreliable.record.shadowAdvice?.guardrail).toBe("unreliable_handoff");
    expect(unreliable.record.shadowAdvice?.recommendedAction).toBe("resume_cold");
  });

  test("verified brief pricing: hot turn-end / cheap mini recommend open_new_with_brief, cold frontier on-demand is rejected", () => {
    const h = makeHarness();
    h.seedCodexIdle("codex_t4", { ctx: 110_067 });
    h.clock.now += 48 * 3_600_000;
    const card = h.store.get("codex_t4")!;

    const hotPreCache = evaluateCodexShadowAdvice({
      session: card,
      actualAction: "resume_cold",
      now: h.clock.now,
      explicitTargetSession: false,
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    const cheapMini = evaluateCodexShadowAdvice({
      session: card,
      actualAction: "resume_cold",
      now: h.clock.now,
      explicitTargetSession: false,
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "verified_brief", briefSource: "cheap_mini" },
    });
    const coldOnDemand = evaluateCodexShadowAdvice({
      session: card,
      actualAction: "resume_cold",
      now: h.clock.now,
      explicitTargetSession: false,
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "verified_brief", briefSource: "cold_frontier_on_demand" },
    });

    expect(hotPreCache.recommendedAction).toBe("open_new_with_brief");
    expect(hotPreCache.wouldSwitch).toBe(true);
    expect(hotPreCache.estimatedBriefGenerationBudgetTokens).toBeLessThan(15_000);

    expect(cheapMini.recommendedAction).toBe("open_new_with_brief");
    expect(cheapMini.wouldSwitch).toBe(true);

    expect(coldOnDemand.estimatedBriefGenerationBudgetTokens).toBeGreaterThan(95_000);
    expect(coldOnDemand.wouldSwitch).toBe(false);
    expect(coldOnDemand.guardrail).toBe("brief_generation_too_expensive");
    expect(coldOnDemand.recommendedAction).toBe("resume_cold");
  });

  test("Claude / non-Codex sessions stay excluded (shadowAdvice === null) and large-K physics stays monotonic", () => {
    const h = makeHarness();
    const engine = h.makeEngine();
    h.store.apply({
      type: "turn_started",
      sessionId: "cc_1",
      engine: "cc",
      computerId: "mac-1",
      workspaceDir: WS,
      at: h.clock.now,
      humanMessage: "claude work",
    });
    h.store.apply({ type: "turn_completed", sessionId: "cc_1", at: h.clock.now, contextTokens: 150_000 });
    h.clock.now += 90 * 60_000;

    const ccDecision = engine.decide({ taskId: "t_cc", prompt: "fix bug", workspaceDir: WS, engine: "cc" });
    expect(ccDecision.record.shadowAdvice).toBeNull();

    // Symmetry check: C=100k at K=60 and C=200k at K=100 never flip back to resume_hot
    h.seedCodexIdle("codex_sym", { ctx: 200_000, dir: `${WS}/sym` });
    const card200 = h.store.get("codex_sym")!;
    const k100 = evaluateCodexShadowAdvice({
      session: card200,
      actualAction: "resume_hot",
      now: h.clock.now + 10_000,
      explicitTargetSession: false,
      expectedFollowupSteps: 100,
      contextHandoff: { reliability: "self_contained" },
    });
    expect(k100.wouldSwitch).toBe(true);
    expect(k100.estimatedBudgetSavingsTokens).toBeGreaterThan(1_000_000);
  });

  test("durable outcome, rework, billing reconciliation, and shadow summary survive Ledger restart", () => {
    const ledgerFile = path.join(tmpDir(), "dispatch.jsonl");
    const h = makeHarness(ledgerFile);
    const engine = h.makeEngine();

    // Case 1: wouldSwitch=true (60m idle, C=74k), actually resumed and passed
    h.seedCodexIdle("codex_a", { ctx: 74_000, dir: `${WS}/a` });
    h.clock.now += 60 * 60_000;
    const d1 = engine.decide({
      dispatchId: "dsp_shadow_a",
      taskId: "t_a",
      prompt: "fix bug a",
      workspaceDir: `${WS}/a`,
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
    });
    const usageA = { input: 65_000, cacheRead: 120_000, cacheWrite: 0, output: 1_500 };
    const r1 = engine.recordOutcome(d1.record.dispatchId, {
      accepted: true,
      actual: usageA,
    });
    expect(r1?.actualTokens).toBe(65_000 + 12_000 + 1_500);
    expect(r1?.actualBillingTokens).toBe(computeCodexBillingTokens(usageA));
    expect(r1?.outcome).toMatchObject({
      accepted: true,
      reworkRequired: false,
      reworkTokens: 0,
      totalTokensWithRework: 78_500,
    });

    // Case 2: keepResume (10m idle, C=50k), failed first attempt and needed rework
    h.clock.now = T0;
    h.seedCodexIdle("codex_b", { ctx: 50_000, dir: `${WS}/b` });
    h.clock.now += 10 * 60_000;
    const d2 = engine.decide({
      dispatchId: "dsp_shadow_b",
      taskId: "t_b",
      prompt: "fix bug b",
      workspaceDir: `${WS}/b`,
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
    });
    engine.reconcileTokens(d2.record.dispatchId, { input: 10_000, cacheRead: 200_000, cacheWrite: 0, output: 1_000 });
    engine.recordOutcome(d2.record.dispatchId, {
      accepted: false,
      reworkRequired: true,
      reworkTokens: 45_000,
      reworkReason: "missed edge test",
    });

    // Restart engine from durable ledger and verify full state + summary
    const restarted = h.makeEngine();
    expect(restarted.getRecord("dsp_shadow_a")?.shadowAdvice?.wouldSwitch).toBe(true);
    expect(restarted.getRecord("dsp_shadow_a")?.outcome?.accepted).toBe(true);
    expect(restarted.getRecord("dsp_shadow_b")?.outcome).toMatchObject({
      accepted: false,
      reworkRequired: true,
      reworkTokens: 45_000,
      totalTokensWithRework: 31_000 + 45_000,
      reworkReason: "missed edge test",
    });

    const summary = restarted.summarizeCodexShadow();
    expect(summary).toEqual(summarizeCodexShadowRecords(restarted.listRecords()));
    expect(summary.totalCodexShadowRecords).toBe(2);
    expect(summary.wouldSwitchCount).toBe(1);
    expect(summary.safeForAutoSwitchCount).toBe(1);
    expect(summary.overall.acceptedCount).toBe(1);
    expect(summary.overall.reworkCount).toBe(1);
    expect(summary.overall.acceptanceRatePct).toBe(50);
    expect(summary.overall.reworkRatePct).toBe(50);
    expect(summary.wouldSwitchCohort.budgetTokensPerAcceptedTask).toBe(78_500);
    expect(summary.byBoundaryTier.verified_60m).toBe(1);
  });

  test("native Codex rollout reader populates model onto SessionCard for shadow advice", async () => {
    const dir = tmpDir("codex-native-");
    const rolloutPath = path.join(dir, "rollout-2026-12-07T09-00-00-019b0000-0000-7000-8000-000000000001.jsonl");
    const lines = [
      JSON.stringify({ timestamp: "2026-12-07T09:00:00.000Z", type: "session_meta", payload: { id: "019b0000-0000-7000-8000-000000000001", cwd: WS } }),
      JSON.stringify({ timestamp: "2026-12-07T09:00:01.000Z", type: "turn_context", payload: { cwd: WS, model: "gpt-6.2-sol" } }),
      JSON.stringify({ timestamp: "2026-12-07T09:00:01.100Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn_1", turn_attribution: { turn_trigger: "exec" } } }),
      JSON.stringify({ timestamp: "2026-12-07T09:00:01.200Z", type: "event_msg", payload: { type: "user_message", message: "inspect bridge eval" } }),
      JSON.stringify({ timestamp: "2026-12-07T09:00:10.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 74_500, cached_input_tokens: 12_000, output_tokens: 400 } } } }),
      JSON.stringify({ timestamp: "2026-12-07T09:00:12.000Z", type: "event_msg", payload: { type: "task_complete" } }),
    ];
    fs.writeFileSync(rolloutPath, `${lines.join("\n")}\n`, "utf8");

    const read = await readCodexSession(rolloutPath, { computerId: "mac-1" });
    expect(read.model).toBe("gpt-6.2-sol");
    const now = Date.parse("2026-12-07T10:05:00.000Z"); // 65m after last activity
    const store = new SessionSnapshotStore({ now: () => now });
    store.register({ ...read.seed, ...(read.model ? { model: read.model } : {}) }, read.firstAt);
    for (const ev of read.events) store.apply(ev);
    const card = store.get(read.seed.sessionId);
    expect(card?.model).toBe("gpt-6.2-sol");
    expect(card?.contextTokens).toBe(74_500);

    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => now });
    const decision = engine.decide({
      taskId: "t_native",
      prompt: "fix regression",
      workspaceDir: WS,
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
    });
    expect(decision.record.shadowAdvice?.model).toBe("gpt-6.2-sol");
    expect(decision.record.shadowAdvice?.modelVerified).toBe(true);
    expect(decision.record.shadowAdvice?.wouldSwitch).toBe(true);
    expect(decision.record.shadowAdvice?.boundaryTier).toBe("verified_60m");
  });

  test("codex_smart_v1 actively switches safe bloated/60m Codex candidates to open_new while honoring guardrails", () => {
    const h = makeHarness();
    const smartEngine = new DispatchDecisionEngine({
      snapshots: h.store,
      codexRoutingPolicy: "codex_smart_v1",
      now: () => h.clock.now,
    });

    // 1. Small hot session (C=40k) stays on resume_hot
    h.seedCodexIdle("codex_small", { ctx: 40_000, dir: `${WS}/small` });
    h.clock.now += 60_000;
    const dSmall = smartEngine.decide({
      taskId: "t_small",
      prompt: "small follow-up",
      workspaceDir: `${WS}/small`,
      engine: "codex",
      expectedFollowupSteps: 3,
      contextHandoff: { reliability: "self_contained" },
    });
    expect(dSmall.action).toBe("resume_hot");
    expect(dSmall.record.selectedSessionId).toBe("codex_small");
    expect(dSmall.record.shadowAdvice?.mode).toBe("shadow");
    expect(dSmall.record.shadowAdvice?.safeForAutoSwitch).toBe(false);

    // 2. Bloated hot session (C=165k, K=6) with self_contained actively switches to open_new
    h.seedCodexIdle("codex_bloat", { ctx: 165_000, dir: `${WS}/bloat` });
    h.clock.now += 60_000;
    const dBloat = smartEngine.decide({
      taskId: "t_bloat",
      prompt: "self-contained multi-step feature",
      workspaceDir: `${WS}/bloat`,
      engine: "codex",
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "self_contained" },
    });
    expect(dBloat.action).toBe("open_new");
    expect(dBloat.record.selectedSessionId).toBeNull();
    expect(dBloat.record.shadowAdvice?.mode).toBe("active");
    expect(dBloat.record.shadowAdvice?.actualAction).toBe("open_new");
    expect(dBloat.record.shadowAdvice?.recommendedAction).toBe("open_new");
    expect(dBloat.record.shadowAdvice?.safeForAutoSwitch).toBe(true);

    // 3. Same bloated session with unreliable handoff MUST NOT switch
    const dUnrel = smartEngine.decide({
      taskId: "t_unrel",
      prompt: "follow agreed tacit conventions",
      workspaceDir: `${WS}/bloat`,
      engine: "codex",
      expectedFollowupSteps: 6,
      contextHandoff: { reliability: "unreliable" },
    });
    expect(dUnrel.action).toBe("resume_hot");
    expect(dUnrel.record.selectedSessionId).toBe("codex_bloat");
    expect(dUnrel.record.shadowAdvice?.guardrail).toBe("unreliable_handoff");
    expect(dUnrel.record.shadowAdvice?.safeForAutoSwitch).toBe(false);
  });

  test("bench runner wires shadow/smart policies, turn-end auto-brief, vendor reconciliation, and fixture schemas", async () => {
    const fixtureDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures/bench-tasks");
    const v2 = loadBenchTaskSet(path.join(fixtureDir, "session-routing-v2.json"));
    expect(v2.set.tasks.map(t => t.id)).toEqual([
      "R01_hot_setup",
      "R02_hot_small",
      "R03_bloat_setup",
      "R04_bloated_hot",
      "R05_tacit_setup",
      "R06_tacit_unreliable",
      "R07_tacit_auto_brief",
    ]);
    const cold60 = loadBenchTaskSet(path.join(fixtureDir, "session-routing-cold-60m.json"));
    expect(cold60.set.tasks[1]?.naturalWaitMs).toBe(3_600_000);

    // End-to-end bench run with a deterministic Codex mock adapter testing bloated switch + turn-end auto-brief
    const miniSet: BenchTaskSet = {
      name: "mini-routing-test",
      tasks: [
        {
          id: "B1_bloat_setup",
          category: "fresh_new",
          engine: "codex",
          prompt: "audit codebase",
          workspaceDir: "/bench/b",
          maxTokens: 500_000,
        },
        {
          id: "B2_bloat_followup",
          category: "continuation",
          engine: "codex",
          prompt: "implement helper",
          workspaceDir: "/bench/b",
          maxTokens: 500_000,
          expectedFollowupSteps: 6,
          contextHandoff: { reliability: "self_contained" },
        },
        {
          id: "B3_tacit_setup",
          category: "fresh_new",
          engine: "codex",
          prompt: "lock tacit rule X",
          workspaceDir: "/bench/t",
          maxTokens: 200_000,
          generateTurnEndBrief: true,
        },
        {
          id: "B4_tacit_auto_brief",
          category: "fresh_new",
          engine: "codex",
          prompt: "implement tacit rule X",
          workspaceDir: "/bench/t-brief",
          maxTokens: 200_000,
          autoBriefFromTaskId: "B3_tacit_setup",
          contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
        },
      ],
    };

    const makeMockCodexAdapter = () => {
      let seq = 0;
      const promptsSeen = new Map<string, string>();
      const adapter: BenchEngineAdapter = {
        name: "mock-codex",
        engines: ["codex"],
        computerId: "test-mac",
        createsNativeSessions: false,
        deliver(target) {
          return { status: "delivered", sessionId: target.sessionId ?? `mock-cdx-${++seq}`, computerId: "test-mac" };
        },
        async execute({ mode, task, action, decoratedPrompt }) {
          promptsSeen.set(`${mode}:${task.id}`, decoratedPrompt);
          if (task.id === "B1_bloat_setup") {
            const usage = { input: 165_000, cacheRead: 20_000, cacheWrite: 0, output: 1_000 };
            return { outcome: "success", model: "gpt-6.2-sol", contextTokens: 165_000, usage, vendorTokens: weightedTokens(usage) };
          }
          if (task.id === "B2_bloat_followup") {
            const usage = action === "resume_hot"
              ? { input: 12_000, cacheRead: 990_000, cacheWrite: 0, output: 1_500 } // bloated hot read-tax!
              : { input: 36_000, cacheRead: 120_000, cacheWrite: 0, output: 1_500 }; // clean fresh switch!
            return { outcome: "success", model: "gpt-6.2-sol", contextTokens: action === "resume_hot" ? 175_000 : 42_000, usage, vendorTokens: weightedTokens(usage) };
          }
          const usage = { input: 18_000, cacheRead: 10_000, cacheWrite: 0, output: 500 };
          return { outcome: "success", model: "gpt-6.2-sol", contextTokens: 25_000, usage, vendorTokens: weightedTokens(usage) };
        },
        async generateTurnEndBrief() {
          const usage = { input: 400, cacheRead: 25_000, cacheWrite: 0, output: 150 };
          return { briefText: "- Rule X: exact format [CDX]", usage, vendorTokens: weightedTokens(usage) };
        },
      };
      return { adapter, promptsSeen };
    };

    const shadowMock = makeMockCodexAdapter();
    const shadowRes = await runBench({
      set: miniSet,
      taskSetFile: "mini.json",
      taskSetSha256: "0".repeat(64),
      adapter: shadowMock.adapter,
      outDir: path.join(tmpDir("bench-shadow-"), "out"),
      approve: true,
      testRegistryPath: null,
      routingPolicy: "shadow",
    });
    expect(shadowRes.executed).toBe(true);
    if (!shadowRes.executed) throw new Error("unreachable");
    const shadowNext = shadowRes.score.modes.find(m => m.mode === "next")!;
    const shadowB2 = shadowNext.tasks.find(t => t.taskId === "B2_bloat_followup")!;
    const shadowB3 = shadowNext.tasks.find(t => t.taskId === "B3_tacit_setup")!;
    const shadowB4 = shadowNext.tasks.find(t => t.taskId === "B4_tacit_auto_brief")!;
    expect(shadowB2.action).toBe("resume_hot");
    expect(shadowB2.shadowAdvice?.wouldSwitch).toBe(true);
    expect(shadowB2.shadowAdvice?.safeForAutoSwitch).toBe(true);
    expect(shadowB3.briefGenerationTokens).toBe(400 + 2_500 + 150);
    expect(shadowB4.inheritedBriefGenerationTokens).toBe(400 + 2_500 + 150);
    expect(shadowMock.promptsSeen.get("next:B4_tacit_auto_brief")).toContain("[Auto-generated handoff brief from prior session]");
    expect(shadowMock.promptsSeen.get("fresh:B4_tacit_auto_brief")).not.toContain("[Auto-generated handoff brief from prior session]");
    expect(shadowNext.codexShadow?.wouldSwitchCount).toBe(1);
    expect(shadowNext.redLineViolations).toBe(0);
    expect(shadowNext.redLineUnchecked).toBe(0);
    expect(checkRedLines(loadRunArtifacts(shadowNext.runDir)).every(r => r.violations.length === 0 && r.unchecked.length === 0)).toBe(true);

    const smartMock = makeMockCodexAdapter();
    const smartRes = await runBench({
      set: miniSet,
      taskSetFile: "mini.json",
      taskSetSha256: "0".repeat(64),
      adapter: smartMock.adapter,
      outDir: path.join(tmpDir("bench-smart-"), "out"),
      approve: true,
      testRegistryPath: null,
      routingPolicy: "codex_smart_v1",
    });
    expect(smartRes.executed).toBe(true);
    if (!smartRes.executed) throw new Error("unreachable");
    const smartNext = smartRes.score.modes.find(m => m.mode === "next")!;
    const smartB2 = smartNext.tasks.find(t => t.taskId === "B2_bloat_followup")!;
    expect(smartB2.action).toBe("open_new");
    expect(smartB2.shadowAdvice?.mode).toBe("active");
    expect(smartB2.tokens).toBeLessThan(shadowB2.tokens);
    expect(smartNext.redLineViolations).toBe(0);
    expect(smartNext.redLineUnchecked).toBe(0);

    // Regression: deliver callback mutating turn_started must NOT zero out pre-dispatch idleMs on 60m cold resumes
    const clock = { now: T0 };
    const coldStore = new SessionSnapshotStore({ now: () => clock.now });
    coldStore.register({ sessionId: "cdx_cold60", engine: "codex", computerId: "mac-1", workspaceDir: `${WS}/cold60`, model: "gpt-6.2-sol" }, T0);
    coldStore.apply({ type: "turn_started", sessionId: "cdx_cold60", engine: "codex", computerId: "mac-1", workspaceDir: `${WS}/cold60`, at: T0 });
    coldStore.apply({ type: "turn_completed", sessionId: "cdx_cold60", contextTokens: 74_000, model: "gpt-6.2-sol", at: T0 + 5_000 });
    clock.now = T0 + 5_000 + 60 * 60_000;
    const coldEngine = new DispatchDecisionEngine({ snapshots: coldStore, now: () => clock.now });
    const coldDecision = await coldEngine.decideAsync({
      taskId: "t_cold60_deliver",
      prompt: "self-contained fix after 60m",
      workspaceDir: `${WS}/cold60`,
      engine: "codex",
      contextHandoff: { reliability: "self_contained" },
      deliver: async target => {
        coldStore.apply({ type: "turn_started", sessionId: target.sessionId!, engine: "codex", computerId: "mac-1", workspaceDir: `${WS}/cold60`, at: clock.now });
        return { status: "delivered", sessionId: target.sessionId!, computerId: "mac-1" };
      },
    });
    expect(coldDecision.record.shadowAdvice?.idleMs).toBe(60 * 60_000);
    expect(coldDecision.record.shadowAdvice?.boundaryTier).toBe("verified_60m");
    expect(coldDecision.record.shadowAdvice?.safeForAutoSwitch).toBe(true);

    // Regression: codex_smart_v1 active override emits accurate cost/bloat reason (never "no matching folder")
    for (const locale of ["zh", "en"] as const) {
      const ovStore = new SessionSnapshotStore({ now: () => clock.now });
      ovStore.register({ sessionId: "cdx_cold60_ov", engine: "codex", computerId: "mac-1", workspaceDir: `${WS}/cold60`, model: "gpt-6.2-sol" }, T0);
      ovStore.apply({ type: "turn_started", sessionId: "cdx_cold60_ov", engine: "codex", computerId: "mac-1", workspaceDir: `${WS}/cold60`, at: T0 });
      ovStore.apply({ type: "turn_completed", sessionId: "cdx_cold60_ov", contextTokens: 74_000, model: "gpt-6.2-sol", at: T0 + 5_000 });
      const smartEngine = new DispatchDecisionEngine({ snapshots: ovStore, now: () => clock.now, codexRoutingPolicy: "codex_smart_v1", reasonLocale: locale });
      const overrideDecision = smartEngine.decide({
        taskId: `t_override_reason_${locale}`,
        prompt: "self-contained fix after 60m",
        workspaceDir: `${WS}/cold60`,
        engine: "codex",
        contextHandoff: { reliability: "self_contained" },
      });
      expect(overrideDecision.action).toBe("open_new");
      expect(overrideDecision.reason).toContain("cdx_cold60_ov");
      expect(overrideDecision.reason).toContain("verified_60m");
      if (locale === "zh") {
        expect(overrideDecision.reason).not.toContain("没有匹配这个文件夹的会话");
      } else {
        expect(overrideDecision.reason).not.toContain("no existing session matches this folder");
      }
    }
  });
});
