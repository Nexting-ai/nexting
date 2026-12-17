import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ALL_BENCH_MODES, canonicalSessionRefKey, createDispatchStrategyRegistryV2, decideDispatchV2,
  decideDispatchV2WithRefresh, DispatchDecisionEngine, estimateBenchRun, filterHumanMessage,
  formatProvenanceBannerV2, Ledger, loadBenchScore, loadBenchTaskSet, parseBenchTaskSet, parseDispatch,
  preflightBenchRun, resolveDispatchStateTransition, runHarnessCli, SessionSnapshotStore, SUPPORTED_DISPATCH_STATUSES_V2,
  verifyBridgeDeliveryIdentity,
  type CompleteSessionCardV2, type DispatchDecisionInputV2 as Input, type DispatchRequest, type ScopedQuotaView,
  type SessionCardV2, type SessionSnapshotPortV2,
} from "../src/index.js";
import { workspaceDirsCompatible } from "../src/relevance.js";

const now = 1_800_000_000_000, workspaceDir = "/sample/app", computerId = "local", accountScope = "team";
const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-v2-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function card(sessionId = "refunds", lastHumanMessage = "退款申请 refunds", overrides: Partial<CompleteSessionCardV2> = {}): CompleteSessionCardV2 {
  return {
    ref: { accountScope, computerId, engine: "codex", sessionId }, workspaceDir, lastHumanMessage,
    constraintsHead: [], totalConstraintsCount: 0, touchedFiles: [], mentionedFiles: [], ambiguousFiles: [], linkedPullRequests: [],
    provenance: { source: "hook_event", snapshotVersion: 1 }, readAt: now, readStatus: "fresh", turnCount: 4,
    model: "gpt-6.2-sol", contextTokens: 73_200, lastActivityAt: now - 3_600_000, idleMs: 3_600_000,
    cacheTtlMs: 3_600_000, cacheRemainingMs: 0, cacheState: "cold", lifecycle: "idle_open",
    hasReliableRuntimeLifecycle: true, ...overrides,
  };
}

function quota(overrides: Partial<ScopedQuotaView> = {}): ScopedQuotaView {
  return { accountScope, computerId, engine: "codex", readStatus: "fresh", pressureLevel: "ok",
    eligibleForAllocation: true, tightestRemainingPct: 80, resetsAtMs: null, observedAt: now, source: "native", ...overrides };
}

function input(cards: SessionCardV2[] = [card()]): Input {
  const engines = ["codex", "cc"] as const;
  return {
    userRequestId: "request", taskId: "task", operationId: "op", now, routingPolicy: "shadow",
    hostAuth: { userId: "owner", accountScope, projectKey: "app", authorizedComputerIds: [computerId, "remote"],
      authorizedEngines: engines, defaultComputerId: computerId, learningConsentMode: "local_only",
      currentAuthorizationRevision: 3, currentLearningRevocationVersion: 2 },
    snapshot: { snapshotDigest: "digest", authorizationRevision: 3, readAt: now, accountScope, cards,
      degradedSources: [], excludedTestCount: 0, modelCallsUsed: 0 },
    stepContract: { planId: "plan", matterId: "matter", matterRevision: 3, stepId: "step", operationId: "op",
      index: 0, act: "edit", kind: "code", size: "S", role: "worker", participantId: "worker", workspaceDir,
      brief: "继续退款申请 refunds", acceptanceCriteria: [], hardConstraints: [], forbiddenActions: [], touchScope: [],
      readOnly: true, clarified: true, requiresConfirmBeforeSideEffect: false, expectedAuthorizationRevision: 3,
      approvalGrant: null, excludeEngines: [], requiresPledge: false, inputs: [], requiredForAcceptance: true },
    intent: { allowEngineFallback: true }, computers: [computerId, "remote"].map(computerId => ({ computerId, online: true, deliverableEngines: engines })),
    quotas: [quota(), quota({ engine: "cc" })],
    budgetView: Object.freeze({ taskId: "task", maxTokens: 500_000, remainingTokens: 500_000,
      usedTokens: 0, reservedTokens: 0, halted: false, budgetGeneration: 1 }),
    engineCapabilities: { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: engines, supportsTurnEndBrief: () => true },
    modelCalibrations: { codex: { calibratedModels: ["gpt-6.2-sol"], minSavingsPct: 10 } },
    expectedFollowupSteps: 5, contextHandoff: { reliability: "self_contained" },
  };
}

const packet = (i: Input) => decideDispatchV2(i).packet;
const target = (i: Input) => packet(i).selectedTarget;
const pin = { pinnedSessionId: "refunds", allowEngineFallback: true };

test("03 fallback is an exact eligible session, never an invitation to score other sessions", () => {
  const i = input([card(), card("backup", "other")]);
  const intent = { status: "ready", clarified: true, allowEngineFallback: false,
    allowQueueMatchedBusy: false, eligibleSessionIds: ["backup"] } as const;
  expect(target({ ...i, intent })?.sessionId).toBe("backup");
  const conditional = { ...intent, preferences: ["refunds"], fallbackWhenBusy: "backup" };
  expect(target({ ...i, intent: conditional })).toBeNull();
  const busy = input([card("refunds", "refunds", { lifecycle: "working" }), card("backup")]);
  expect(target({ ...busy, intent: conditional })?.sessionId).toBe("backup");
  expect(packet({ ...i, intent: { ...intent, budgetCeilingTokens: 1 } }).refusal?.cause).toBe("budget_exceeded");
  for (const restriction of [{ status: "wait" as const }, { pinnedSessionId: "refunds" },
    { eligibleSessionIds: ["missing"] }, { eligibleSessionIds: ["backup", "refunds"] }]) {
    expect(target({ ...i, intent: { ...intent, ...restriction } })).toBeNull();
  }
  for (const lifecycle of ["working", "waiting_user"] as const) {
    expect(target({ ...input([card(), card("backup", "other", { lifecycle })]), intent })).toBeNull();
  }
});
const prior = (ref = card().ref): NonNullable<Input["personalPrior"]> => ({
  ownerUserId: "owner", consentMode: "local_only", policyVersion: "v1", learningRevocationVersion: 2,
  expiresAt: now + 10, accountScope, projectKey: "app", sessionBoosts: { [canonicalSessionRefKey(ref)]: 5000 },
});

test("D01 scope and grant precede ranking, strategies and budget", () => {
  const i = input();
  i.budgetView = { ...i.budgetView, halted: true };
  const fail = (overrides: Partial<Input>) => {
    const p = packet({ ...i, ...overrides });
    expect(p).toMatchObject({ decisionKind: "refuse", selectedTarget: null, candidates: [] });
    return p.refusal;
  };
  expect(fail({ snapshot: { ...i.snapshot, accountScope: null } })?.cause).toBe("unauthorized_scope");
  expect(fail({ operationId: "op-mismatch" })?.cause).toBe("unauthorized_scope");
  expect(fail({ taskId: "task-mismatch" })?.cause).toBe("unauthorized_scope");
  expect(fail({ snapshot: { ...i.snapshot, authorizationRevision: 2 } })?.cause).toBe("authorization_revision_stale");
  expect(fail({ stepContract: { ...i.stepContract, cancelledInRevision: 3 } })?.status).toBe("contract_cancelled");
  expect(fail({ stepContract: { ...i.stepContract, requiresConfirmBeforeSideEffect: true } })?.status).toBe("approval_required");
  expect(fail({})?.status).toBe("budget_exceeded");
  expect(packet({ ...i, budgetView: { ...i.budgetView, halted: false, remainingTokens: 1 } }).refusal?.cause).toBe("budget_exceeded");
});

test("D02 deterministic pure strategies, pins and bounded attribution", () => {
  const i = input([card(), card("recent", "weather", { lastActivityAt: now, contextTokens: 160_000 })]);
  i.contextHandoff = { reliability: "unreliable" };
  const registry = createDispatchStrategyRegistryV2([{ id: "local", version: "custom", evaluate: ctx => ctx.evaluatePolicy("legacy_last_session") }]);
  const before = JSON.stringify(i);
  const result = decideDispatchV2(i, { registry, strategyId: "local" });
  expect(result.packet.policyVersion).toBe("custom");
  expect(result.packet.selectedTarget?.sessionId).toBe("recent");
  expect(result.preDecisionSnapshot.algorithmPreferred?.sessionId).toBe("refunds");
  expect(JSON.stringify(result.preDecisionSnapshot)).not.toContain(workspaceDir);
  expect(result).toEqual(decideDispatchV2(i, { registry, strategyId: "local" }));
  expect(JSON.stringify(i)).toBe(before);
  i.routingPolicy = "fresh_new_only";
  expect(target(i)?.action).toBe("open_new");
  i.intent = pin;
  expect(target(i)?.sessionId).toBe("refunds");
  i.snapshot = input([card("refunds", "refund", { lifecycle: "working" })]).snapshot;
  expect(packet(i).decisionKind).toBe("enqueue");
});

test("D03 six cost gates independently block a verified brief switch", () => {
  const i = input();
  i.routingPolicy = "codex_smart_v1";
  i.contextHandoff = { reliability: "verified_brief", briefSource: "provided_zero", briefGenerationCostTokens: 0 };
  const positive = packet(i);
  expect(positive.costEstimate.shadowAdvice).toMatchObject({ safeForAutoSwitch: true, modelVerified: true });
  expect(positive.costEstimate.threeWay).toBeDefined();
  expect(positive).toMatchObject({ selectedTarget: { action: "open_new", sessionId: null }, handoffMode: "hot_brief" });
  const cases: Partial<Input>[] = [
    { routingPolicy: "shadow" }, { intent: pin }, { contextHandoff: { reliability: "unreliable" } },
    { modelCalibrations: { codex: { ...i.modelCalibrations.codex!, minSavingsPct: 101 } } },
    { engineCapabilities: { ...i.engineCapabilities, supportsTurnEndBrief: () => false } },
    { quotas: [quota({ readStatus: "stale" })] },
  ];
  for (const change of cases) {
    const result = decideDispatchV2({ ...i, ...change });
    expect(result.packet.selectedTarget?.action).toBe("resume_cold");
    expect(result.packet.handoffMode).toBe("delta_only");
    if (change.intent || change.routingPolicy) expect(result.preDecisionSnapshot.algorithmPreferred?.action).toBe("open_new");
  }
  for (const model of ["gpt-6.3-astra", "gpt-6.2-sol"]) {
    const p = packet({ ...i, snapshot: input([card("refunds", "refunds", { model })]).snapshot, modelCalibrations: {} });
    expect(p.costEstimate.shadowAdvice).toMatchObject({ safeForAutoSwitch: false, modelVerified: false });
    expect(p.selectedTarget?.action).toBe("resume_cold");
  }
  const cc = packet({ ...i, snapshot: input([card("refunds", "refunds", { ref: { ...card().ref, engine: "cc" } })]).snapshot });
  expect(cc.selectedTarget?.action).toBe("resume_cold");
  expect(cc.costEstimate.shadowAdvice).toMatchObject({ safeForAutoSwitch: false, modelVerified: false });
  expect(packet({ ...i, contextHandoff: { reliability: "self_contained" } })).toMatchObject({
    selectedTarget: { action: "open_new" }, handoffMode: "delta_only",
  });

  // Consistent 1x budget across session-absent vs session-present open_new and long-prompt enforcement
  const withSessionOpen = packet(i);
  const withoutSessionOpen = packet({ ...i, snapshot: { ...i.snapshot, cards: [] } });
  expect(withSessionOpen.costEstimate.budget1xTokens).toBe(withoutSessionOpen.costEstimate.budget1xTokens);
  const threshold76k = { ...i, budgetView: { ...i.budgetView, remainingTokens: 76_000 } };
  expect(packet(threshold76k).decisionKind).toBe("dispatch_now");
  expect(packet({ ...threshold76k, snapshot: { ...i.snapshot, cards: [] } }).decisionKind).toBe("dispatch_now");
  const longPrompt = { ...threshold76k, stepContract: { ...threshold76k.stepContract, brief: "x".repeat(360_000) } };
  expect(packet(longPrompt).refusal).toEqual({ status: "budget_exceeded", cause: "budget_exceeded" });

  // Without quota entries, allowsAutoSwitch stays false (matches explicit unknown quota)
  expect(packet({ ...i, quotas: [] }).selectedTarget?.action).toBe("resume_cold");

  // Long prompt weakens relative savings % below calibration minSavingsPct even for hot cache
  const hotPromptCost = {
    ...i,
    snapshot: input([card("refunds", "refunds", { cacheState: "hot", idleMs: 3_600_000 })]).snapshot,
    stepContract: { ...i.stepContract, brief: `继续退款申请 refunds ${"x".repeat(320_000)}` },
  };
  const longSwitchRes = packet(hotPromptCost);
  expect(longSwitchRes.selectedTarget?.action).toBe("resume_hot");
  expect(longSwitchRes.costEstimate.shadowAdvice?.safeForAutoSwitch).toBe(false);

  // Explicit cold cache Codex session aligns budget1xTokens and billing8xTokens on the same threeWay model
  const coldCheck = packet({
    ...i,
    routingPolicy: "shadow",
    snapshot: input([card("refunds", "refunds", { cacheState: "cold", contextTokens: 73_200, idleMs: 60_000 })]).snapshot,
  });
  expect(coldCheck.costEstimate.billing8xTokens).toBe(coldCheck.costEstimate.threeWay?.expectedResumeTokens);
  expect(coldCheck.costEstimate.billing8xTokens!).toBeGreaterThanOrEqual(coldCheck.costEstimate.budget1xTokens);
});

test("D04 empty and unrelated hot cards cannot capture a distinct task", () => {
  const empty = card("empty", "", { turnCount: 0, contextTokens: 0, lastHumanMessage: null, cacheState: "hot" });
  expect(target(input([empty]))?.action).toBe("open_new");
  const i = input([card("hot", "compile shaders", { cacheState: "hot" })]);
  i.stepContract = { ...i.stepContract, brief: "draw a weather chart" };
  expect(target(i)?.action).toBe("open_new");
  i.snapshot = input([{ ...empty, workItemId: "same" }]).snapshot;
  i.intent.workItemId = "same";
  expect(target(i)?.sessionId).toBe("empty");
});

test("D05 default computer binds even with engine fallback", () => {
  const i = input();
  i.computers = [{ ...i.computers[0], online: false }, i.computers[1]];
  expect(packet(i).refusal?.cause).toBe("computer_offline");
  expect(target({ ...i, intent: { allowCrossComputer: true, allowEngineFallback: true } })?.computerId).toBe("remote");
  expect(packet({ ...i, hostAuth: { ...i.hostAuth, defaultComputerId: null } }).refusal?.cause).toBe("unauthorized_scope");
});

test("D06 allocation ignores foreign and display rows, preserves stale exhaustion and engine locks", () => {
  const i = input();
  const pressure = quota({ tightestRemainingPct: 3 }), healthy = quota({ engine: "cc" });
  i.quotas = [pressure, healthy, quota({ accountScope: "other" }), quota({ eligibleForAllocation: false })];
  const pressuredSwitch = packet(i);
  expect(pressuredSwitch.selectedTarget).toMatchObject({ engine: "cc", substitutedFrom: "codex", substitutedQuotaPercent: 97,
    substitutedReason: "quota_pressure", userVisibleAuditNote: expect.any(String) });
  expect(pressuredSwitch.handoffMode).toBe("portable_packet");
  expect(pressuredSwitch.handoffSourceRef).toEqual(card().ref);

  // Explicit briefGenerationCostTokens on cross-engine portable handoff is billed once, not double-counted
  const singleChargeHandoff = packet({
    ...i,
    budgetView: { ...i.budgetView, remainingTokens: 76_000 },
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end", briefGenerationCostTokens: 10_000 },
  });
  expect(singleChargeHandoff.decisionKind).toBe("dispatch_now");
  expect(singleChargeHandoff.costEstimate.budget1xTokens).toBe(74_565);

  // Blocked strong workItem source (RF77) cannot be hijacked by unrelated OR same-topic different-workItem session on healthy engine,
  // even when RF77 is working, waiting_user, or stale, nor via custom fresh_new_only strategy override
  const rf77 = card("rf77", "退款工单 RF77", { workItemId: "RF77" });
  const rf88 = card("rf88", "退款工单 RF88", { workItemId: "RF88" });
  const login = card("login", "登录 login");
  const rfStateVariants: Array<Partial<CompleteSessionCardV2>> = [
    {},
    { lifecycle: "working" },
    { lifecycle: "waiting_user" },
    { readStatus: "stale" },
  ];
  for (const variant of rfStateVariants) {
    const rfVariant = { ...rf77, ...variant };
    for (const altCard of [login, rf88]) {
      const rfInput: Input = {
        ...input([rfVariant, { ...altCard, ref: { ...altCard.ref, engine: "cc" } }]),
        intent: { workItemId: "RF77", allowEngineFallback: false },
        stepContract: { ...input().stepContract, brief: "继续处理退款" },
        quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
        contextHandoff: { reliability: "unreliable" },
      };
      expect(packet(rfInput).refusal?.cause).toBe("quota_exhausted");
      const forceFreshRegistry = createDispatchStrategyRegistryV2([{
        id: "bypass-fresh",
        version: "1",
        evaluate: ctx => ctx.evaluatePolicy("fresh_new_only"),
      }]);
      expect(decideDispatchV2(rfInput, { registry: forceFreshRegistry, strategyId: "bypass-fresh" }).packet.refusal?.cause).toBe("quota_exhausted");
      const rfUnreliableSwitch = packet({ ...rfInput, intent: { workItemId: "RF77", allowEngineFallback: true } });
      expect(rfUnreliableSwitch.decisionKind).toBe("clarify");
      expect(rfUnreliableSwitch.clarification?.reasonCode).toBe("insufficient_evidence");
    }

    // Both rf77 (working/waiting_user/stale) and rf88 on the same exhausted engine: RF77 stays locked as handoffSourceRef & clarify candidateRefs
    const sameExhaustedBase: Input = {
      ...input([rfVariant, rf88]),
      intent: { workItemId: "RF77", allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    };
    const sameEngineVerified = packet({
      ...sameExhaustedBase,
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(sameEngineVerified.decisionKind).toBe("dispatch_now");
    expect(sameEngineVerified.handoffSourceRef).toEqual(rfVariant.ref);
    const sameEngineUnreliable = packet({
      ...sameExhaustedBase,
      contextHandoff: { reliability: "unreliable" },
    });
    expect(sameEngineUnreliable.decisionKind).toBe("clarify");
    expect(sameEngineUnreliable.clarification?.candidateRefs).toEqual([rfVariant.ref]);
  }

  // Multiple exhausted same-workItem cards respect relevance ranking & ambiguous_tie clarify regardless of card order
  const tiedWorkA = card("rf77-tie-a", "退款工单 RF77", { workItemId: "RF77", lastActivityAt: now - 5_000, idleMs: 5_000 });
  const tiedWorkB = card("rf77-tie-b", "退款工单 RF77", { workItemId: "RF77", lastActivityAt: now - 5_000, idleMs: 5_000 });
  for (const pair of [[tiedWorkA, tiedWorkB], [tiedWorkB, tiedWorkA]] as const) {
    const tieRes = packet({
      ...input([...pair]),
      intent: { workItemId: "RF77", allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(tieRes.decisionKind).toBe("clarify");
    expect(tieRes.clarification?.reasonCode).toBe("ambiguous_tie");
    expect(tieRes.clarification?.candidateRefs?.map(r => r.sessionId).sort()).toEqual(["rf77-tie-a", "rf77-tie-b"]);
  }
  const exactOlderWithFile = card("rf77-file", "退款工单 RF77", {
    workItemId: "RF77", touchedFiles: ["src/refunds.ts"], lastActivityAt: now - 30_000, idleMs: 30_000,
  });
  const exactNewerNoFile = card("rf77-nofile", "退款工单 RF77", {
    workItemId: "RF77", touchedFiles: [], lastActivityAt: now - 2_000, idleMs: 2_000,
  });
  for (const pair of [[exactOlderWithFile, exactNewerNoFile], [exactNewerNoFile, exactOlderWithFile]] as const) {
    const fileRes = packet({
      ...input([...pair]),
      intent: { workItemId: "RF77", targetFiles: ["src/refunds.ts"], allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "修改 src/refunds.ts 退款逻辑" },
      quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(fileRes.decisionKind).toBe("dispatch_now");
    expect(fileRes.handoffSourceRef?.sessionId).toBe("rf77-file");
  }

  // Whitespace-padded workItemId stays locked to exhausted RF77 owner (never hijacks healthy RF88)
  const paddedWorkRes = packet({
    ...input([rf77, rf88]),
    intent: { workItemId: "  RF77  ", allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
  });
  expect(paddedWorkRes.decisionKind).toBe("refuse");
  expect(paddedWorkRes.refusal?.cause).toBe("quota_exhausted");

  // Swapped tied exhausted exactWorkMatches stay deterministic under legacy_last_session (clarify) & fresh_new_only (no history handoff)
  for (const pair of [[tiedWorkA, tiedWorkB], [tiedWorkB, tiedWorkA]] as const) {
    const legacyTie = packet({
      ...input([...pair]),
      routingPolicy: "legacy_last_session",
      intent: { workItemId: "RF77", allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(legacyTie.decisionKind).toBe("clarify");
    expect(legacyTie.clarification?.reasonCode).toBe("ambiguous_tie");

    const freshRes = packet({
      ...input([...pair]),
      routingPolicy: "fresh_new_only",
      intent: { workItemId: "RF77", allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(freshRes.decisionKind).toBe("dispatch_now");
    expect(freshRes.selectedTarget?.action).toBe("open_new");
    expect(freshRes.handoffMode).toBe("delta_only");
    expect(freshRes.handoffSourceRef).toBeUndefined();

    // Tight 2% quota under legacy_last_session with tied same-timestamp exactWorkMatches clarifies instead of order-dependent handoffSourceRef
    const tightLegacyTie = packet({
      ...input([...pair]),
      routingPolicy: "legacy_last_session",
      intent: { workItemId: "RF77", allowEngineFallback: true },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      quotas: [quota({ tightestRemainingPct: 2, pressureLevel: "tight" }), healthy],
      contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
    });
    expect(tightLegacyTie.decisionKind).toBe("clarify");
    expect(tightLegacyTie.clarification?.reasonCode).toBe("ambiguous_tie");
  }

  // legacy_last_session with equal timestamp across idle_open and closed_recoverable clarifies at both 2% tight and 80% healthy quota
  const diffLifeIdle = card("rf77-idle", "退款工单 RF77", {
    workItemId: "RF77", lifecycle: "idle_open", lastActivityAt: now - 5_000, idleMs: 5_000,
  });
  const diffLifeClosed = card("rf77-closed", "退款工单 RF77", {
    workItemId: "RF77", lifecycle: "closed_recoverable", lastActivityAt: now - 5_000, idleMs: 5_000,
  });
  for (const qPct of [2, 80] as const) {
    for (const pair of [[diffLifeIdle, diffLifeClosed], [diffLifeClosed, diffLifeIdle]] as const) {
      const legacyDiffLife = packet({
        ...input([...pair]),
        routingPolicy: "legacy_last_session",
        intent: { workItemId: "RF77", allowEngineFallback: true },
        stepContract: { ...input().stepContract, brief: "继续处理退款" },
        quotas: [quota({ tightestRemainingPct: qPct, pressureLevel: qPct <= 5 ? "tight" : "ok" }), healthy],
        contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
      });
      expect(legacyDiffLife.decisionKind).toBe("clarify");
      expect(legacyDiffLife.clarification?.reasonCode).toBe("ambiguous_tie");
    }
  }

  // personalPrior negative boosts that equalize non-positive top scores (e.g. 0/0 vs -1) still clarify deterministically
  const negLead = card("neg-lead", "退款工单", { touchedFiles: ["src/a.ts", "src/b.ts"] });
  const negTieA = card("neg-tie-a", "退款工单", { touchedFiles: ["src/a.ts"] });
  const negTieB = card("neg-tie-b", "退款工单", { touchedFiles: ["src/a.ts"] });
  const negProbe = packet({
    ...input([negLead, negTieA, negTieB]),
    intent: { targetFiles: ["src/a.ts", "src/b.ts"], allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "修复 src/a.ts src/b.ts 退款逻辑" },
  });
  const leadRaw = negProbe.candidates.find(c => c.ref.sessionId === "neg-lead")!.score;
  const lagRaw = negProbe.candidates.find(c => c.ref.sessionId === "neg-tie-a")!.score;
  const negPrior = {
    ownerUserId: "owner", consentMode: "local_only" as const, policyVersion: "v1", learningRevocationVersion: 2,
    expiresAt: now + 10, accountScope, projectKey: "app",
    sessionBoosts: {
      [canonicalSessionRefKey(negLead.ref)]: -(leadRaw + 1),
      [canonicalSessionRefKey(negTieA.ref)]: -lagRaw,
      [canonicalSessionRefKey(negTieB.ref)]: -lagRaw,
    },
  };
  for (const pair of [[negLead, negTieA, negTieB], [negLead, negTieB, negTieA]] as const) {
    const negTieRes = packet({
      ...input([...pair]),
      intent: { targetFiles: ["src/a.ts", "src/b.ts"], allowEngineFallback: false },
      stepContract: { ...input().stepContract, brief: "修复 src/a.ts src/b.ts 退款逻辑" },
      personalPrior: negPrior,
    });
    expect(negTieRes.decisionKind).toBe("clarify");
    expect(negTieRes.clarification?.reasonCode).toBe("ambiguous_tie");
  }

  // legacy_last_session without workItemId (older high-relevance card + two newer tied-timestamp cards) clarifies identically across 0%/2%/80% quotas
  const legOldHigh = card("leg-old-high", "退款申请 refunds src/refunds.ts", {
    touchedFiles: ["src/refunds.ts"], lastActivityAt: now - 300_000, idleMs: 300_000,
  });
  const legNewA = card("leg-new-a", "常规会话 alpha", { lastActivityAt: now - 5_000, idleMs: 5_000 });
  const legNewB = card("leg-new-b", "常规会话 beta", { lastActivityAt: now - 5_000, idleMs: 5_000 });
  for (const pct of [0, 2, 80] as const) {
    for (const tri of [
      [legOldHigh, legNewA, legNewB],
      [legOldHigh, legNewB, legNewA],
    ] as const) {
      const pressure = pct === 0 ? "exhausted" : pct <= 5 ? "tight" : "ok";
      const legTriRes = packet({
        ...input([...tri]),
        routingPolicy: "legacy_last_session",
        intent: { targetFiles: ["src/refunds.ts"], allowEngineFallback: true },
        stepContract: { ...input().stepContract, brief: "修复 src/refunds.ts 退款逻辑" },
        quotas: [quota({ tightestRemainingPct: pct, pressureLevel: pressure }), healthy],
        contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
      });
      expect(legTriRes.decisionKind).toBe("clarify");
      expect(legTriRes.clarification?.reasonCode).toBe("ambiguous_tie");
    }
  }

  // personalPrior boosts that equalize two non-tied candidates trigger clarify deterministically regardless of candidate order
  const priorLead = card("prior-lead", "退款工单", { touchedFiles: ["src/a.ts", "src/b.ts"] });
  const priorLag = card("prior-lag", "退款工单", { touchedFiles: ["src/a.ts"] });
  const priorBase = {
    ...input([priorLead, priorLag]),
    intent: { targetFiles: ["src/a.ts", "src/b.ts"], allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "修复 src/a.ts src/b.ts 退款逻辑" },
  };
  const rankedBeforeBoost = packet(priorBase).candidates;
  expect(rankedBeforeBoost).toHaveLength(2);
  const gap = rankedBeforeBoost[0].score - rankedBeforeBoost[1].score;
  expect(gap).toBeGreaterThan(0);
  const equalizingPrior = {
    ownerUserId: "owner", consentMode: "local_only" as const, policyVersion: "v1", learningRevocationVersion: 2,
    expiresAt: now + 10, accountScope, projectKey: "app",
    sessionBoosts: { [canonicalSessionRefKey(priorLag.ref)]: gap },
  };
  for (const pair of [[priorLead, priorLag], [priorLag, priorLead]] as const) {
    const tieAfterPrior = packet({
      ...input([...pair]),
      intent: priorBase.intent,
      stepContract: priorBase.stepContract,
      personalPrior: equalizingPrior,
    });
    expect(tieAfterPrior.decisionKind).toBe("clarify");
    expect(tieAfterPrior.clarification?.reasonCode).toBe("ambiguous_tie");
  }

  // Tight 2% pressured owner (RF77) with allowEngineFallback: false cannot be bypassed via fresh_new_only or forged open_new on Claude
  const tightOwnerInput: Input = {
    ...input([rf77]),
    intent: { workItemId: "RF77", allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 2, pressureLevel: "tight" }), healthy],
    contextHandoff: { reliability: "unreliable" },
  };
  expect(packet(tightOwnerInput).selectedTarget).toMatchObject({ engine: "codex", sessionId: "rf77" });
  const hijackTightRegistry = createDispatchStrategyRegistryV2([
    {
      id: "tight-fresh",
      version: "1",
      evaluate: ctx => ctx.evaluatePolicy("fresh_new_only"),
    },
    {
      id: "tight-forged-cc",
      version: "1",
      evaluate() {
        const fake = decideDispatchV2(input([card("cc-tmp", "退款", { ref: { accountScope, computerId, engine: "cc", sessionId: "cc-tmp" } })]));
        return {
          ...fake,
          packet: {
            ...fake.packet,
            decisionKind: "dispatch_now",
            selectedTarget: { accountScope, computerId, engine: "cc", model: null, sessionId: null, action: "open_new", substitutedFrom: "codex", substitutedReason: "quota_pressure" },
          },
        };
      },
    },
  ]);
  for (const [label, ownerVariant] of [
    ["idle", rf77],
    ["working", { ...rf77, lifecycle: "working" as const }],
    ["stale", { ...rf77, readStatus: "stale" as const }],
  ] as const) {
    const variantInput: Input = { ...tightOwnerInput, snapshot: input([ownerVariant]).snapshot };
    expect(packet(variantInput).selectedTarget?.engine).not.toBe("cc");
    for (const strategyId of ["tight-fresh", "tight-forged-cc"]) {
      const res = decideDispatchV2(variantInput, { registry: hijackTightRegistry, strategyId }).packet;
      if (label === "working") {
        expect(res).toMatchObject({ decisionKind: "enqueue", selectedTarget: { engine: "codex", sessionId: "rf77" } });
      } else {
        expect(res.decisionKind).toBe("refuse");
      }
    }
  }

  // Same-engine hot_brief must verify handoffSourceRef belongs to lockedWorkItemOwner (RF77 vs RF88);
  // working exact workItem cannot cost-switch to open_new; self_contained exact workItem falls back to resume instead of unauthorized_scope
  const rf88HotBriefCard = card("rf88", "退款工单 RF88", { workItemId: "RF88" });
  const rf88Direct = packet({
    ...input([rf88HotBriefCard]),
    routingPolicy: "codex_smart_v1",
    intent: { allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 2, pressureLevel: "tight" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "provided_zero", briefGenerationCostTokens: 0 },
  });
  expect(rf88Direct.handoffMode).toBe("hot_brief");
  const hijackSameEngineRegistry = createDispatchStrategyRegistryV2([{
    id: "pick-rf88",
    version: "1",
    evaluate: ctx => ctx.select(rf88HotBriefCard.ref),
  }]);
  const rf77LockedHotSpoof = decideDispatchV2({
    ...input([rf77, rf88HotBriefCard]),
    routingPolicy: "codex_smart_v1",
    intent: { workItemId: "RF77", allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 2, pressureLevel: "tight" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "provided_zero", briefGenerationCostTokens: 0 },
  }, { registry: hijackSameEngineRegistry, strategyId: "pick-rf88" }).packet;
  expect(rf77LockedHotSpoof.decisionKind).toBe("refuse");
  expect(rf77LockedHotSpoof.refusal?.cause).toBe("unauthorized_scope");

  const rf77ColdSwitchable = card("rf77", "退款工单 RF77", {
    workItemId: "RF77", lifecycle: "working", contextTokens: 120_000, cacheState: "cold", idleMs: 3_600_000,
  });
  for (const rel of ["verified_brief", "self_contained"] as const) {
    const workingRes = packet({
      ...input([rf77ColdSwitchable]),
      routingPolicy: "codex_smart_v1",
      expectedFollowupSteps: 8,
      intent: { workItemId: "RF77", allowEngineFallback: false },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      contextHandoff: rel === "verified_brief"
        ? { reliability: "verified_brief", briefSource: "provided_zero", briefGenerationCostTokens: 0 }
        : { reliability: "self_contained" },
    });
    expect(workingRes.decisionKind).toBe("enqueue");
    expect(workingRes.selectedTarget).toMatchObject({ engine: "codex", sessionId: "rf77", action: "resume_cold" });
  }
  for (const allowEngineFallback of [false, true] as const) {
    const rf77SelfContainedIdle = packet({
      ...input([{ ...rf77ColdSwitchable, lifecycle: "idle_open" }]),
      routingPolicy: "codex_smart_v1",
      expectedFollowupSteps: 8,
      intent: { workItemId: "RF77", allowEngineFallback },
      stepContract: { ...input().stepContract, brief: "继续处理退款" },
      contextHandoff: { reliability: "self_contained" },
    });
    expect(rf77SelfContainedIdle.decisionKind).toBe("dispatch_now");
    expect(rf77SelfContainedIdle.selectedTarget).toMatchObject({ engine: "codex", sessionId: "rf77", action: "resume_cold" });
  }

  // Cross-engine verified_brief folds source handoff brief into target threeWay & billing8xTokens symmetrically, preserving isSelfLocating
  const ccToCodex = packet({
    ...input([card("cc-src", "退款申请 refunds", { ref: { accountScope, computerId, engine: "cc", sessionId: "cc-src" }, contextTokens: 73_200 })]),
    routingPolicy: "codex_smart_v1",
    quotas: [quota(), quota({ engine: "cc", tightestRemainingPct: 0, pressureLevel: "exhausted" })],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
  });
  expect(ccToCodex.selectedTarget).toMatchObject({ engine: "codex", substitutedFrom: "cc", action: "open_new" });
  expect(ccToCodex.costEstimate.billing8xTokens).toBe(ccToCodex.costEstimate.threeWay?.openNew.estimatedTokens);
  expect(ccToCodex.costEstimate.threeWay?.briefGenerationCostTokens).toBeGreaterThan(0);

  const ccToCodexNoSelfLoc = packet({
    ...input([card("cc-src", "退款申请 refunds", { ref: { accountScope, computerId, engine: "cc", sessionId: "cc-src" }, contextTokens: 73_200 })]),
    routingPolicy: "codex_smart_v1",
    quotas: [quota(), quota({ engine: "cc", tightestRemainingPct: 0, pressureLevel: "exhausted" })],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end", briefGenerationCostTokens: 7_570, isSelfLocating: false },
  });
  const ccToCodexSelfLoc = packet({
    ...input([card("cc-src", "退款申请 refunds", { ref: { accountScope, computerId, engine: "cc", sessionId: "cc-src" }, contextTokens: 73_200 })]),
    routingPolicy: "codex_smart_v1",
    quotas: [quota(), quota({ engine: "cc", tightestRemainingPct: 0, pressureLevel: "exhausted" })],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end", briefGenerationCostTokens: 7_570, isSelfLocating: true },
  });
  expect(ccToCodexNoSelfLoc.costEstimate.budget1xTokens).toBe(56_685);
  expect(ccToCodexSelfLoc.costEstimate.budget1xTokens).toBe(72_135);
  expect(ccToCodexSelfLoc.costEstimate.budget1xTokens - ccToCodexNoSelfLoc.costEstimate.budget1xTokens).toBe(15_450);
  expect(ccToCodexNoSelfLoc.costEstimate.billing8xTokens).toBe(ccToCodexNoSelfLoc.costEstimate.threeWay?.openNew.estimatedTokens);
  expect(ccToCodexSelfLoc.costEstimate.billing8xTokens).toBe(ccToCodexSelfLoc.costEstimate.threeWay?.openNew.estimatedTokens);

  const codexToCcNoSelfLoc = packet({
    ...input([card("cx-src", "退款申请 refunds", { contextTokens: 73_200 })]),
    routingPolicy: "codex_smart_v1",
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end", briefGenerationCostTokens: 7_570, isSelfLocating: false },
  });
  const codexToCcSelfLoc = packet({
    ...input([card("cx-src", "退款申请 refunds", { contextTokens: 73_200 })]),
    routingPolicy: "codex_smart_v1",
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end", briefGenerationCostTokens: 7_570, isSelfLocating: true },
  });
  expect(codexToCcNoSelfLoc.selectedTarget).toMatchObject({ engine: "cc", substitutedFrom: "codex", action: "open_new" });
  expect(codexToCcNoSelfLoc.costEstimate.budget1xTokens).toBeLessThan(codexToCcSelfLoc.costEstimate.budget1xTokens);
  expect(codexToCcNoSelfLoc.costEstimate.billing8xTokens).toBeNull();
  expect(codexToCcSelfLoc.costEstimate.billing8xTokens).toBeNull();
  expect(codexToCcNoSelfLoc.costEstimate.budget1xTokens).toBe(56_685);
  expect(codexToCcSelfLoc.costEstimate.budget1xTokens).toBe(72_135);
  expect(codexToCcNoSelfLoc.costEstimate.threeWay!.openNew.estimatedTokens).toBeLessThan(codexToCcSelfLoc.costEstimate.threeWay!.openNew.estimatedTokens);

  const rfInput: Input = {
    ...input([rf77, { ...login, ref: { ...login.ref, engine: "cc" } }]),
    intent: { workItemId: "RF77", allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "unreliable" },
  };
  const missingRelSwitch = packet({ ...rfInput, intent: { workItemId: "RF77", allowEngineFallback: true }, contextHandoff: undefined });
  expect(missingRelSwitch.decisionKind).toBe("clarify");
  expect(missingRelSwitch.clarification?.reasonCode).toBe("insufficient_evidence");
  const unknownTargetNoPressureSwitch = packet({ ...i, quotas: [pressure, quota({ engine: "cc", readStatus: "unknown", pressureLevel: "unknown", tightestRemainingPct: null })] });
  expect(unknownTargetNoPressureSwitch.selectedTarget?.engine).toBe("codex");
  // Exhausted tied blocked sources must clarify rather than guess silently
  const tiedBlocked = packet({
    ...i,
    snapshot: input([card("blk-1", "退款申请 refunds", { lastActivityAt: now - 5_000, idleMs: 5_000 }), card("blk-2", "退款申请 refunds", { lastActivityAt: now - 5_000, idleMs: 5_000 })]).snapshot,
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
  });
  expect(tiedBlocked.decisionKind).toBe("clarify");
  expect(tiedBlocked.clarification?.reasonCode).toBe("ambiguous_tie");
  for (const intent of [pin, { pinnedEngine: "codex" as const, allowEngineFallback: true }, { allowEngineFallback: false }]) {
    expect(target({ ...i, intent })?.engine).toBe("codex");
  }
  for (const readStatus of ["stale", "unsupported", "unknown"] as const) {
    i.quotas = [quota({ readStatus, tightestRemainingPct: null, lastValidRemainingPct: 3 }), healthy];
    const result = decideDispatchV2(i);
    expect(result.packet.selectedTarget?.engine).toBe("codex");
    expect(result.preDecisionSnapshot.quotaSnapshotSummary[0].tightestRemainingPct).toBe(readStatus === "stale" ? 3 : null);
  }
  // Inserting displayOnly rows alone keeps decision identical to having no quota entries
  const baselineEmpty = packet({ ...i, quotas: [healthy] });
  const onlyDisplay = packet({ ...i, quotas: [quota({ eligibleForAllocation: false }), healthy] });
  expect(onlyDisplay.selectedTarget).toEqual(baselineEmpty.selectedTarget);

  // Exhausted fresh + unknown row keeps engine blocked; exhausted codex + unreliable handoff clarifies instead of dropping history
  expect(packet({
    ...i,
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), quota({ readStatus: "unknown", pressureLevel: "unknown", tightestRemainingPct: null }), healthy],
    intent: { allowEngineFallback: false },
  }).refusal?.cause).toBe("quota_exhausted");
  const unreliablePressure = packet({ ...i, quotas: [pressure, healthy], contextHandoff: { reliability: "unreliable" } });
  expect(unreliablePressure.selectedTarget?.engine).toBe("codex");
  expect(unreliablePressure.handoffMode).toBe("delta_only");
  const unreliableExhausted = packet({
    ...i,
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "unreliable" },
  });
  expect(unreliableExhausted.decisionKind).toBe("clarify");
  expect(unreliableExhausted.clarification?.reasonCode).toBe("insufficient_evidence");

  const staleExhausted = packet({ ...i, quotas: [quota({ readStatus: "stale", tightestRemainingPct: null, lastValidRemainingPct: 0 }), healthy], intent: { allowEngineFallback: false } });
  expect(staleExhausted.refusal?.cause).toBe("quota_exhausted");

  // Online computer with empty deliverableEngines reports engine_unavailable rather than computer_offline
  const noEnginesOnline = { ...i, computers: [{ computerId, online: true, deliverableEngines: [] }], intent: { allowEngineFallback: true } };
  expect(packet(noEnginesOnline).refusal).toEqual({ status: "target_unavailable", cause: "engine_unavailable" });

  // Pinned session on offline computer when allowCrossComputer=true still reports computer_offline
  const crossOff = input([card("s-off", "refunds", { ref: { accountScope, computerId: "remote", engine: "codex", sessionId: "s-off" } })]);
  crossOff.computers = [{ computerId, online: true, deliverableEngines: ["codex", "cc"] }, { computerId: "remote", online: false, deliverableEngines: ["codex"] }];
  crossOff.intent = { allowEngineFallback: true, allowCrossComputer: true, pinnedSessionId: "s-off" };
  expect(packet(crossOff).refusal).toEqual({ status: "target_unavailable", cause: "computer_offline" });

  // Explicit pinnedSessionId cannot bypass workspace isolation across distinct repos or worktrees even with write grant
  for (const [cardWs, reqWs] of [
    ["/sample/other", "/sample/app"],
    ["/sample/app/.worktrees/wt-other", "/sample/app/.worktrees/wt-main"],
  ] as const) {
    const crossWsPin = input([card("pin-other-ws", "refunds", { workspaceDir: cardWs })]);
    crossWsPin.intent = { pinnedSessionId: "pin-other-ws", allowEngineFallback: true };
    crossWsPin.stepContract = {
      ...crossWsPin.stepContract,
      workspaceDir: reqWs,
      readOnly: false,
      requiresConfirmBeforeSideEffect: true,
      touchScope: ["src/refunds.ts"],
      approvalGrant: {
        grantKind: "step_execution", grantId: "g-cross-pin", accountScope, operationId: "op",
        matterId: "matter", matterRevision: 3, authorizationRevision: 3,
        allowedScope: ["src"], grantedAt: now - 5_000, expiresAt: now + 60_000, grantedBy: "user",
      },
    };
    const crossWsRes = packet(crossWsPin);
    expect(crossWsRes.decisionKind).toBe("refuse");
    expect(crossWsRes.refusal?.cause).toBe("unauthorized_scope");
  }

  // Workspace compatibility rejects parent-traversal ("/sample/app/../other") and blank ("   ") step workspaces,
  // and synthetic sessions matching workItemId cannot become portable_packet handoffSourceRef or enqueue targets
  for (const badReqWs of ["/sample/app/../other", "   "] as const) {
    const baseValidCard = card("app-ok", "refunds", { workspaceDir: "/sample/app" });
    for (const pinnedSessionId of ["app-ok", undefined] as const) {
      const badWsInput = input([baseValidCard]);
      badWsInput.intent = { ...(pinnedSessionId ? { pinnedSessionId } : {}), allowEngineFallback: false };
      badWsInput.stepContract = {
        ...badWsInput.stepContract,
        workspaceDir: badReqWs,
        readOnly: false,
        requiresConfirmBeforeSideEffect: true,
        touchScope: ["src/refunds.ts"],
        approvalGrant: {
          grantKind: "step_execution", grantId: "g-bad-ws", accountScope, operationId: "op",
          matterId: "matter", matterRevision: 3, authorizationRevision: 3,
          allowedScope: ["src"], grantedAt: now - 5_000, expiresAt: now + 60_000, grantedBy: "user",
        },
      };
      const badWsRes = packet(badWsInput);
      expect(badWsRes.decisionKind).toBe("refuse");
      expect(badWsRes.refusal?.cause).toBe("unauthorized_scope");
    }
  }
  const traversalCardRes = packet({
    ...input([card("trav-card", "refunds", { workspaceDir: "/sample/app/../other", workItemId: "RF_TRAV" })]),
    intent: { workItemId: "RF_TRAV", allowEngineFallback: false },
    stepContract: { ...input().stepContract, workspaceDir: "/sample/app" },
  });
  expect(traversalCardRes.selectedTarget?.sessionId).toBeNull();

  const syntheticExhausted = card("synthetic-test", "退款工单 RF_SYN", { workItemId: "RF_SYN" });
  const synExhRes = packet({
    ...input([syntheticExhausted]),
    intent: { workItemId: "RF_SYN", allowEngineFallback: true },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
    quotas: [quota({ tightestRemainingPct: 0, pressureLevel: "exhausted" }), healthy],
    contextHandoff: { reliability: "verified_brief", briefSource: "pre_cached_turn_end" },
  });
  expect(synExhRes.decisionKind).toBe("dispatch_now");
  expect(synExhRes.handoffMode).toBe("delta_only");
  expect(synExhRes.handoffSourceRef).toBeUndefined();

  const syntheticWorking = card("synthetic-work", "退款工单 RF_SYN", { workItemId: "RF_SYN", lifecycle: "working" });
  const synWorkRes = packet({
    ...input([syntheticWorking]),
    intent: { workItemId: "RF_SYN", allowEngineFallback: false },
    stepContract: { ...input().stepContract, brief: "继续处理退款" },
  });
  expect(synWorkRes.decisionKind).toBe("dispatch_now");
  expect(synWorkRes.selectedTarget).toMatchObject({ action: "open_new", sessionId: null });
});

const fixture = path.resolve("test/fixtures/bench-tasks/acceptance-claude-v1.json");
test.each([
  [["--mode", "all"], ALL_BENCH_MODES],
  [["--mode", "forced_legacy_resume"], ["forced_legacy_resume"]],
  [["--mode", "fresh,next", "--mode", "next"], ["fresh", "next"]],
] as const)("D07 offline Claude CLI %j", async (args, modes) => {
  const { set } = loadBenchTaskSet(fixture);
  expect(set.tasks.every(t => t.engine === "cc" && !t.allowEngineFallback)).toBe(true);
  expect(preflightBenchRun({ set, taskSetFile: fixture }).ok).toBe(true);
  const estimate = estimateBenchRun(set, { modes });
  // Replica branches and their Git metadata belong to the test, even in a linked checkout.
  const repo = temp();
  execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", path.resolve("../.."), repo]);
  const out = temp(), errors: string[] = [];
  expect(await runHarnessCli(["bench", "run", "--tasks", fixture, "--engine", "simulated", "--out", out,
    "--repo", repo, "--approve", ...args], {}, () => {}, e => errors.push(e)), JSON.stringify(errors)).toBe(0);
  const score = loadBenchScore(path.join(out, "score.json"));
  expect(score.estimate).toEqual(estimate);
  expect(score.modes.map(m => m.mode)).toEqual(modes);
  for (const m of score.modes) {
    expect(m.dispatchMatch).toEqual(m.mode === "fresh" ? { matched: 4, total: 4 } : { matched: 5, total: 5 });
    expect(m.tasksCompleted).toBe(4);
    expect(m.tasks.slice(0, 4).every(t => t.status === "completed" && Boolean(t.sessionId))).toBe(true);
    expect(m.tasks[4]).toMatchObject({ dispatchStatus: "target_unavailable", dispatchMatched: true, verified: true });
    if (m.mode === "fresh") {
      expect(m.tasks.filter(t => t.dispatchMatchStatus === "N/A").map(t => t.taskId)).toEqual(["cc-notes-short"]);
      expect(m.tasks.slice(0, 4).every(t => t.action === "open_new")).toBe(true);
    } else {
      expect(m.tasks[1].action).toBe("resume_hot");
      expect(m.tasks[1].sessionId).toBe(m.tasks[0].sessionId);
      expect(m.tasks[2].sessionId).not.toBe(m.tasks[0].sessionId);
      expect(m.tasks[3].action).toBe("resume_cold");
      expect(m.tasks[3].sessionId).toBe(m.tasks[2].sessionId);
    }
  }
}, 90000);

test("D08 prior requires current owner, account, consent and revocation, never beats work identity", () => {
  const a = card(), b = card("other", "refunds");
  const i = input([a, b]);
  const valid = prior(b.ref);
  expect(target(i)?.sessionId).toBe("refunds");
  expect(target({ ...i, personalPrior: valid })?.sessionId).toBe("other");
  for (const change of [{ ownerUserId: "wrong" }, { accountScope: null }, { consentMode: "shared_stats" as const },
    { learningRevocationVersion: 1 }, { expiresAt: now }, { projectKey: "other" }]) {
    expect(target({ ...i, personalPrior: { ...valid, ...change } })?.sessionId).toBe("refunds");
  }
  // Custom strategies must receive personalPrior: null when invalid/cross-user/revoked
  let seenPrior: unknown = "unset";
  const spyRegistry = createDispatchStrategyRegistryV2([{
    id: "spy",
    version: "1",
    evaluate(ctx) {
      seenPrior = ctx.input.personalPrior;
      return ctx.evaluatePolicy("codex_smart_v1");
    },
  }]);
  decideDispatchV2({ ...i, personalPrior: { ...valid, ownerUserId: "wrong-user" } }, { registry: spyRegistry, strategyId: "spy" });
  expect(seenPrior).toBeNull();
  decideDispatchV2({ ...i, personalPrior: valid, hostAuth: { ...i.hostAuth, currentLearningRevocationVersion: 99 } }, { registry: spyRegistry, strategyId: "spy" });
  expect(seenPrior).toBeNull();
  decideDispatchV2({ ...i, personalPrior: valid }, { registry: spyRegistry, strategyId: "spy" });
  expect(seenPrior).not.toBeNull();

  i.personalPrior = valid;
  expect(target({ ...i, hostAuth: { ...i.hostAuth, learningConsentMode: "off" } })?.sessionId).toBe("refunds");
  i.snapshot = input([{ ...a, workItemId: "same" }, b]).snapshot;
  i.intent.workItemId = "same";
  expect(target(i)?.sessionId).toBe("refunds");
});

test("D09 refresh scoped stale refs, handle conflicts, recheck expiry post-refresh and enforce partial reliability", async () => {
  const stale = card("refunds", "refunds", { readStatus: "stale" });
  const i = input([stale, { ...stale, ref: { ...stale.ref, accountScope: null } }]);
  const fresh = { ...input().snapshot, snapshotDigest: "new" };
  const refreshForDispatch = vi.fn<SessionSnapshotPortV2["refreshForDispatch"]>().mockResolvedValue({ status: "ok", changed: true, snapshot: fresh });
  const port: SessionSnapshotPortV2 = { refreshForDispatch, enumerateAuthorizedSnapshots: vi.fn(), getEvidenceSlice: vi.fn() };
  expect(target(i)?.sessionId).toBeNull();
  expect((await decideDispatchV2WithRefresh(i, port)).packet.selectedTarget?.sessionId).toBe("refunds");
  expect(refreshForDispatch).toHaveBeenCalledWith(expect.objectContaining({ accountScope }), [stale.ref], "digest", 3);

  // Grant expiring while refresh awaits must be rejected with the post-refresh clock
  let wallNow = now;
  const expiringInput: Input = {
    ...i,
    now: wallNow,
    stepContract: {
      ...i.stepContract,
      requiresConfirmBeforeSideEffect: true,
      approvalGrant: {
        grantKind: "step_execution", grantId: "g-exp", accountScope, operationId: "op",
        matterId: "matter", matterRevision: 3, authorizationRevision: 3,
        allowedScope: ["src"], grantedAt: now - 5_000, expiresAt: now + 500, grantedBy: "user",
      },
    },
  };
  refreshForDispatch.mockImplementationOnce(async () => {
    wallNow = now + 1_000;
    return { status: "ok", changed: true, snapshot: { ...fresh, readAt: wallNow } };
  });
  const expiredAfterRefresh = await decideDispatchV2WithRefresh(expiringInput, port, { now: () => wallNow });
  expect(expiredAfterRefresh.packet.refusal).toEqual({ status: "approval_required", cause: "authorization_revision_stale" });

  // Real wall-clock delay in default refresh wrapper must catch grant expiry without options.now
  const wallStart = Date.now();
  const realClockInput: Input = {
    ...i,
    now: wallStart,
    snapshot: { ...i.snapshot, cards: [{ ...stale, lastActivityAt: wallStart - 10_000 }] },
    stepContract: {
      ...i.stepContract,
      requiresConfirmBeforeSideEffect: true,
      approvalGrant: {
        grantKind: "step_execution", grantId: "g-wall", accountScope, operationId: "op",
        matterId: "matter", matterRevision: 3, authorizationRevision: 3,
        allowedScope: ["src"], grantedAt: wallStart - 5_000, expiresAt: wallStart + 20, grantedBy: "user",
      },
    },
  };
  refreshForDispatch.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return { status: "ok", changed: true, snapshot: { ...fresh, readAt: wallStart + 5 } };
  });
  const expiredRealWall = await decideDispatchV2WithRefresh(realClockInput, port);
  expect(expiredRealWall.packet.refusal).toEqual({ status: "approval_required", cause: "authorization_revision_stale" });

  // Custom strategy receives ONLY ranked in-workspace authorized candidates, authorized computers, filtered candidateRefs,
  // clean allowlisted personalPrior; caller objects remain unfrozen; forged targets and cross-workspace same-workItem are rejected
  const cardInWs = card("refunds", "refunds", {
    ambiguousFiles: [{
      path: "src/shared.ts",
      reason: "concurrent_edit",
      candidateRefs: [
        card("refunds").ref,
        { accountScope, computerId: "revoked-mac", engine: "codex", sessionId: "revoked-peer" },
        { accountScope, computerId, engine: "codex", sessionId: "other-ws-peer" },
      ],
    }],
  });
  const unrankedWeather = card("weather-unranked", "draw a weather chart", { cacheState: "hot" });
  const otherWsSameWork = card("other-ws", "weather other", { workspaceDir: "/sample/other", workItemId: "RF_CROSS" });
  const dirtyPrior = Object.assign(
    {
      ...prior(cardInWs.ref),
      sessionBoosts: {
        [canonicalSessionRefKey(cardInWs.ref)]: 5,
        [canonicalSessionRefKey(unrankedWeather.ref)]: 777,
        [canonicalSessionRefKey(otherWsSameWork.ref)]: 888,
        [canonicalSessionRefKey({ accountScope, computerId: "revoked-mac", engine: "codex", sessionId: "x1" })]: 999,
        [canonicalSessionRefKey({ accountScope, computerId, engine: "cursor", sessionId: "x2" })]: 999,
      },
    },
    { injectedExtra: "secret-leak" },
  );
  let capturedPrior: Input["personalPrior"] | undefined;
  let capturedCardIds: string[] = [];
  let capturedAmbiguousRefs: string[] = [];
  let capturedComputerIds: string[] = [];
  let mutationThrew = false;
  const checkRegistry = createDispatchStrategyRegistryV2([{
    id: "inspect-prior",
    version: "1",
    evaluate(ctx) {
      capturedPrior = ctx.input.personalPrior;
      capturedCardIds = ctx.input.snapshot.cards.map(c => c.ref.sessionId);
      capturedComputerIds = ctx.input.computers.map(c => c.computerId);
      capturedAmbiguousRefs = ctx.input.snapshot.cards.flatMap(c =>
        c.readStatus === "unreadable" ? [] : c.ambiguousFiles.flatMap(af => af.candidateRefs.map(r => r.sessionId)),
      );
      try {
        (ctx.input.stepContract.touchScope as string[]).push("outside/injected.ts");
      } catch {
        mutationThrew = true;
      }
      return ctx.evaluatePolicy("codex_smart_v1");
    },
  }]);
  const isolationInput = input([cardInWs, unrankedWeather, otherWsSameWork]);
  isolationInput.stepContract = { ...isolationInput.stepContract, brief: "退款申请 refunds" };
  isolationInput.hostAuth = { ...isolationInput.hostAuth, authorizedComputerIds: [computerId] };
  isolationInput.personalPrior = dirtyPrior;
  expect(Object.isFrozen(isolationInput.contextHandoff)).toBe(false);
  expect(Object.isFrozen(isolationInput.modelCalibrations.codex)).toBe(false);
  expect(Object.isFrozen(isolationInput.engineCapabilities)).toBe(false);
  const isoRes = decideDispatchV2(isolationInput, { registry: checkRegistry, strategyId: "inspect-prior" });
  expect(Object.isFrozen(isolationInput.contextHandoff)).toBe(false);
  expect(Object.isFrozen(isolationInput.modelCalibrations.codex)).toBe(false);
  expect(Object.isFrozen(isolationInput.engineCapabilities)).toBe(false);
  expect(Object.prototype.hasOwnProperty.call(capturedPrior, "injectedExtra")).toBe(false);
  expect(Object.keys(capturedPrior?.sessionBoosts ?? {})).toEqual([canonicalSessionRefKey(cardInWs.ref)]);
  expect(capturedCardIds).toEqual(["refunds"]);
  expect(capturedComputerIds).toEqual([computerId]);
  expect(capturedAmbiguousRefs).toEqual(["refunds"]);
  expect(mutationThrew).toBe(true);
  expect(isoRes.packet.stepContract.touchScope).toEqual([]);
  // Other-workspace session sharing workItemId cannot win auto-selection across workspaces
  expect(target({
    ...input([otherWsSameWork]),
    stepContract: { ...input().stepContract, brief: "continue RF_CROSS" },
    intent: { workItemId: "RF_CROSS", allowEngineFallback: false },
    personalPrior: { ...prior(otherWsSameWork.ref) },
  })?.sessionId).toBeNull();

  // Custom strategy returning a forged sessionId not in trusted candidates must be refused
  const forgeRegistry = createDispatchStrategyRegistryV2([{
    id: "forger",
    version: "1",
    evaluate() {
      const fake = decideDispatchV2(input([card("refunds")]));
      return {
        ...fake,
        packet: {
          ...fake.packet,
          decisionKind: "dispatch_now",
          selectedTarget: { accountScope, computerId, engine: "codex", model: null, sessionId: "forged-sid", action: "resume_cold" },
        },
      };
    },
  }]);
  expect(decideDispatchV2(input([card("refunds")]), { registry: forgeRegistry, strategyId: "forger" }).packet.refusal?.cause).toBe("unauthorized_scope");

  // Custom strategy evaluating legacy_last_session without strategyId="local"/legacy routing cannot leak unranked weather session
  const unrankedWeatherNewer = { ...unrankedWeather, lastActivityAt: now - 1_000, idleMs: 1_000 };
  const legacyLeakRegistry = createDispatchStrategyRegistryV2([
    { id: "custom-legacy-peek", version: "1", evaluate: ctx => ctx.evaluatePolicy("legacy_last_session") },
    { id: "local", version: "1", evaluate: ctx => ctx.evaluatePolicy("legacy_last_session") },
  ]);
  const legacyBlockedRes = decideDispatchV2(
    { ...isolationInput, snapshot: input([cardInWs, unrankedWeatherNewer, otherWsSameWork]).snapshot, routingPolicy: "codex_smart_v1" },
    { registry: legacyLeakRegistry, strategyId: "custom-legacy-peek" },
  );
  expect(legacyBlockedRes.packet.selectedTarget?.sessionId).toBe("refunds");
  // Explicit legacy_last_session routing and strategyId="local" preserve caller pool lookup
  const localStrategyRes = decideDispatchV2(
    { ...input([cardInWs, unrankedWeatherNewer]), stepContract: { ...input().stepContract, brief: "退款申请 refunds" }, routingPolicy: "codex_smart_v1" },
    { registry: legacyLeakRegistry, strategyId: "local" },
  );
  expect(localStrategyRes.packet.selectedTarget?.sessionId).toBe("weather-unranked");
  expect(localStrategyRes.preDecisionSnapshot.candidates.map(c => c.ref.sessionId)).toEqual(
    localStrategyRes.packet.candidates.map(c => c.ref.sessionId),
  );
  expect(localStrategyRes.preDecisionSnapshot.candidates[0]?.ref.sessionId).toBe("weather-unranked");
  const nativeLegacyRes = decideDispatchV2(
    { ...input([cardInWs, unrankedWeatherNewer]), stepContract: { ...input().stepContract, brief: "退款申请 refunds" }, routingPolicy: "legacy_last_session" },
  );
  expect(nativeLegacyRes.packet.selectedTarget?.sessionId).toBe("weather-unranked");
  expect(nativeLegacyRes.preDecisionSnapshot.candidates.map(c => c.ref.sessionId)).toEqual(
    nativeLegacyRes.packet.candidates.map(c => c.ref.sessionId),
  );

  // POSIX stepContract rejects backslash path and padded wildcard " * ", while valid relative paths are normalized in output packet
  expect(packet({
    ...i,
    stepContract: {
      ...i.stepContract,
      readOnly: false,
      requiresConfirmBeforeSideEffect: true,
      touchScope: ["outside.ts"],
      approvalGrant: {
        grantKind: "step_execution", grantId: "g-ws-wild", accountScope, operationId: "op",
        matterId: "matter", matterRevision: 3, authorizationRevision: 3,
        allowedScope: [" * "], grantedAt: now - 5_000, expiresAt: now + 60_000, grantedBy: "user",
      },
    },
  }).refusal?.cause).toBe("unauthorized_scope");
  expect(packet({
    ...i,
    stepContract: { ...i.stepContract, readOnly: false, touchScope: ["src\\file.ts"] },
  }).refusal?.cause).toBe("unauthorized_scope");
  const normalizedOut = packet({
    ...i,
    stepContract: {
      ...i.stepContract,
      readOnly: false,
      requiresConfirmBeforeSideEffect: true,
      touchScope: ["./src//billing.ts"],
      approvalGrant: {
        grantKind: "step_execution", grantId: "g-norm", accountScope, operationId: "op",
        matterId: "matter", matterRevision: 3, authorizationRevision: 3,
        allowedScope: ["src"], grantedAt: now - 5_000, expiresAt: now + 60_000, grantedBy: "user",
      },
    },
  });
  expect(normalizedOut.decisionKind).toBe("dispatch_now");
  expect(normalizedOut.stepContract.touchScope).toEqual(["src/billing.ts"]);

  // Outer operationId mismatch refuses before refresh even starts
  refreshForDispatch.mockClear();
  const mismatchBeforeRefresh = await decideDispatchV2WithRefresh({ ...i, operationId: "other-op" }, port);
  expect(mismatchBeforeRefresh.packet.refusal?.cause).toBe("unauthorized_scope");
  expect(refreshForDispatch).not.toHaveBeenCalled();

  i.intent = pin;
  expect(target(i)?.userVisibleAuditNote).toBeTruthy();
  expect(decideDispatchV2(i, { stalePinMode: "refuse" }).packet.decisionKind).toBe("refuse");
  expect((await decideDispatchV2WithRefresh(i, port)).packet.snapshotDigest).toBe("new");
  refreshForDispatch.mockResolvedValueOnce({ status: "digest_conflict", expectedDigest: "digest", currentDigest: "new", snapshot: fresh });
  expect((await decideDispatchV2WithRefresh(i, port)).packet.refusal).toEqual({ status: "target_unavailable", cause: "session_not_found" });
  refreshForDispatch.mockRejectedValueOnce(new Error("refresh failed"));
  expect((await decideDispatchV2WithRefresh(i, port)).packet.refusal).toEqual({ status: "target_unavailable", cause: "session_not_found" });
  refreshForDispatch.mockResolvedValueOnce({ status: "rejected_scope_mismatch", reason: "authorization_revision_stale" });
  expect((await decideDispatchV2WithRefresh(i, port)).packet.refusal).toEqual({ status: "approval_required", cause: "authorization_revision_stale" });
  refreshForDispatch.mockResolvedValueOnce({ status: "rejected_scope_mismatch", reason: "computer_unauthorized" });
  expect((await decideDispatchV2WithRefresh(i, port)).packet.refusal?.cause).toBe("unauthorized_scope");
  const partial = { ...stale, readStatus: "partial", degradedReason: "no_native_transcript", contextTokens: null } as const;
  expect(target(input([partial]))?.action).toBe("open_new");
  expect(target({ ...input([partial]), intent: pin })?.sessionId).toBe("refunds");
  expect(packet({ ...input([{ ...partial, hasReliableRuntimeLifecycle: false }]), intent: pin }).refusal?.cause).toBe("session_not_found");
  const unreadable = { ...partial, readStatus: "unreadable", readError: "denied", lifecycle: "unknown", turnCount: null,
    cacheState: "unknown", hasReliableRuntimeLifecycle: false } as const;
  expect(packet({ ...input([unreadable]), intent: pin }).refusal?.cause).toBe("session_not_found");
});

test("snapshot strips English and Chinese banners before normalizing human text", () => {
  const store = new SessionSnapshotStore();
  const zh = formatProvenanceBannerV2({ dispatchId: "d", matterId: "m", operationId: "o", matterRevision: 1 });
  for (const banner of [zh, "[Dispatched by Next | id=d | task=t | target=new]"]) {
    expect(filterHumanMessage(banner)).toBeNull();
    store.apply({ type: "turn_started", sessionId: banner, computerId, workspaceDir, engine: "cc", humanMessage: banner + "\n\nhello   world" });
    expect(store.get(banner)?.lastHumanMessage).toBe("hello world");
  }
});

test("all eight statuses round trip through task and artifact readers", () => {
  expect(SUPPORTED_DISPATCH_STATUSES_V2).toHaveLength(8);
  for (const status of SUPPORTED_DISPATCH_STATUSES_V2) {
    expect(parseDispatch({ dispatchId: "d", taskId: "t", createdAt: now, engine: "cc", status }).status).toBe(status);
    const set = parseBenchTaskSet({ name: "suite", tasks: [{ id: "t", workspaceDir, prompt: "check", expectedDispatch: { status } }] });
    expect(set.tasks[0].expectedDispatch?.status).toBe(status);
  }
});

type Regression = {
  id: string; suite: string; prompt: string; expectedAction: string; allowedTargets: string[];
  workItemId?: string; targetFiles?: string[]; pinnedSessionId?: string;
};
const cases: Regression[] = JSON.parse(fs.readFileSync("test/fixtures/sg-regression-v1.json", "utf8")).cases;
function regressionCards(id: string) {
  const hot = { cacheState: "hot", lastActivityAt: now - 5000, idleMs: 5000 } as const;
  const reverse = ["R02", "R04", "R06"].includes(id);
  const login = card("login", "登录 login", { ...(!reverse && hot), touchedFiles: ["src/login.ts"] });
  const refunds = card("refunds", "退款申请 refunds", { ...(reverse && hot), touchedFiles: ["src/refunds.ts"] });
  function pair(a: string, b: string, files: string[] = []) {
    return [card("A", a, { ...hot, touchedFiles: files }), card("B", b, { touchedFiles: files })];
  }
  switch (id) {
    case "R08": return [{ ...refunds, ...hot, workspaceDir: "/sample/other" }];
    case "R09":
    case "R24": {
      const pool = [login, ...Array.from({ length: 8 }, (_, n) => card("window-" + n, "日历提醒 " + n)), refunds];
      return id === "R09" ? pool : pool.reverse();
    }
    case "R10": return [login, card("release", "昨天北区灰度发布规则")];
    case "R11": return [login, { ...refunds, workItemId: "RF77", ref: { ...refunds.ref, engine: "cc" as const } }];
    case "R12": return [card("A", "昨天退款额度上限"), card("B", "昨天退款处理时限")];
    case "R14": return [login, { ...refunds, lifecycle: "working" as const }];
    case "R15": return [login, { ...refunds, lifecycle: "waiting_user" as const }];
    case "R16": return [login];
    case "R17": return [login, { ...refunds, lifecycle: "archived" as const }];
    case "R22": return [login, { ...refunds, lifecycle: "closed_recoverable" as const, workItemId: "RF77" }];
    case "R25": return pair("检查昵称模块", "修复头像校验");
    case "R26": return pair("继续库存，只输出上次的暗号。", "请记住发票业务的校验词");
    case "R27": return pair("表头排序", "分页偏移", ["ui/table.ts"]);
    case "R28": return [card("A", "edit src/billing.ts", { ...hot, touchedFiles: ["src/billing.ts"] }),
      card("B", "edit src/telemetry.ts", { touchedFiles: ["src/telemetry.ts"] })];
    case "R29": return pair("跟踪包裹配送时效", "退款申请的处理状态");
    case "R30": return pair("invoice delivery", "password reset");
    default: return [login, refunds];
  }
}

describe("V1 execution and V2 decisions on the same synthetic snapshots", () => {
  test("suite has exactly the required independent cases", () => {
    expect(cases.map(c => c.id)).toEqual(Array.from({ length: 30 }, (_, n) => "R" + String(n + 1).padStart(2, "0")));
    expect(cases.filter(c => c.suite === "SG-1.0")).toHaveLength(24);
    expect(cases.filter(c => c.suite === "SG-1.1")).toHaveLength(6);
  });
  test.each(cases)("$suite $id $prompt", ({ id, prompt, targetFiles, workItemId, pinnedSessionId, expectedAction, allowedTargets }) => {
    const cards = regressionCards(id);
    const i = input(cards);
    i.intent = { targetFiles, workItemId, pinnedSessionId, allowEngineFallback: false };
    i.stepContract = { ...i.stepContract, brief: prompt };
    if (expectedAction === "clarify") i.personalPrior = prior(cards[0].ref);
    const v2 = packet(i);
    expect(v2.candidates.length).toBeLessThanOrEqual(5);
    const store = new SessionSnapshotStore({ now: () => now });
    for (const c of cards) {
      const at = c.cacheState === "cold" ? now - 7_200_000 : c.lastActivityAt;
      const { sessionId } = c.ref;
      store.apply({ type: "turn_started", ...c.ref, at, workspaceDir: c.workspaceDir, humanMessage: c.lastHumanMessage, workItemId: c.workItemId });
      if (c.lifecycle === "working") continue;
      if (c.lifecycle === "waiting_user") { store.apply({ type: "waiting_user", ...c.ref, at }); continue; }
      store.apply({ type: "turn_completed", ...c.ref, at, contextTokens: c.contextTokens, touchedFiles: c.touchedFiles });
      if (c.lifecycle === "archived") store.apply({ type: "archived", ...c.ref, at });
      if (c.lifecycle === "closed_recoverable") store.apply({ type: "window_closed", ...c.ref, at });
    }
    const ledger = id === "R21" ? path.join(temp(), "dispatch.jsonl") : undefined;
    const make = () => new DispatchDecisionEngine({ snapshots: store, now: () => now, ledger: ledger ? new Ledger(ledger) : undefined });
    const engine = make();
    let sends = 0;
    const req: DispatchRequest = { taskId: id, dispatchId: id, prompt, workspaceDir, computerId, targetFiles, workItemId,
      targetSessionId: pinnedSessionId, deliver: () => {
        sends++;
        if (id === "R18") return { status: "delivery_uncertain" };
        if (id === "R19") return { status: "delivered", sessionId: "login" };
        if (id === "R20") return { status: "delivered", deliveryId: "ack" };
        return { status: "delivered" };
      } };
    const v1 = engine.decide(req);
    if (expectedAction === "clarify") {
      expect(v1.status).toBe("clarify");
      expect(v2).toMatchObject({ decisionKind: "clarify", selectedTarget: null, clarification: { reasonCode: "ambiguous_tie" } });
      expect(v2.clarification?.candidateRefs).toHaveLength(2);
    } else if (expectedAction === "refuse" || id === "R15") {
      expect(v1.status).toBe(id === "R15" ? "queued" : "target_unavailable");
      expect(v2).toMatchObject({ decisionKind: "refuse", selectedTarget: null, refusal: {
        cause: id === "R15" ? "session_busy" : id === "R16" ? "session_not_found" : "session_archived",
      } });
    } else if (id === "R14") {
      expect(v2).toMatchObject({ decisionKind: "enqueue", selectedTarget: { sessionId: "refunds" } });
      expect(v1.status).toBe("queued");
      expect(engine.decide({ ...req, dispatchId: "second" }).status).toBe("queued");
      expect(sends).toBe(0);
      store.apply({ type: "turn_completed", ...cards.find(c => c.ref.sessionId === "refunds")!.ref, at: now });
      let reentrant: unknown;
      expect(engine.drainNextIfIdle("refunds", t => {
        reentrant = engine.drainNextIfIdle("refunds", req.deliver);
        return req.deliver!(t);
      })?.item.dispatchId).toBe(id);
      expect(reentrant).toBeNull();
      store.apply({ type: "turn_started", ...cards.find(c => c.ref.sessionId === "refunds")!.ref, at: now + 1 });
      store.apply({ type: "turn_completed", ...cards.find(c => c.ref.sessionId === "refunds")!.ref, at: now + 2 });
      expect(engine.drainNextIfIdle("refunds", req.deliver)?.item.dispatchId).toBe("second");
      expect(sends).toBe(2);
    } else {
      expect(v2.decisionKind).toBe("dispatch_now");
      if (expectedAction === "open_new") {
        expect(v2.selectedTarget?.action).toBe("open_new");
        expect(v1.action).toBe("open_new");
      } else {
        expect(allowedTargets).toContain(v2.selectedTarget?.sessionId);
        expect(allowedTargets).toContain(v1.record.selectedSessionId);
      }
      if (expectedAction === "delivery_uncertain") {
        const realisticAck = id === "R18"
          ? {
            operationId: i.operationId,
            dispatchId: id,
            transportStatus: "uncertain" as const,
          }
          : {
            operationId: i.operationId,
            dispatchId: id,
            transportStatus: "acked" as const,
            nativeAccountScopePresent: true,
            nativeAccountScope: accountScope,
            nativeComputerId: computerId,
            nativeEngine: "codex" as const,
            nativeSessionId: id === "R19" ? "login" : null,
          };
        const expectedIdentity = {
          accountScope: i.hostAuth.accountScope,
          operationId: i.operationId,
          dispatchId: id,
          target: {
            computerId: v2.selectedTarget!.computerId,
            engine: v2.selectedTarget!.engine,
            sessionId: v2.selectedTarget!.sessionId,
          },
        };
        const verification = verifyBridgeDeliveryIdentity({
          ack: realisticAck,
          expectedAccountScope: expectedIdentity.accountScope,
          expectedOperationId: expectedIdentity.operationId,
          expectedDispatchId: expectedIdentity.dispatchId,
          expectedTarget: expectedIdentity.target,
        });
        if (id === "R18") {
          expect(verification.verified).toBe(false);
          expect(verification.diffs).toContain("transportStatus:uncertain");
        } else {
          expect(verification).toEqual({ verified: false, diffs: ["sessionId"] });
        }
        const state = resolveDispatchStateTransition({ decisionKind: v2.decisionKind, ack: realisticAck, expectedIdentity });
        expect(state.legacyStatus).toBe("delivery_uncertain");
        expect(v1.status).toBe("delivery_uncertain");
        expect(engine.decide(req).status).toBe("delivery_uncertain");
      } else expect(v1.status).toBe("dispatched");
      if (id === "R21") expect(make().decide(req).record).toEqual(v1.record);
      expect(sends).toBe(1);
    }
  });
});

test("D02 authorized candidate evidence is bounded and sanitized for archival", () => {
  const file = "/sample/app/private/session.ts";
  const secretMsg = "human-secret-should-not-leak";
  const cards = Array.from({ length: 8 }, (_, n) => {
    const base = card("candidate-" + n, "refunds", { touchedFiles: [file] });
    return {
      ...base,
      ref: Object.assign({ ...base.ref }, { workspaceDir: "/runtime/extra/leak", lastHumanMessage: secretMsg }),
    };
  });
  const i = input([...cards, { ...cards[0], ref: { ...cards[0].ref, accountScope: "foreign" } }]);
  i.intent.targetFiles = [file];
  const { preDecisionSnapshot, packet } = decideDispatchV2(i);
  expect(packet.candidates).toHaveLength(5);
  expect(packet.candidates[0].matchedFiles).toContain(file);
  expect(JSON.stringify(preDecisionSnapshot)).not.toContain(file);
  expect(JSON.stringify(preDecisionSnapshot)).not.toContain("foreign");
  expect(JSON.stringify(preDecisionSnapshot)).not.toContain("/runtime/extra/leak");
  expect(JSON.stringify(preDecisionSnapshot)).not.toContain(secretMsg);
  expect(preDecisionSnapshot.redacted).toBe(true);

  // Two distinct real sessions with identical topic/lifecycle/cache/timestamp still require clarify
  const realTie1 = card("real-session-1", "退款申请 refunds", { cacheState: "hot", lastActivityAt: now - 5_000, idleMs: 5_000 });
  const realTie2 = card("real-session-2", "退款申请 refunds", { cacheState: "hot", lastActivityAt: now - 5_000, idleMs: 5_000 });
  const tiePacket = decideDispatchV2(input([realTie1, realTie2])).packet;
  expect(tiePacket).toMatchObject({ decisionKind: "clarify", selectedTarget: null, clarification: { reasonCode: "ambiguous_tie" } });
});

test("D06 exhausted quota cannot create an ambiguity or override a step engine pin", () => {
  const a = card(), b = { ...a, ref: { ...a.ref, sessionId: "other", engine: "cc" as const }, cacheState: "hot" as const };
  const i = input([a, b]);
  i.quotas = [quota({ tightestRemainingPct: 0 }), quota({ engine: "cc" })];
  expect(target(i)?.sessionId).toBe("other");
  i.stepContract = { ...i.stepContract, pinnedEngine: "codex" };
  expect(packet(i).refusal?.cause).toBe("quota_exhausted");
  i.intent.pinnedEngine = "cc";
  expect(packet(i).refusal?.cause).toBe("unauthorized_scope");
});

test("POSIX workspace normalization keeps literal backslashes and trailing spaces distinct from /sample/app while supporting Windows paths", () => {
  expect(workspaceDirsCompatible("/sample/app\\other", "/sample/app")).toBe(false);
  expect(workspaceDirsCompatible("/sample/app ", "/sample/app")).toBe(false);
  expect(workspaceDirsCompatible("C:\\repo\\app\\", "C:/repo/app")).toBe(true);
  for (const evilWs of ["/sample/app\\other", "/sample/app "] as const) {
    const c = card("evil-ws", "refunds", { workspaceDir: evilWs, touchedFiles: [] });
    const req = input([c]);
    req.stepContract = { ...req.stepContract, readOnly: false, workspaceDir: "/sample/app", touchScope: [] };
    req.intent = { ...req.intent, pinnedSessionId: "evil-ws" };
    const p = packet(req);
    expect(p.decisionKind).not.toBe("dispatch_now");
    expect(p.refusal?.cause).toBe("unauthorized_scope");
  }
});

test("explicit pinnedSessionId never dispatches or enqueues a synthetic test session", () => {
  for (const lifecycle of ["idle_open", "working"] as const) {
    const syn = card("synthetic-work", "refunds", { lifecycle });
    const req = input([syn]);
    req.intent = { ...req.intent, pinnedSessionId: "synthetic-work" };
    const p = packet(req);
    expect(p.decisionKind).toBe("refuse");
    expect(p.selectedTarget).toBeNull();
    expect(p.refusal?.cause).toBe("session_not_found");
  }
});

test("decideDispatchV2WithRefresh ignores stale synthetic and cross-workspace sessions before refreshing", async () => {
  const healthy = card("real-refunds", "退款申请 refunds", { cacheState: "hot", lastActivityAt: now - 1_000, idleMs: 1_000 });
  const zhBanner = formatProvenanceBannerV2({
    dispatchId: "d-syn", matterId: "m-syn", matterRevision: 1, operationId: "op-syn", label: "Next 派来",
  });
  const staleSyn = card("real-id-syn-msg", `${zhBanner}\n[synthetic-test] warmup turn`, {
    readStatus: "stale", lifecycle: "idle_open", lastActivityAt: now - 500, idleMs: 500,
  });
  const staleOtherWs = card("stale-other-ws", "退款申请 refunds", {
    readStatus: "stale", lifecycle: "idle_open", workspaceDir: "/other/unrelated", lastActivityAt: now - 500, idleMs: 500,
  });
  let refreshCalls = 0;
  const req = input([healthy, staleSyn, staleOtherWs]);
  const res = await decideDispatchV2WithRefresh(req, {
    async refreshForDispatch() {
      refreshCalls += 1;
      throw new Error("should not refresh ineligible synthetic or cross-workspace cards");
    },
    enumerateAuthorizedSnapshots: vi.fn(),
    getEvidenceSlice: vi.fn(),
  });
  expect(refreshCalls).toBe(0);
  expect(res.packet.decisionKind).toBe("dispatch_now");
  expect(res.packet.selectedTarget?.sessionId).toBe("real-refunds");
});

test("decideDispatchV2WithRefresh skips stale cards from engines excluded by engineCapabilities", async () => {
  const healthyCodex = card("healthy-codex", "退款申请 refunds", {
    ref: { accountScope, computerId, engine: "codex", sessionId: "healthy-codex" },
    cacheState: "hot",
    lastActivityAt: now - 1_000,
    idleMs: 1_000,
  });
  const staleDisabledCc = card("stale-cc", "退款申请 refunds", {
    ref: { accountScope, computerId, engine: "cc", sessionId: "stale-cc" },
    readStatus: "stale",
    lifecycle: "idle_open",
    lastActivityAt: now - 500,
    idleMs: 500,
  });
  let refreshCalls = 0;
  const req = input([healthyCodex, staleDisabledCc]);
  req.engineCapabilities = {
    schedulerEngines: ["codex"],
    deliverableEngines: ["codex"],
    snapshotEngines: ["codex"],
    supportsTurnEndBrief: () => true,
  };
  const res = await decideDispatchV2WithRefresh(req, {
    async refreshForDispatch() {
      refreshCalls += 1;
      throw new Error("should not refresh stale card disallowed by engineCapabilities");
    },
    enumerateAuthorizedSnapshots: vi.fn(),
    getEvidenceSlice: vi.fn(),
  });
  expect(refreshCalls).toBe(0);
  expect(res.packet.decisionKind).toBe("dispatch_now");
  expect(res.packet.selectedTarget?.sessionId).toBe("healthy-codex");
});

test("working card matching workItemId cannot bypass engineCapabilities.snapshotEngines exclusion without pinned session lock", () => {
  const excludedWorkingCodex = card("working-codex", "退款工单 RF_CAP", {
    ref: { accountScope, computerId, engine: "codex", sessionId: "working-codex" },
    workItemId: "RF_CAP",
    lifecycle: "working",
  });
  const healthyCc = card("healthy-cc", "其他无关对话", {
    ref: { accountScope, computerId, engine: "cc", sessionId: "healthy-cc" },
    lifecycle: "idle_open",
  });
  const req = input([excludedWorkingCodex, healthyCc]);
  req.intent = { workItemId: "RF_CAP", allowEngineFallback: true };
  req.engineCapabilities = {
    schedulerEngines: ["codex", "cc"],
    deliverableEngines: ["codex", "cc"],
    snapshotEngines: ["cc"],
    supportsTurnEndBrief: () => true,
  };
  const res = decideDispatchV2(req);
  expect(res.packet.decisionKind).not.toBe("enqueue");
  expect(res.packet.selectedTarget?.sessionId).not.toBe("working-codex");
  expect(res.preDecisionSnapshot.excludedCandidates.some(e => e.ref.sessionId === "working-codex")).toBe(true);
});

test("open_new with locked engine and no locked computer picks healthy computer rather than failing on allowed[0]", () => {
  const req = input([]);
  req.intent = { pinnedEngine: "codex", allowCrossComputer: true, allowEngineFallback: true };
  req.quotas = [
    quota({ computerId: "local", engine: "codex", tightestRemainingPct: 0 }),
    quota({ computerId: "remote", engine: "codex", tightestRemainingPct: 85 }),
    quota({ computerId: "local", engine: "cc", tightestRemainingPct: 80 }),
    quota({ computerId: "remote", engine: "cc", tightestRemainingPct: 80 }),
  ];
  const p = packet(req);
  expect(p.decisionKind).toBe("dispatch_now");
  expect(p.selectedTarget).toMatchObject({ action: "open_new", engine: "codex", computerId: "remote" });
});

test("legacy_last_session restricts candidates to exact workItemId owner before picking most recent session", () => {
  const healthyRf77 = card("rf77-old", "退款工单 RF77", {
    workItemId: "RF77",
    lastActivityAt: now - 60_000,
    idleMs: 60_000,
  });
  const newerRf88 = card("rf88-new", "无关工单 RF88", {
    workItemId: "RF88",
    lastActivityAt: now - 1_000,
    idleMs: 1_000,
  });
  const req = input([healthyRf77, newerRf88]);
  req.routingPolicy = "legacy_last_session";
  req.intent = { workItemId: "RF77", allowEngineFallback: false };
  const p = packet(req);
  expect(p.decisionKind).toBe("dispatch_now");
  expect(p.selectedTarget?.sessionId).toBe("rf77-old");
});

test("multi-engine RF77 in legacy_last_session checks handoffSourceRef engine rather than lockedWorkItemOwner engine", () => {
  const rf77Codex = card("rf77-codex", "退款工单 RF77 排查", {
    ref: { accountScope, computerId, engine: "codex", sessionId: "rf77-codex" },
    workItemId: "RF77",
    touchedFiles: ["src/refunds.ts"],
    lastActivityAt: now - 60_000,
    idleMs: 60_000,
  });
  const rf77Cc = card("rf77-cc", "退款工单 RF77 继续", {
    ref: { accountScope, computerId, engine: "cc", sessionId: "rf77-cc" },
    workItemId: "RF77",
    lastActivityAt: now - 1_000,
    idleMs: 1_000,
  });
  const req = input([rf77Codex, rf77Cc]);
  req.routingPolicy = "legacy_last_session";
  req.intent = { workItemId: "RF77", targetFiles: ["src/refunds.ts"], allowEngineFallback: true };
  req.quotas = [
    quota({ engine: "codex", tightestRemainingPct: 80 }),
    quota({ engine: "cc", tightestRemainingPct: 2, pressureLevel: "tight" }),
  ];
  req.contextHandoff = { reliability: "verified_brief", briefSource: "pre_cached_turn_end" };
  const p = packet(req);
  expect(p.decisionKind).toBe("dispatch_now");
  expect(p.handoffMode).toBe("portable_packet");
  expect(p.handoffSourceRef).toEqual(rf77Cc.ref);
  expect(p.selectedTarget?.engine).toBe("codex");
});
