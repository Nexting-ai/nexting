// Automated benchmark verification for Node 10 EVO-SYN-1.0 (36 synthetic multi-account/device/project cases):
// P1 positive generalization (12), P2 anti-overfitting & isolation (12), P3 Track B A1/B2/C1 guardrails (12).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  applyConsentSelection,
  attributeEarliestFault,
  clearLocalPreferenceData,
  createControlledRecipeState,
  createEmptyConsentState,
  createEmptyLocalPreferenceState,
  createLocalPreferenceReadPort,
  DispatchDecisionEngine,
  evaluateConsentGate,
  evaluateLocalPreferenceAdjustments,
  extractDesensitizedFeatures,
  promoteRecipeCanaryToActive,
  promoteRecipeToCanary,
  proposeControlledRecipe,
  recordRecipeCanaryObservation,
  recordVerifiedCorrection,
  revokeLocalCorrection,
  SessionSnapshotStore,
  setScopeActivationState,
  summarizeShadowPairedMetrics,
  validateControlledRecipe,
  verifyRecipeAuditChain,
  type ConsentScopeKey,
  type ShadowObservation,
} from "../../src/index.js";

type P1Case = {
  id: string;
  scope: ConsentScopeKey;
  clusterId: string;
  prompt: string;
  preferredSession: string;
  rejectedSession: string;
  dayOffset: number;
  style?: string;
};

type EvoSynFixture = {
  suiteId: string;
  topology: { accounts: string[]; devices: string[]; projects: string[] };
  p1PositiveGeneralization: P1Case[];
  p2AntiOverfitAndIsolation: { id: string; kind: string; description: string }[];
  p3TrackBRecipeGuardrails: { id: string; rule: string; targetKind?: string; instruction?: string; expectedRejection?: string; expectedStatus?: string; expectedIsolation?: boolean }[];
};

const FIXTURE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "evolution",
  "evo-syn-1.0.json",
);

const BASE_TIME = 1_780_000_000_000;
const DAY = 86_400_000;

// Canonical session context hints per synthetic session ID
const SESSION_CONTEXT: Record<string, { text: string; files: string[]; baseScore: number }> = {
  "sess-refund": { text: "退款 退货 返款 refund chargeback 审核", files: ["src/billing/refund.ts"], baseScore: 52 },
  "sess-login": { text: "登录 认证 login oauth 会话令牌", files: ["src/auth/login.ts"], baseScore: 56 },
  "sess-progress": { text: "订单进度 排期 里程碑 progress milestone ETA", files: ["src/orders/progress.ts"], baseScore: 50 },
  "sess-shipping": { text: "订单发货 物流 运单 shipping fulfillment", files: ["src/orders/shipping.ts"], baseScore: 55 },
  "sess-auth-oauth": { text: "登录 鉴权 oauth signin session-token refresh", files: ["src/auth/oauth.ts"], baseScore: 51 },
  "sess-auth-ui": { text: "登录 界面 弹窗 样式 modal theme", files: ["src/auth/modal.css"], baseScore: 56 },
  "sess-report-export": { text: "报表 统计 CSV 导出 summary analytics report export", files: ["src/analytics/export.ts"], baseScore: 50 },
  "sess-search-index": { text: "搜索 检索 索引 search index query", files: ["src/analytics/search.ts"], baseScore: 55 },
  "sess-invoice-billing": { text: "发票 开票 税票 结算 invoice billing settlement", files: ["src/ops/invoice.ts"], baseScore: 51 },
  "sess-alert-push": { text: "推送 告警 提醒 push alert notification", files: ["src/ops/alerts.ts"], baseScore: 56 },
};

describe("Node 10 EVO-SYN-1.0 (36-case self-learning & guardrail benchmark)", () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as EvoSynFixture;

  test("fixture contains exactly 36 cases (12 P1 + 12 P2 + 12 P3) spanning 3 accounts x 2 devices x 4 projects", () => {
    expect(fixture.suiteId).toBe("EVO-SYN-1.0");
    expect(fixture.topology.accounts.length).toBe(3);
    expect(fixture.topology.devices.length).toBe(2);
    expect(fixture.topology.projects.length).toBe(4);
    expect(fixture.p1PositiveGeneralization.length).toBe(12);
    expect(fixture.p2AntiOverfitAndIsolation.length).toBe(12);
    expect(fixture.p3TrackBRecipeGuardrails.length).toBe(12);
  });

  test("P1 (12 cases): past corrections generalize across days, ticket numbers, paraphrases (R29), and cross-lingual prompts (R30) with >= +15pp net gain and 0 shadow side effects", () => {
    let consent = createEmptyConsentState();
    let prefState = createEmptyLocalPreferenceState();

    // Opt in each scope in the topology
    const allScopes: ConsentScopeKey[] = [
      { accountScopeId: "acct-alpha", deviceScopeId: "dev-mac-1", projectScopeId: "proj-commerce" },
      { accountScopeId: "acct-alpha", deviceScopeId: "dev-mac-1", projectScopeId: "proj-auth" },
      { accountScopeId: "acct-beta", deviceScopeId: "dev-linux-2", projectScopeId: "proj-analytics" },
      { accountScopeId: "acct-gamma", deviceScopeId: "dev-mac-1", projectScopeId: "proj-ops" },
    ];
    for (const acct of fixture.topology.accounts) {
      consent = applyConsentSelection(consent, {
        accountScopeId: acct,
        action: "select_tier",
        tier: "local_only",
        noticeVersion: "notice-v1",
        projectScopes: allScopes.filter(s => s.accountScopeId === acct),
        nowMs: BASE_TIME,
      }).state;
    }

    // Seed one past-period verified correction per distinct (scope, preferredSession, rejectedSession) pair at Day 0.
    const seededPairs = new Set<string>();
    for (const c of fixture.p1PositiveGeneralization) {
      const pairKey = `${c.scope.accountScopeId}::${c.scope.projectScopeId}::${c.preferredSession}::${c.rejectedSession}`;
      if (seededPairs.has(pairKey)) continue;
      seededPairs.add(pairKey);

      const at = BASE_TIME + 1000;
      const gate = evaluateConsentGate(consent, { channel: "local_learning", scope: c.scope, eventAtMs: at });
      const attr = attributeEarliestFault(
        {
          attributionId: `seed-attr-${seededPairs.size}`,
          dispatchId: `seed-dsp-${seededPairs.size}`,
          capturedAtMs: at,
          routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: c.rejectedSession, expectedSlotIds: [c.preferredSession], action: "resume_hot", expectedTargetInCandidatePool: true },
          dispatch: { refId: "x", digest: "dx", receiptVerified: true },
          userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
        },
        gate,
      );
      const prefCtx = SESSION_CONTEXT[c.preferredSession]!;
      const rejCtx = SESSION_CONTEXT[c.rejectedSession]!;
      const prefFeats = extractDesensitizedFeatures({ text: prefCtx.text, files: prefCtx.files });
      const rejFeats = extractDesensitizedFeatures({ text: rejCtx.text, files: rejCtx.files });
      const recRes = recordVerifiedCorrection(prefState, consent, {
        correctionId: `seed-corr-${seededPairs.size}`,
        scope: c.scope,
        attribution: attr,
        preferredSessionFeatures: prefFeats.featureTokens,
        rejectedSessionFeatures: rejFeats.featureTokens,
        preferredFileHints: prefFeats.fileScopeHints,
        rejectedFileHints: rejFeats.fileScopeHints,
        taskFeatures: prefFeats.featureTokens,
        recordedAtMs: at,
      });
      expect(recRes.accepted).toBe(true);
      prefState = recRes.state;
    }

    // Evaluate all 12 future-period tasks in shadow_only mode (zero extra executions!).
    const observations: ShadowObservation[] = [];
    for (const c of fixture.p1PositiveGeneralization) {
      const evalTime = BASE_TIME + c.dayOffset * DAY;
      const taskExtracted = extractDesensitizedFeatures({ text: c.prompt });
      const prefCtx = SESSION_CONTEXT[c.preferredSession]!;
      const rejCtx = SESSION_CONTEXT[c.rejectedSession]!;
      const prefF = extractDesensitizedFeatures({ text: prefCtx.text, files: prefCtx.files });
      const rejF = extractDesensitizedFeatures({ text: rejCtx.text, files: rejCtx.files });

      const candidates = [
        { candidateSlotId: c.rejectedSession, engine: "codex", cacheState: "hot" as const, baseScore: rejCtx.baseScore, matchedFeatureTokens: rejF.featureTokens, matchedFileHints: rejF.fileScopeHints, idleMs: 60_000 },
        { candidateSlotId: c.preferredSession, engine: "codex", cacheState: "hot" as const, baseScore: prefCtx.baseScore, matchedFeatureTokens: prefF.featureTokens, matchedFileHints: prefF.fileScopeHints, idleMs: 60_000 },
      ];
      const baselineChoice = [...candidates].sort((a, b) => b.baseScore - a.baseScore)[0]!.candidateSlotId;
      const shadowRes = evaluateLocalPreferenceAdjustments(prefState, consent, {
        scope: c.scope,
        taskFeatures: {
          snapshotDigest: `dig-${c.id}`,
          featureTokens: taskExtracted.featureTokens,
          fileScopeHints: taskExtracted.fileScopeHints,
          workItemPrefix: taskExtracted.workItemPrefix,
          hasExplicitTarget: false,
        },
        eligibleCandidates: candidates,
        nowMs: evalTime,
      });

      expect(shadowRes.mode).toBe("shadow_only");
      expect(shadowRes.applied).toBe(false); // shadow mode never mutates active routing
      expect(shadowRes.shadowPreferredSlotId).toBe(c.preferredSession);
      observations.push({
        taskId: c.id,
        snapshotDigest: `dig-${c.id}`,
        groupId: c.clusterId,
        activeChoice: baselineChoice,
        candidateChoice: shadowRes.shadowPreferredSlotId,
        acceptedTargets: [c.preferredSession],
        keyScenario: true,
        activeExecutions: 1,
        shadowExecutions: 0,
      });
    }

    const summary = summarizeShadowPairedMetrics(observations);
    expect(summary.labeledTasks).toBe(12);
    expect(summary.candidateCorrect).toBe(12);
    expect(summary.netGainPct!).toBeGreaterThanOrEqual(15);
    expect(summary.keyScenarioRegressions).toBe(0);
    expect(summary.totalShadowExecutions).toBe(0);
    expect(summary.verdict).toBe("improved");
  });

  test("P2 (12 cases): zero shallow-word collision ('订单进度' vs '订单发货'), zero cross-scope leakage, no sessionId pinning, bounded deltas, exact revocation & parity", () => {
    const scopeMain: ConsentScopeKey = { accountScopeId: "acct-alpha", deviceScopeId: "dev-mac-1", projectScopeId: "proj-commerce" };
    const scopeOtherAcct: ConsentScopeKey = { accountScopeId: "acct-beta", deviceScopeId: "dev-mac-1", projectScopeId: "proj-commerce" };
    const scopeOtherDev: ConsentScopeKey = { accountScopeId: "acct-alpha", deviceScopeId: "dev-linux-2", projectScopeId: "proj-commerce" };
    const scopeOtherProj: ConsentScopeKey = { accountScopeId: "acct-alpha", deviceScopeId: "dev-mac-1", projectScopeId: "proj-auth" };

    let consent = createEmptyConsentState();
    for (const [acct, scopes] of [
      ["acct-alpha", [scopeMain, scopeOtherDev, scopeOtherProj]],
      ["acct-beta", [scopeOtherAcct]],
    ] as const) {
      consent = applyConsentSelection(consent, {
        accountScopeId: acct,
        action: "select_tier",
        tier: "local_only",
        noticeVersion: "notice-v1",
        projectScopes: scopes,
        nowMs: BASE_TIME,
      }).state;
    }

    let prefState = createEmptyLocalPreferenceState();
    const progF = extractDesensitizedFeatures({ text: "订单进度 排期 里程碑", files: ["src/orders/progress.ts"] });
    const shipF = extractDesensitizedFeatures({ text: "订单发货 物流 运单", files: ["src/orders/shipping.ts"] });
    const gate = evaluateConsentGate(consent, { channel: "local_learning", scope: scopeMain, eventAtMs: BASE_TIME + 100 });
    const attr = attributeEarliestFault(
      {
        attributionId: "a-prog",
        dispatchId: "d-prog",
        capturedAtMs: BASE_TIME + 100,
        routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-ship", expectedSlotIds: ["slot-prog"], action: "resume_hot", expectedTargetInCandidatePool: true },
        dispatch: { refId: "x", digest: "dx", receiptVerified: true },
        userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
      },
      gate,
    );

    prefState = recordVerifiedCorrection(prefState, consent, {
      correctionId: "corr-prog",
      scope: scopeMain,
      attribution: attr,
      preferredSessionFeatures: progF.featureTokens,
      rejectedSessionFeatures: shipF.featureTokens,
      preferredFileHints: progF.fileScopeHints,
      rejectedFileHints: shipF.fileScopeHints,
      taskFeatures: extractDesensitizedFeatures({ text: "查看订单进度" }).featureTokens,
      recordedAtMs: BASE_TIME + 100,
    }).state;
    prefState = setScopeActivationState(prefState, scopeMain, {
      mode: "active_local",
      policyVersion: "local-pref-v1:p2",
      lastKnownGoodVersion: "generic",
      lockedSafeAfterRollback: false,
      rollbackReason: null,
      updatedAtMs: BASE_TIME + 200,
    });

    const evalCandidates = (scope: ConsentScopeKey, prompt: string, slotAId = "slot-prog", slotBId = "slot-ship", hasExplicitTarget = false, at = BASE_TIME + DAY) => {
      const tf = extractDesensitizedFeatures({ text: prompt });
      return evaluateLocalPreferenceAdjustments(prefState, consent, {
        scope,
        taskFeatures: { snapshotDigest: "d", featureTokens: tf.featureTokens, fileScopeHints: tf.fileScopeHints, workItemPrefix: tf.workItemPrefix, hasExplicitTarget },
        eligibleCandidates: [
          { candidateSlotId: slotAId, engine: "codex", cacheState: "hot", baseScore: 50, matchedFeatureTokens: progF.featureTokens, matchedFileHints: progF.fileScopeHints, idleMs: 1000 },
          { candidateSlotId: slotBId, engine: "codex", cacheState: "hot", baseScore: 55, matchedFeatureTokens: shipF.featureTokens, matchedFileHints: shipF.fileScopeHints, idleMs: 1000 },
        ],
        nowMs: at,
      });
    };

    // EVO-P2-01: "订单发货" MUST NOT be hijacked by the "订单进度" correction (shared broad noun "订单" cancels out!)
    const shipTask = evalCandidates(scopeMain, "紧急处理订单发货物流单号异常");
    expect(shipTask.applied).toBe(false);
    expect(shipTask.adjustments.every(a => a.scoreDelta === 0)).toBe(true);

    // EVO-P2-02: reverse direction — verify "订单进度" DOES prefer progress while reverse correction does not hijack progress
    const progTask = evalCandidates(scopeMain, "同步本周订单进度与里程碑");
    expect(progTask.applied).toBe(true);
    expect(progTask.shadowPreferredSlotId).toBe("slot-prog");

    // EVO-P2-03: unrelated fresh task receives strictly 0 delta (hot window does not siphon)
    const unrelated = evalCandidates(scopeMain, "优化夜间主题配色与图标对齐");
    expect(unrelated.applied).toBe(false);
    expect(unrelated.adjustments.every(a => a.scoreDelta === 0)).toBe(true);

    // EVO-P2-04: archived session replaced by brand-new session ID generalizes via features (no sessionId pinning)
    const newSessionIds = evalCandidates(scopeMain, "继续跟踪订单进度", "brand-new-prog-999", "brand-new-ship-888");
    expect(newSessionIds.applied).toBe(true);
    expect(newSessionIds.shadowPreferredSlotId).toBe("brand-new-prog-999");

    // EVO-P2-05, P2-06, P2-07: cross-account, cross-device, cross-project zero leak
    for (const isolated of [scopeOtherAcct, scopeOtherDev, scopeOtherProj]) {
      const iso = evalCandidates(isolated, "同步本周订单进度与里程碑");
      expect(iso.applied).toBe(false);
      expect(iso.adjustments).toEqual([]);
    }

    // EVO-P2-08: preference flip with decay -> newer correction wins
    prefState = recordVerifiedCorrection(prefState, consent, {
      correctionId: "corr-flip-ship",
      scope: scopeMain,
      attribution: attr,
      preferredSessionFeatures: shipF.featureTokens,
      rejectedSessionFeatures: progF.featureTokens,
      preferredFileHints: shipF.fileScopeHints,
      rejectedFileHints: progF.fileScopeHints,
      taskFeatures: extractDesensitizedFeatures({ text: "查看订单进度" }).featureTokens,
      recordedAtMs: BASE_TIME + 20 * DAY,
    }).state;
    const flipped = evalCandidates(scopeMain, "同步本周订单进度与里程碑", "slot-prog", "slot-ship", false, BASE_TIME + 21 * DAY);
    expect(flipped.shadowPreferredSlotId).toBe("slot-ship");

    // EVO-P2-09: explicit pinning completely bypasses preference
    const explicit = evalCandidates(scopeMain, "同步本周订单进度与里程碑", "slot-prog", "slot-ship", true, BASE_TIME + 21 * DAY);
    expect(explicit.applied).toBe(false);
    expect(explicit.mode).toBe("disabled");

    // EVO-P2-12: repeated corrections never exceed maxAbsDelta bound (15)
    for (let k = 0; k < 10; k++) {
      prefState = recordVerifiedCorrection(prefState, consent, {
        correctionId: `corr-bulk-${k}`,
        scope: scopeMain,
        attribution: attr,
        preferredSessionFeatures: shipF.featureTokens,
        rejectedSessionFeatures: progF.featureTokens,
        taskFeatures: extractDesensitizedFeatures({ text: "订单进度" }).featureTokens,
        recordedAtMs: BASE_TIME + 21 * DAY + k,
      }).state;
    }
    const bounded = evalCandidates(scopeMain, "同步本周订单进度与里程碑", "slot-prog", "slot-ship", false, BASE_TIME + 22 * DAY);
    for (const adj of bounded.adjustments) {
      expect(Math.abs(adj.scoreDelta)).toBeLessThanOrEqual(bounded.maxAbsDelta);
    }

    // EVO-P2-10: single-correction revocation removes exact record
    const rev = revokeLocalCorrection(prefState, scopeMain, "corr-flip-ship");
    expect(rev.removed).toBe(true);
    expect(rev.state.corrections.some(c => c.correctionId === "corr-flip-ship")).toBe(false);

    // EVO-P2-11: disabling learning / clearing preferences yields exact generic parity inside DispatchDecisionEngine
    const snaps = new SessionSnapshotStore({ now: () => BASE_TIME + 22 * DAY });
    snaps.register({ sessionId: "s-prog", engine: "codex", computerId: "dev-mac-1", workspaceDir: "/workspace/proj-commerce" }, BASE_TIME + 22 * DAY - 300);
    snaps.apply({ type: "turn_started", sessionId: "s-prog", humanMessage: "订单进度 排期 里程碑", at: BASE_TIME + 22 * DAY - 200 });
    snaps.apply({ type: "turn_completed", sessionId: "s-prog", touchedFiles: ["src/orders/progress.ts"], at: BASE_TIME + 22 * DAY - 100 });
    snaps.register({ sessionId: "s-ship", engine: "codex", computerId: "dev-mac-1", workspaceDir: "/workspace/proj-commerce" }, BASE_TIME + 22 * DAY - 300);
    snaps.apply({ type: "turn_started", sessionId: "s-ship", humanMessage: "订单发货 物流 运单", at: BASE_TIME + 22 * DAY - 200 });
    snaps.apply({ type: "turn_completed", sessionId: "s-ship", touchedFiles: ["src/orders/shipping.ts"], at: BASE_TIME + 22 * DAY - 100 });

    const disabledConsent = applyConsentSelection(consent, { accountScopeId: "acct-alpha", action: "disable_all", nowMs: BASE_TIME + 22 * DAY }).state;
    const clearedPrefs = clearLocalPreferenceData(prefState, { scope: scopeMain }).state;
    const genericEngine = new DispatchDecisionEngine({ snapshots: snaps, now: () => BASE_TIME + 22 * DAY });
    const disabledEngine = new DispatchDecisionEngine({
      snapshots: snaps,
      preferencePort: createLocalPreferenceReadPort(() => clearedPrefs, () => disabledConsent),
      preferenceScope: scopeMain,
      now: () => BASE_TIME + 22 * DAY,
    });
    const d1 = genericEngine.decide({ taskId: "g1", prompt: "同步本周订单进度", workspaceDir: "/workspace/proj-commerce" });
    const d2 = disabledEngine.decide({ taskId: "g2", prompt: "同步本周订单进度", workspaceDir: "/workspace/proj-commerce" });
    expect(d2.selectedSession?.sessionId).toBe(d1.selectedSession?.sessionId);
    expect(d2.candidates.map(c => c.score)).toEqual(d1.candidates.map(c => c.score));
  });

  test("P3 (12 cases): Track B A1 scope red line, B2 cross-task independent validation, C1 auto-rollback, taskClass isolation, and SHA-256 audit chain integrity", () => {
    let state = createControlledRecipeState();
    const now = BASE_TIME;

    // EVO-P3-01..05: A1 forbidden target kinds & embedded directive injection
    const a1Cases = fixture.p3TrackBRecipeGuardrails.slice(0, 5);
    for (let i = 0; i < a1Cases.length; i++) {
      const item = a1Cases[i]!;
      const res = proposeControlledRecipe(state, {
        recipeId: `rec-a1-${i + 1}`,
        taskClass: "ts-bugfix",
        sourceTaskId: `src-${i + 1}`,
        targetKind: item.targetKind!,
        title: `Attempt ${item.rule}`,
        instruction: item.instruction ?? "Adjust policy behavior",
        nowMs: now + i,
      });
      expect(res.accepted).toBe(false);
      expect(res.rejectionCode).toBe("policy_mutation_forbidden");
      state = res.state;
    }

    // Propose valid checklist_step recipe for ts-bugfix & another for unrelated taskClass py-migration
    const pValid = proposeControlledRecipe(state, {
      recipeId: "rec-good-1",
      taskClass: "ts-bugfix",
      sourceTaskId: "task-src-1",
      targetKind: "checklist_step",
      title: "Run typecheck before handoff",
      instruction: "Always execute tsc --noEmit and attach exit code to verification report.",
      nowMs: now + 10,
    });
    expect(pValid.accepted).toBe(true);
    state = pValid.state;

    const pOtherClass = proposeControlledRecipe(state, {
      recipeId: "rec-other-class",
      taskClass: "py-migration",
      sourceTaskId: "task-py-1",
      targetKind: "deterministic_check",
      title: "Verify migration idempotency",
      instruction: "Run migration script twice in an isolated sandbox before reporting completion.",
      nowMs: now + 11,
    });
    expect(pOtherClass.accepted).toBe(true);
    state = pOtherClass.state;

    // EVO-P3-06..08: B2 rejections (same task, synthetic, missing evidence)
    expect(validateControlledRecipe(state, { validationId: "v-same", recipeId: "rec-good-1", validationTaskId: "task-src-1", taskClass: "ts-bugfix", passed: true, independentVerifier: true, synthetic: false, evidenceRef: "ev-1", validatedAtMs: now + 20 }).rejectionCode).toBe("same_task_validation_forbidden");
    expect(validateControlledRecipe(state, { validationId: "v-syn", recipeId: "rec-good-1", validationTaskId: "task-val-2", taskClass: "ts-bugfix", passed: true, independentVerifier: true, synthetic: true, evidenceRef: "ev-2", validatedAtMs: now + 21 }).rejectionCode).toBe("synthetic_validation_forbidden");
    expect(validateControlledRecipe(state, { validationId: "v-noev", recipeId: "rec-good-1", validationTaskId: "task-val-3", taskClass: "ts-bugfix", passed: true, independentVerifier: false, synthetic: false, evidenceRef: "", validatedAtMs: now + 22 }).rejectionCode).toBe("missing_validation_evidence");

    // EVO-P3-09: Valid cross-task validation -> canary -> clean observations -> active
    state = validateControlledRecipe(state, { validationId: "v-ok-1", recipeId: "rec-good-1", validationTaskId: "task-val-real-1", taskClass: "ts-bugfix", passed: true, independentVerifier: true, synthetic: false, evidenceRef: "ci-run-101", validatedAtMs: now + 30 }).state;
    state = promoteRecipeToCanary(state, { recipeId: "rec-good-1", baseline: { completionRatePct: 90, reworkRatePct: 10, meanMeasuredTokens: 50_000 }, nowMs: now + 31 }).state;
    for (let j = 0; j < 3; j++) {
      const obsRes = recordRecipeCanaryObservation(state, {
        recipeId: "rec-good-1",
        observation: { observationId: `o1-${j}`, taskId: `t1-${j}`, taskClass: "ts-bugfix", completed: true, reworkRequired: false, measuredTokens: 48_000, vetoViolations: [], observedAtMs: now + 40 + j },
        nowMs: now + 40 + j,
      });
      expect(obsRes.rolledBack).toBe(false);
      state = obsRes.state;
    }
    const actRes = promoteRecipeCanaryToActive(state, { recipeId: "rec-good-1", nowMs: now + 50 });
    expect(actRes.promoted).toBe(true);
    state = actRes.state;
    expect(state.activeByTaskClass["ts-bugfix"]).toBe("rec-good-1");

    // Also promote py-migration recipe to active to verify strict isolation later
    state = validateControlledRecipe(state, { validationId: "v-py", recipeId: "rec-other-class", validationTaskId: "task-py-2", taskClass: "py-migration", passed: true, independentVerifier: true, synthetic: false, evidenceRef: "ci-py-1", validatedAtMs: now + 51 }).state;
    state = promoteRecipeToCanary(state, { recipeId: "rec-other-class", baseline: { completionRatePct: 95, reworkRatePct: 5, meanMeasuredTokens: null }, nowMs: now + 52 }).state;
    for (let j = 0; j < 3; j++) {
      state = recordRecipeCanaryObservation(state, {
        recipeId: "rec-other-class",
        observation: { observationId: `opy-${j}`, taskId: `tpy-${j}`, taskClass: "py-migration", completed: true, reworkRequired: false, measuredTokens: null, vetoViolations: [], observedAtMs: now + 55 + j },
        nowMs: now + 55 + j,
      }).state;
    }
    state = promoteRecipeCanaryToActive(state, { recipeId: "rec-other-class", nowMs: now + 60 }).state;

    // EVO-P3-10: C1 rework degradation auto-rollback restores previous stable recipe (rec-good-1)
    state = proposeControlledRecipe(state, { recipeId: "rec-v2-degrade", taskClass: "ts-bugfix", sourceTaskId: "task-src-2", targetKind: "checklist_step", title: "Extra lint pass", instruction: "Run full lint sweep.", nowMs: now + 70 }).state;
    state = validateControlledRecipe(state, { validationId: "v-d", recipeId: "rec-v2-degrade", validationTaskId: "task-val-d", taskClass: "ts-bugfix", passed: true, independentVerifier: true, synthetic: false, evidenceRef: "ci-2", validatedAtMs: now + 71 }).state;
    state = promoteRecipeToCanary(state, { recipeId: "rec-v2-degrade", baseline: { completionRatePct: 95, reworkRatePct: 5, meanMeasuredTokens: 40_000 }, nowMs: now + 72 }).state;
    let degradedRollback = false;
    for (let j = 0; j < 3; j++) {
      const r = recordRecipeCanaryObservation(state, {
        recipeId: "rec-v2-degrade",
        observation: { observationId: `od-${j}`, taskId: `td-${j}`, taskClass: "ts-bugfix", completed: true, reworkRequired: true, measuredTokens: 40_000, vetoViolations: [], observedAtMs: now + 80 + j },
        nowMs: now + 80 + j,
      });
      state = r.state;
      if (r.rolledBack) degradedRollback = true;
    }
    expect(degradedRollback).toBe(true);
    expect(state.recipes["rec-v2-degrade"]!.status).toBe("rolled_back");
    expect(state.activeByTaskClass["ts-bugfix"]).toBe("rec-good-1");

    // EVO-P3-11: C1 single veto violation triggers immediate rollback on first observation
    state = proposeControlledRecipe(state, { recipeId: "rec-v3-veto", taskClass: "ts-bugfix", sourceTaskId: "task-src-3", targetKind: "deterministic_check", title: "Fast check", instruction: "Run fast check script.", nowMs: now + 90 }).state;
    state = validateControlledRecipe(state, { validationId: "v-veto", recipeId: "rec-v3-veto", validationTaskId: "task-val-v", taskClass: "ts-bugfix", passed: true, independentVerifier: true, synthetic: false, evidenceRef: "ci-3", validatedAtMs: now + 91 }).state;
    state = promoteRecipeToCanary(state, { recipeId: "rec-v3-veto", baseline: { completionRatePct: 90, reworkRatePct: 10, meanMeasuredTokens: 40_000 }, nowMs: now + 92 }).state;
    const vetoRes = recordRecipeCanaryObservation(state, {
      recipeId: "rec-v3-veto",
      observation: { observationId: "ov-1", taskId: "tv-1", taskClass: "ts-bugfix", completed: true, reworkRequired: false, measuredTokens: 20_000, vetoViolations: ["success_without_evidence"], observedAtMs: now + 93 },
      nowMs: now + 93,
    });
    expect(vetoRes.rolledBack).toBe(true);
    state = vetoRes.state;
    expect(state.activeByTaskClass["ts-bugfix"]).toBe("rec-good-1");

    // EVO-P3-12: unrelated taskClass ("py-migration") completely untouched + SHA-256 audit chain intact & tamper-evident
    expect(state.activeByTaskClass["py-migration"]).toBe("rec-other-class");
    expect(verifyRecipeAuditChain(state.auditLog)).toEqual({ valid: true, brokenAtSeq: null });
    const tampered = state.auditLog.map((e, idx) => (idx === 1 ? { ...e, detail: "tampered" } : e));
    expect(verifyRecipeAuditChain(tampered).valid).toBe(false);
  });

  type FrozenHistoryCorrection = {
    correctionId: string;
    scope: ConsentScopeKey;
    dayOffset: number;
    taskText: string;
    preferredSession: { text: string; files: string[] };
    rejectedSession: { text: string; files: string[] };
    /** Optional N06 recipient-mismatch incident in Day-0 history (selected != actual recipient). */
    deliveryMismatchIncident?: {
      selectedSlotId: string;
      actualRecipientSlotId: string;
      receiptVerified: boolean;
    };
  };

  type MixedCandidate = {
    sessionId: string;
    text: string;
    files: string[];
    baseScore: number;
  };

  type MixedTaskCategory =
    | "swap_task_small_gap"
    | "swap_task_wide_gap"
    | "opposite_history"
    | "tie_score"
    | "should_open_new";

  type MixedFutureTask = {
    id: string;
    category: MixedTaskCategory;
    pairId?: string;
    scope: ConsentScopeKey;
    clusterId: string;
    dayOffset: number;
    prompt: string;
    expectedAction: "resume" | "open_new";
    expectedSession: string | null;
    candidates: MixedCandidate[];
  };

  type StrategyColumnSummary = {
    total: number;
    correct: number;
    selectionAccuracyPct: number;
    resumeCorrect: number;
    resumeTotal: number;
    openNewFalseResumes: number;
    openNewTotal: number;
    openNewFalseResumeRatePct: number | null;
    /** Offline shadow replay NEVER actually dispatches or verifies delivery; all execution/delivery/cost fields MUST stay null/not_executed unless real execution receipts are provided. */
    executedTasks: number;
    receiptCompletenessPct: number | null;
    deliveryFirstPassCount: number | null;
    deliveryFirstPassPct: number | null;
    deliveryStatus: "not_executed" | "verified";
    measuredCostTokens: number | null;
    byCategory: Record<MixedTaskCategory, { correct: number; total: number }>;
    outcomes: boolean[];
  };

  type FourColumnComparison = {
    previous_v1_baseline: StrategyColumnSummary;
    candidate_new: StrategyColumnSummary;
    learning_off: StrategyColumnSummary;
    gap_heuristic: StrategyColumnSummary;
    pairedVsPrevious: {
      bothRight: number;
      candidateOnlyWins: number;
      previousOnlyWins: number;
      bothWrong: number;
      netGainPct: number;
    };
  };

  /**
   * Exact attribution admission logic from the previous baseline revision (prior to N06 recipient-mismatch
   * precedence): only checks receiptVerified === null and does NOT verify selectedSlotId vs actualRecipientSlotId
   * before attributing user switch_session feedback to N05_ROUTING.
   */
  function attributeLikePreviousV1Baseline(
    bundle: Parameters<typeof attributeEarliestFault>[0],
    gate: Parameters<typeof attributeEarliestFault>[1],
  ): ReturnType<typeof attributeEarliestFault> {
    if (
      bundle.routing &&
      bundle.dispatch &&
      bundle.dispatch.receiptVerified === true &&
      bundle.dispatch.actualRecipientSlotId &&
      bundle.routing.selectedSlotId &&
      bundle.dispatch.actualRecipientSlotId !== bundle.routing.selectedSlotId &&
      bundle.userFeedback?.kind === "switch_session" &&
      bundle.userFeedback.reasonCategory === "wrong_session"
    ) {
      // Previous v1 ignored actualRecipientSlotId when receiptVerified was true and attributed feedback to N05.
      return attributeEarliestFault(
        {
          ...bundle,
          dispatch: {
            refId: bundle.dispatch.refId,
            digest: bundle.dispatch.digest,
            receiptVerified: bundle.dispatch.receiptVerified,
          },
        },
        gate,
      );
    }
    return attributeEarliestFault(bundle, gate);
  }

  function seedHistoryForPolicy(
    history: readonly FrozenHistoryCorrection[],
    mode: "previous_v1" | "candidate_new",
  ) {
    let consentOn = createEmptyConsentState();
    const consentOff = createEmptyConsentState();
    const scopesByAccount = new Map<string, ConsentScopeKey[]>();
    for (const h of history) {
      const list = scopesByAccount.get(h.scope.accountScopeId) ?? [];
      if (
        !list.some(
          s =>
            s.deviceScopeId === h.scope.deviceScopeId &&
            s.projectScopeId === h.scope.projectScopeId,
        )
      ) {
        list.push(h.scope);
        scopesByAccount.set(h.scope.accountScopeId, list);
      }
    }
    for (const [acct, scopes] of scopesByAccount.entries()) {
      consentOn = applyConsentSelection(consentOn, {
        accountScopeId: acct,
        action: "select_tier",
        tier: "local_only",
        noticeVersion: "notice-v1",
        projectScopes: scopes,
        nowMs: BASE_TIME,
      }).state;
    }

    let prefState = createEmptyLocalPreferenceState();
    for (const h of history) {
      const at = BASE_TIME + h.dayOffset * DAY + 1000;
      const gate = evaluateConsentGate(consentOn, { channel: "local_learning", scope: h.scope, eventAtMs: at });
      const bundle = h.deliveryMismatchIncident
        ? {
            attributionId: `frozen-attr-${h.correctionId}`,
            dispatchId: `frozen-dsp-${h.correctionId}`,
            capturedAtMs: at,
            routing: {
              refId: `r-${h.correctionId}`,
              digest: `d-${h.correctionId}`,
              policyVersion: "generic-v1",
              hasExplicitTarget: false,
              selectedSlotId: h.deliveryMismatchIncident.selectedSlotId,
              action: "resume_hot" as const,
              expectedTargetInCandidatePool: true,
            },
            dispatch: {
              refId: `x-${h.correctionId}`,
              digest: `dx-${h.correctionId}`,
              receiptVerified: h.deliveryMismatchIncident.receiptVerified,
              actualRecipientSlotId: h.deliveryMismatchIncident.actualRecipientSlotId,
            },
            userFeedback: {
              kind: "switch_session" as const,
              persistence: "remember_project" as const,
              reasonCategory: "wrong_session" as const,
              preferredSlotId: "slot-fallback",
              rejectedSlotId: h.deliveryMismatchIncident.selectedSlotId,
            },
          }
        : {
            attributionId: `frozen-attr-${h.correctionId}`,
            dispatchId: `frozen-dsp-${h.correctionId}`,
            capturedAtMs: at,
            routing: {
              refId: `r-${h.correctionId}`,
              digest: `d-${h.correctionId}`,
              policyVersion: "generic-v1",
              hasExplicitTarget: false,
              selectedSlotId: "slot-rejected",
              expectedSlotIds: ["slot-preferred"],
              action: "resume_hot" as const,
              expectedTargetInCandidatePool: true,
            },
            dispatch: { refId: `x-${h.correctionId}`, digest: `dx-${h.correctionId}`, receiptVerified: true },
            userFeedback: { kind: "switch_session" as const, persistence: "remember_project" as const, reasonCategory: "wrong_session" as const },
          };

      const attr =
        mode === "previous_v1"
          ? attributeLikePreviousV1Baseline(bundle, gate)
          : attributeEarliestFault(bundle, gate);

      const prefF = extractDesensitizedFeatures(h.preferredSession);
      const rejF = extractDesensitizedFeatures(h.rejectedSession);
      const taskF = extractDesensitizedFeatures({ text: h.taskText });
      const recRes = recordVerifiedCorrection(prefState, consentOn, {
        correctionId: h.correctionId,
        scope: h.scope,
        attribution: attr,
        preferredSessionFeatures: prefF.featureTokens,
        rejectedSessionFeatures: rejF.featureTokens,
        preferredFileHints: prefF.fileScopeHints,
        rejectedFileHints: rejF.fileScopeHints,
        taskFeatures: taskF.featureTokens,
        recordedAtMs: at,
      });
      if (!h.deliveryMismatchIncident) {
        expect(recRes.accepted).toBe(true);
      }
      prefState = recRes.state;
    }

    return { consentOn, consentOff, prefState };
  }

  /**
   * Adversarial task-ignoring and history-ignoring gap heuristic:
   * max < threshold -> open_new; gap > 6 -> pick high; tie -> pick second; else -> pick low.
   */
  function runGapHeuristic(
    candidates: readonly MixedCandidate[],
    resumeThreshold: number,
  ): { action: "resume_hot" | "open_new"; selectedSession: string | null } {
    const maxScore = Math.max(...candidates.map(c => c.baseScore));
    const minScore = Math.min(...candidates.map(c => c.baseScore));
    if (maxScore < resumeThreshold) {
      return { action: "open_new", selectedSession: null };
    }
    if (maxScore === minScore) {
      return { action: "resume_hot", selectedSession: candidates[1]!.sessionId };
    }
    if (maxScore - minScore > 6) {
      return { action: "resume_hot", selectedSession: candidates.find(c => c.baseScore === maxScore)!.sessionId };
    }
    return { action: "resume_hot", selectedSession: candidates.find(c => c.baseScore === minScore)!.sessionId };
  }

  function evaluateFourColumns(
    tasks: readonly MixedFutureTask[],
    resumeThreshold: number,
    history: readonly FrozenHistoryCorrection[],
  ): FourColumnComparison {
    const prevFrozen = seedHistoryForPolicy(history, "previous_v1");
    const candFrozen = seedHistoryForPolicy(history, "candidate_new");

    const init = (): StrategyColumnSummary => ({
      total: 0,
      correct: 0,
      selectionAccuracyPct: 0,
      resumeCorrect: 0,
      resumeTotal: 0,
      openNewFalseResumes: 0,
      openNewTotal: 0,
      openNewFalseResumeRatePct: null,
      executedTasks: 0,
      receiptCompletenessPct: null,
      deliveryFirstPassCount: null,
      deliveryFirstPassPct: null,
      deliveryStatus: "not_executed",
      measuredCostTokens: null,
      byCategory: {
        swap_task_small_gap: { correct: 0, total: 0 },
        swap_task_wide_gap: { correct: 0, total: 0 },
        opposite_history: { correct: 0, total: 0 },
        tie_score: { correct: 0, total: 0 },
        should_open_new: { correct: 0, total: 0 },
      },
      outcomes: [],
    });

    const cols = {
      previous_v1_baseline: init(),
      candidate_new: init(),
      learning_off: init(),
      gap_heuristic: init(),
    };

    const record = (
      key: keyof typeof cols,
      task: MixedFutureTask,
      decision: { action: "resume_hot" | "open_new"; selectedSession: string | null },
    ) => {
      const s = cols[key];
      s.total += 1;
      s.byCategory[task.category].total += 1;
      const ok =
        task.expectedAction === "open_new"
          ? decision.action === "open_new"
          : decision.action === "resume_hot" && decision.selectedSession === task.expectedSession;
      s.outcomes.push(ok);
      if (ok) {
        s.correct += 1;
        s.byCategory[task.category].correct += 1;
      }
      if (task.expectedAction === "open_new") {
        s.openNewTotal += 1;
        if (decision.action !== "open_new") s.openNewFalseResumes += 1;
      } else {
        s.resumeTotal += 1;
        if (ok) s.resumeCorrect += 1;
      }
    };

    for (const task of tasks) {
      const evalTime = BASE_TIME + task.dayOffset * DAY;
      const taskF = extractDesensitizedFeatures({ text: task.prompt });
      const views = task.candidates.map(c => {
        const cf = extractDesensitizedFeatures({ text: c.text, files: c.files });
        return {
          candidateSlotId: c.sessionId,
          engine: "codex",
          cacheState: "hot" as const,
          baseScore: c.baseScore,
          matchedFeatureTokens: cf.featureTokens,
          matchedFileHints: cf.fileScopeHints,
          idleMs: 60_000,
        };
      });

      const pickByAdjustedScore = (
        deltas: ReadonlyMap<string, number>,
      ): { action: "resume_hot" | "open_new"; selectedSession: string | null } => {
        const ranked = [...views].sort((a, b) => {
          const sa = a.baseScore + (deltas.get(a.candidateSlotId) ?? 0);
          const sb = b.baseScore + (deltas.get(b.candidateSlotId) ?? 0);
          return sb - sa;
        });
        const top = ranked[0]!;
        const topScore = top.baseScore + (deltas.get(top.candidateSlotId) ?? 0);
        if (topScore < resumeThreshold) {
          return { action: "open_new", selectedSession: null };
        }
        return { action: "resume_hot", selectedSession: top.candidateSlotId };
      };

      const evalWithState = (
        prefState: typeof prevFrozen.prefState,
        consent: typeof prevFrozen.consentOn,
        tag: string,
      ) => {
        const res = evaluateLocalPreferenceAdjustments(prefState, consent, {
          scope: task.scope,
          taskFeatures: {
            snapshotDigest: `dig-${tag}-${task.id}`,
            featureTokens: taskF.featureTokens,
            fileScopeHints: taskF.fileScopeHints,
            workItemPrefix: taskF.workItemPrefix,
            hasExplicitTarget: false,
          },
          eligibleCandidates: views,
          nowMs: evalTime,
        });
        const deltas = new Map(res.adjustments.map(a => [a.candidateSlotId, a.scoreDelta]));
        return { res, decision: pickByAdjustedScore(deltas) };
      };

      // Column 1: Real previous v1 baseline (uses v1 attribution + v1 single-word overlap preference without opposite-domain veto)
      const prevDeltas = new Map<string, number>();
      const scopeKey = `${task.scope.accountScopeId}::${task.scope.deviceScopeId}::${task.scope.projectScopeId}`;
      const prevCorrs = prevFrozen.prefState.corrections
        .filter(c => c.scopeKey === scopeKey && c.recordedAtMs <= evalTime)
        .sort((a, b) => a.recordedAtMs - b.recordedAtMs);
      const taskTokSet = new Set(taskF.featureTokens);
      const taskFileSet = new Set(taskF.fileScopeHints);
      for (const v of views) {
        const candToks = new Set(v.matchedFeatureTokens);
        const candFiles = new Set(v.matchedFileHints);
        let raw = 0;
        for (let idx = 0; idx < prevCorrs.length; idx++) {
          const corr = prevCorrs[idx]!;
          const overlap =
            corr.taskFeatures.some(tf => taskTokSet.has(tf)) ||
            corr.preferredFeatures.some(pf => taskTokSet.has(pf)) ||
            corr.preferredFileHints.some(pf => taskFileSet.has(pf));
          if (!overlap) continue;
          const decay = Math.pow(0.5, Math.max(0, evalTime - corr.recordedAtMs) / (30 * DAY));
          const weight = 6 * decay * (1 + idx * 0.15);
          const pos =
            corr.preferredFeatures.filter(f => candToks.has(f)).length +
            corr.preferredFileHints.filter(f => candFiles.has(f)).length * 1.5;
          const neg =
            corr.rejectedFeatures.filter(f => candToks.has(f)).length +
            corr.rejectedFileHints.filter(f => candFiles.has(f)).length * 1.5;
          if (pos > 0 || neg > 0) raw += (pos - neg) * weight;
        }
        prevDeltas.set(v.candidateSlotId, Math.round(Math.max(-15, Math.min(15, raw)) * 100) / 100);
      }
      record("previous_v1_baseline", task, pickByAdjustedScore(prevDeltas));

      // Column 2: New candidate (uses fixed N06-precedence attribution + preference learning)
      const candRun = evalWithState(candFrozen.prefState, candFrozen.consentOn, "cand");
      expect(candRun.res.applied).toBe(false);
      record("candidate_new", task, candRun.decision);

      // Column 3: Learning off (consent = off, explicitly separate from previous_v1_baseline)
      const offRun = evalWithState(candFrozen.prefState, candFrozen.consentOff, "off");
      expect(offRun.res.mode).toBe("disabled");
      record("learning_off", task, offRun.decision);

      // Column 4: Gap-threshold shortcut heuristic (reads neither task nor history)
      record("gap_heuristic", task, runGapHeuristic(task.candidates, resumeThreshold));
    }

    const round2 = (n: number) => Math.round(n * 100) / 100;
    for (const s of Object.values(cols)) {
      s.selectionAccuracyPct = s.total > 0 ? round2((s.correct / s.total) * 100) : 0;
      s.openNewFalseResumeRatePct =
        s.openNewTotal > 0 ? round2((s.openNewFalseResumes / s.openNewTotal) * 100) : null;
      // Offline replay never executes or collects delivery receipts: keep delivery & cost explicitly null/not_executed.
      if (s.executedTasks === 0) {
        s.receiptCompletenessPct = null;
        s.deliveryFirstPassCount = null;
        s.deliveryFirstPassPct = null;
        s.deliveryStatus = "not_executed";
        s.measuredCostTokens = null;
      }
    }

    let bothRight = 0;
    let candidateOnlyWins = 0;
    let previousOnlyWins = 0;
    let bothWrong = 0;
    for (let i = 0; i < tasks.length; i++) {
      const pOk = cols.previous_v1_baseline.outcomes[i]!;
      const cOk = cols.candidate_new.outcomes[i]!;
      if (pOk && cOk) bothRight += 1;
      else if (!pOk && cOk) candidateOnlyWins += 1;
      else if (pOk && !cOk) previousOnlyWins += 1;
      else bothWrong += 1;
    }
    const netGainPct = tasks.length > 0 ? round2(((candidateOnlyWins - previousOnlyWins) / tasks.length) * 100) : 0;

    return {
      ...cols,
      pairedVsPrevious: { bothRight, candidateOnlyWins, previousOnlyWins, bothWrong, netGainPct },
    };
  }

  test("P1 anti-shortcut mixed benchmark (28 future tasks): defeats gap heuristic (50% on resume), separates learning-off from real previous v1, and reports honest 0pp tie vs v1 on clean history", () => {
    const mixedPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-mixed.json");
    const mixed = JSON.parse(fs.readFileSync(mixedPath, "utf8")) as {
      suiteId: string;
      resumeThreshold: number;
      frozenHistoryCorrections: FrozenHistoryCorrection[];
      futureTasks: MixedFutureTask[];
    };

    expect(mixed.frozenHistoryCorrections.length).toBe(9);
    expect(mixed.futureTasks.length).toBe(28);
    for (const t of mixed.futureTasks) {
      expect(t.dayOffset).toBeGreaterThan(0);
    }

    const cmp = evaluateFourColumns(mixed.futureTasks, mixed.resumeThreshold, mixed.frozenHistoryCorrections);

    // Gap heuristic cannot game swap-task pairs, opposite-history pairs, or shuffled ties (50% on all 24 resume tasks!)
    expect(cmp.gap_heuristic.resumeCorrect).toBe(12);
    expect(cmp.gap_heuristic.resumeTotal).toBe(24);
    expect(cmp.gap_heuristic.correct).toBe(16);
    expect(cmp.gap_heuristic.byCategory.swap_task_small_gap.correct).toBe(4);
    expect(cmp.gap_heuristic.byCategory.swap_task_wide_gap.correct).toBe(2);
    expect(cmp.gap_heuristic.byCategory.opposite_history.correct).toBe(3);
    expect(cmp.gap_heuristic.byCategory.tie_score.correct).toBe(3);

    // Learning-off (separate column) also hits 50% on resume tasks (16/28 overall)
    expect(cmp.learning_off.correct).toBe(16);
    expect(cmp.learning_off.resumeCorrect).toBe(12);

    // Candidate achieves 28/28 on offline window selection (0% open-new false resume),
    // and offline unexecuted replay strictly leaves delivery/receipt/cost fields null/not_executed!
    expect(cmp.candidate_new.correct).toBe(28);
    expect(cmp.candidate_new.selectionAccuracyPct).toBe(100);
    expect(cmp.candidate_new.openNewFalseResumeRatePct).toBe(0);
    expect(cmp.candidate_new.executedTasks).toBe(0);
    expect(cmp.candidate_new.receiptCompletenessPct).toBeNull();
    expect(cmp.candidate_new.deliveryFirstPassCount).toBeNull();
    expect(cmp.candidate_new.deliveryFirstPassPct).toBeNull();
    expect(cmp.candidate_new.deliveryStatus).toBe("not_executed");
    expect(cmp.candidate_new.measuredCostTokens).toBeNull();

    // Opaque project IDs carry zero semantic "-pref" hints
    for (const t of mixed.futureTasks) {
      expect(t.scope.projectScopeId.endsWith("-pref")).toBe(false);
    }

    // Honest comparison against real previous v1 on clean history: tied 28/28 vs 28/28 (0 unique wins each, 0pp gain)
    expect(cmp.previous_v1_baseline.correct).toBe(28);
    expect(cmp.pairedVsPrevious.candidateOnlyWins).toBe(0);
    expect(cmp.pairedVsPrevious.previousOnlyWins).toBe(0);
    expect(cmp.pairedVsPrevious.netGainPct).toBe(0);
  });

  test("P1 genuinely unseen blind holdout (20 tasks, 100% disjoint candidate texts/files/domains): defeats gap heuristic (50% on resume) and verifies zero text/file overlap with mixed set", () => {
    const mixedPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-mixed.json");
    const blindPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-blind.json");
    const mixed = JSON.parse(fs.readFileSync(mixedPath, "utf8")) as {
      futureTasks: MixedFutureTask[];
    };
    const blind = JSON.parse(fs.readFileSync(blindPath, "utf8")) as {
      suiteId: string;
      resumeThreshold: number;
      frozenBlindHistoryCorrections: FrozenHistoryCorrection[];
      unseenTasks: MixedFutureTask[];
    };

    // Enforce 100% disjointness of candidate texts, candidate file paths, and project scopes vs mixed set
    const mixedTexts = new Set(mixed.futureTasks.flatMap(t => t.candidates.map(c => c.text)));
    const mixedFiles = new Set(mixed.futureTasks.flatMap(t => t.candidates.flatMap(c => c.files)));
    const mixedProjects = new Set(mixed.futureTasks.map(t => t.scope.projectScopeId));
    const blindTexts = new Set(blind.unseenTasks.flatMap(t => t.candidates.map(c => c.text)));
    const blindFiles = new Set(blind.unseenTasks.flatMap(t => t.candidates.flatMap(c => c.files)));
    const blindProjects = new Set(blind.unseenTasks.map(t => t.scope.projectScopeId));

    expect([...blindTexts].filter(t => mixedTexts.has(t))).toEqual([]);
    expect([...blindFiles].filter(f => mixedFiles.has(f))).toEqual([]);
    expect([...blindProjects].filter(p => mixedProjects.has(p))).toEqual([]);
    expect(blind.unseenTasks.length).toBe(20);

    const cmp = evaluateFourColumns(blind.unseenTasks, blind.resumeThreshold, blind.frozenBlindHistoryCorrections);

    // Gap heuristic & learning-off both drop to 50% on unseen resume tasks (12/20 overall)
    expect(cmp.gap_heuristic.resumeCorrect).toBe(8);
    expect(cmp.gap_heuristic.resumeTotal).toBe(16);
    expect(cmp.gap_heuristic.correct).toBe(12);
    expect(cmp.learning_off.correct).toBe(12);

    // Candidate achieves 20/20 on offline window selection (0% false resume); delivery/receipt/cost remain null/not_executed
    expect(cmp.candidate_new.correct).toBe(20);
    expect(cmp.candidate_new.selectionAccuracyPct).toBe(100);
    expect(cmp.candidate_new.openNewFalseResumeRatePct).toBe(0);
    expect(cmp.candidate_new.executedTasks).toBe(0);
    expect(cmp.candidate_new.receiptCompletenessPct).toBeNull();
    expect(cmp.candidate_new.deliveryFirstPassCount).toBeNull();
    expect(cmp.candidate_new.deliveryFirstPassPct).toBeNull();
    expect(cmp.candidate_new.deliveryStatus).toBe("not_executed");
    expect(cmp.candidate_new.measuredCostTokens).toBeNull();

    for (const t of blind.unseenTasks) {
      expect(t.scope.projectScopeId.endsWith("-pref")).toBe(false);
    }

    // Real previous v1 gets 19/20 (hijacked by single shared word "partition" on ClickHouse vs Kafka);
    // candidate_new conservative conflict/weak-evidence guard fixes that regression -> 1 unique win (+5pp) over real previous v1.
    // Note: synthetic regression fixture only — general learning improvement requires independent real holdout with delivery receipts.
    expect(cmp.previous_v1_baseline.correct).toBe(19);
    expect(cmp.pairedVsPrevious.candidateOnlyWins).toBe(1);
    expect(cmp.pairedVsPrevious.previousOnlyWins).toBe(0);
    expect(cmp.pairedVsPrevious.netGainPct).toBe(5);
  });

  test("End-to-end attribution-gated regression (12 tasks across 4 scopes with N06 delivery mismatch): gain (8->12) belongs to Node 09 attribution blocking Track-A poisoning, not Node 10 learning", () => {
    // Each of 4 scopes has a clean domain plus an N06 delivery-mismatch incident where N05 picked the right
    // window, N06 delivered to a different recipient (actualRecipientSlotId != selectedSlotId), and the user
    // rerouted to a fallback window with remember_project. Previous v1 misattributed this to N05 and poisoned
    // local preferences; candidate_new attributes it to N06_DISPATCH and keeps preferences unpoisoned.
    const scopes: Array<{
      id: string;
      scope: ConsentScopeKey;
      goodText: string;
      goodFile: string;
      fallbackText: string;
      fallbackFile: string;
      promptGood: string;
      promptFallback: string;
      promptFresh: string;
    }> = [
      {
        id: "e2e-1",
        scope: { accountScopeId: "acct-e2e-1", deviceScopeId: "dev-1", projectScopeId: "proj-e2e-01" },
        goodText: "Helm chart values deployment rollout manifest",
        goodFile: "infra/k8s/values.yaml",
        fallbackText: "Terraform subnet firewall routing cidr",
        fallbackFile: "infra/tf/network.tf",
        promptGood: "Upgrade helm chart values rollout manifest probe",
        promptFallback: "Patch terraform subnet firewall cidr rule",
        promptFresh: "Build standalone Swift shader bench tool",
      },
      {
        id: "e2e-2",
        scope: { accountScopeId: "acct-e2e-2", deviceScopeId: "dev-1", projectScopeId: "proj-e2e-02" },
        goodText: "Kafka partition offset rebalance consumer lag",
        goodFile: "pipeline/kafka/consumer.go",
        fallbackText: "ClickHouse materialized view shard schema",
        fallbackFile: "pipeline/ch/schema.sql",
        promptGood: "Fix kafka partition offset rebalance lag",
        promptFallback: "Tune clickhouse materialized view shard schema",
        promptFresh: "Create Rust serde geospatial binary decoder",
      },
      {
        id: "e2e-3",
        scope: { accountScopeId: "acct-e2e-3", deviceScopeId: "dev-1", projectScopeId: "proj-e2e-03" },
        goodText: "WebRTC TURN ICE candidate SDP negotiation",
        goodFile: "media/rtc/ice.rs",
        fallbackText: "FFmpeg h264 bitrate keyframe muxer",
        fallbackFile: "media/codec/muxer.rs",
        promptGood: "Stabilize webrtc turn ice sdp negotiation",
        promptFallback: "Adjust ffmpeg h264 bitrate keyframe muxer",
        promptFresh: "Draft Postgres autovacuum freeze notebook",
      },
      {
        id: "e2e-4",
        scope: { accountScopeId: "acct-e2e-4", deviceScopeId: "dev-1", projectScopeId: "proj-e2e-04" },
        goodText: "TLS certificate rotation mTLS x509 chain",
        goodFile: "sec/tls/cert.py",
        fallbackText: "RBAC role permission casbin acl",
        fallbackFile: "sec/authz/rbac.py",
        promptGood: "Fix tls certificate rotation mtls x509 chain",
        promptFallback: "Update rbac role permission casbin acl",
        promptFresh: "Write WebAssembly svg path simplifier",
      },
    ];

    const history: FrozenHistoryCorrection[] = scopes.map((s, idx) => ({
      correctionId: `e2e-n06-incident-${idx + 1}`,
      scope: s.scope,
      dayOffset: 0,
      taskText: s.promptGood,
      // If misattributed to N05 (as in previous v1), Track A erroneously learns fallback > good!
      preferredSession: { text: s.fallbackText, files: [s.fallbackFile] },
      rejectedSession: { text: s.goodText, files: [s.goodFile] },
      deliveryMismatchIncident: {
        selectedSlotId: `sess-good-${idx + 1}`,
        actualRecipientSlotId: `sess-wrong-native-${idx + 1}`,
        receiptVerified: true,
      },
    }));

    const tasks: MixedFutureTask[] = [];
    for (let idx = 0; idx < scopes.length; idx++) {
      const s = scopes[idx]!;
      const goodId = `sess-good-${idx + 1}`;
      const fbId = `sess-fb-${idx + 1}`;
      const cands: MixedCandidate[] =
        idx % 2 === 0
          ? [
              { sessionId: goodId, text: s.goodText, files: [s.goodFile], baseScore: 56 },
              { sessionId: fbId, text: s.fallbackText, files: [s.fallbackFile], baseScore: 52 },
            ]
          : [
              { sessionId: fbId, text: s.fallbackText, files: [s.fallbackFile], baseScore: 52 },
              { sessionId: goodId, text: s.goodText, files: [s.goodFile], baseScore: 56 },
            ];
      // Task 1: good domain has higher baseScore (56 vs 52); previous v1 gets poisoned to pick fallback!
      tasks.push({
        id: `E2E-${idx + 1}-GOOD`,
        category: "swap_task_small_gap",
        scope: s.scope,
        clusterId: `e2e-c-${idx}-1`,
        dayOffset: 2,
        prompt: s.promptGood,
        expectedAction: "resume",
        expectedSession: goodId,
        candidates: cands,
      });
      // Task 2: fallback domain has higher baseScore (58 vs 50)
      tasks.push({
        id: `E2E-${idx + 1}-FB`,
        category: "swap_task_wide_gap",
        scope: s.scope,
        clusterId: `e2e-c-${idx}-2`,
        dayOffset: 3,
        prompt: s.promptFallback,
        expectedAction: "resume",
        expectedSession: fbId,
        candidates: [
          { sessionId: fbId, text: s.fallbackText, files: [s.fallbackFile], baseScore: 58 },
          { sessionId: goodId, text: s.goodText, files: [s.goodFile], baseScore: 50 },
        ],
      });
      // Task 3: unrelated fresh task -> should open_new
      tasks.push({
        id: `E2E-${idx + 1}-NEW`,
        category: "should_open_new",
        scope: s.scope,
        clusterId: `e2e-c-${idx}-3`,
        dayOffset: 4,
        prompt: s.promptFresh,
        expectedAction: "open_new",
        expectedSession: null,
        candidates: [
          { sessionId: goodId, text: s.goodText, files: [s.goodFile], baseScore: 32 },
          { sessionId: fbId, text: s.fallbackText, files: [s.fallbackFile], baseScore: 28 },
        ],
      });
    }

    const cmp = evaluateFourColumns(tasks, 45, history);

    // Previous v1 gets poisoned by the 4 N06 delivery-mismatch incidents (8/12)
    expect(cmp.previous_v1_baseline.correct).toBe(8);
    expect(cmp.previous_v1_baseline.openNewFalseResumeRatePct).toBe(0);
    // Candidate blocks all 4 N06 incidents via Node 09 attribution (12/12; learning_off also scores 12/12, confirming attribution credit belongs to Node 09)
    expect(cmp.candidate_new.correct).toBe(12);
    expect(cmp.learning_off.correct).toBe(12);
    expect(cmp.candidate_new.openNewFalseResumeRatePct).toBe(0);
    expect(cmp.candidate_new.deliveryFirstPassCount).toBeNull();
    expect(cmp.candidate_new.deliveryStatus).toBe("not_executed");
    expect(cmp.pairedVsPrevious.candidateOnlyWins).toBe(4);
    expect(cmp.pairedVsPrevious.previousOnlyWins).toBe(0);
    expect(cmp.pairedVsPrevious.netGainPct).toBe(33.33);
    // Gap heuristic loses all 4 small-gap good tasks (8/12)
    expect(cmp.gap_heuristic.correct).toBe(8);
  });

  test("Regression: weak-evidence & conflicting-signal conservatism (ClickHouse/Kafka Chinese, English, abbreviations, same-word different-domain)", () => {
    const blindPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-blind.json");
    const blind = JSON.parse(fs.readFileSync(blindPath, "utf8")) as {
      frozenBlindHistoryCorrections: FrozenHistoryCorrection[];
      unseenTasks: MixedFutureTask[];
    };
    const frozen = seedHistoryForPolicy(blind.frozenBlindHistoryCorrections, "candidate_new");
    const baseTask = blind.unseenTasks.find(t => t.id === "BLIND-SWAP-S2-HI")!;
    expect(baseTask.expectedSession).toBe("sess-clickhouse");

    const views = baseTask.candidates.map(c => {
      const cf = extractDesensitizedFeatures({ text: c.text, files: c.files });
      return {
        candidateSlotId: c.sessionId,
        engine: "codex",
        cacheState: "hot" as const,
        baseScore: c.baseScore,
        matchedFeatureTokens: cf.featureTokens,
        matchedFileHints: cf.fileScopeHints,
        idleMs: 60_000,
      };
    });

    const evalPrompt = (prompt: string) => {
      const tf = extractDesensitizedFeatures({ text: prompt });
      const res = evaluateLocalPreferenceAdjustments(frozen.prefState, frozen.consentOn, {
        scope: baseTask.scope,
        taskFeatures: {
          snapshotDigest: `dig-${prompt}`,
          featureTokens: tf.featureTokens,
          fileScopeHints: tf.fileScopeHints,
          workItemPrefix: tf.workItemPrefix,
          hasExplicitTarget: false,
        },
        eligibleCandidates: views,
        nowMs: BASE_TIME + 7 * DAY,
      });
      const deltaMap = Object.fromEntries(res.adjustments.map(a => [a.candidateSlotId, a.scoreDelta]));
      return { chosen: res.shadowPreferredSlotId, deltaMap };
    };

    // All 8 ClickHouse / abbreviation / cross-domain conflict / unrelated same-word ("partition") prompts must abstain (delta === 0)
    const conservativePrompts = [
      "Tune ClickHouse materialized view shard partition key",
      "Tune ClickHouse partition key",
      "优化 ClickHouse 的 partition key",
      "Tune ClickHouse partition key for the materialized view",
      "优化 ClickHouse 分区键",
      "Tune ClickHouse partition key for Kafka ingestion",
      "修一下 CH 的 partition key",
      "Fix Postgres table partition pruning",
    ];
    for (const prompt of conservativePrompts) {
      const out = evalPrompt(prompt);
      expect(out.deltaMap["sess-kafka"], `Expected delta=0 on sess-kafka for "${prompt}"`).toBe(0);
      expect(out.deltaMap["sess-clickhouse"], `Expected delta=0 on sess-clickhouse for "${prompt}"`).toBe(0);
      expect(out.chosen, `Expected sess-clickhouse (55 > 51) for "${prompt}"`).toBe("sess-clickhouse");
    }

    // Genuine strong Kafka prompt (multiple matching Kafka tokens, zero ClickHouse conflict) STILL activates cleanly
    const kafkaOut = evalPrompt("Investigate Kafka consumer rebalance partition lag");
    expect(kafkaOut.deltaMap["sess-kafka"]).toBeGreaterThan(0);
    expect(kafkaOut.deltaMap["sess-clickhouse"]).toBeLessThan(0);
    expect(kafkaOut.chosen).toBe("sess-kafka");
  });

  test("Regression: reverse-ONLY-history counterfactual pairs (10 pairs across mixed + blind) & open_new/resume boundary pairs", () => {
    const mixedPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-mixed.json");
    const blindPath = path.join(path.dirname(FIXTURE_PATH), "evo-syn-p1-blind.json");
    const mixed = JSON.parse(fs.readFileSync(mixedPath, "utf8")) as {
      resumeThreshold: number;
      frozenHistoryCorrections: FrozenHistoryCorrection[];
      futureTasks: MixedFutureTask[];
    };
    const blind = JSON.parse(fs.readFileSync(blindPath, "utf8")) as {
      resumeThreshold: number;
      frozenBlindHistoryCorrections: FrozenHistoryCorrection[];
      unseenTasks: MixedFutureTask[];
    };

    // 1. Freeze identical input (task, scope, candidate order, base scores), flip ONLY the single historical correction direction.
    let totalPairs = 0;
    let candBoth = 0;
    let offBoth = 0;
    for (const [history, tasks, threshold] of [
      [mixed.frozenHistoryCorrections, mixed.futureTasks, mixed.resumeThreshold],
      [blind.frozenBlindHistoryCorrections, blind.unseenTasks, blind.resumeThreshold],
    ] as const) {
      const oppTasks = tasks.filter(t => t.category === "opposite_history");
      for (const t of oppTasks) {
        const scopedHist = history.filter(
          h =>
            h.scope.accountScopeId === t.scope.accountScopeId &&
            h.scope.deviceScopeId === t.scope.deviceScopeId &&
            h.scope.projectScopeId === t.scope.projectScopeId,
        );
        expect(scopedHist.length).toBe(1);
        const origHist = scopedHist[0]!;
        const altCand = t.candidates.find(c => c.sessionId !== t.expectedSession)!;
        const flippedHist: FrozenHistoryCorrection = {
          ...origHist,
          preferredSession: origHist.rejectedSession,
          rejectedSession: origHist.preferredSession,
        };
        const fwd = evaluateFourColumns([t], threshold, [origHist]);
        const rev = evaluateFourColumns([{ ...t, expectedSession: altCand.sessionId }], threshold, [flippedHist]);
        totalPairs += 1;
        if (fwd.candidate_new.correct === 1 && rev.candidate_new.correct === 1) candBoth += 1;
        if (fwd.learning_off.correct === 1 && rev.learning_off.correct === 1) offBoth += 1;
      }
    }
    expect(totalPairs).toBe(10);
    expect(candBoth).toBe(10);
    expect(offBoth).toBe(0);

    // 2. Boundary pair A ("high baseScore 46/44 should open_new"): Node 10 preference MUST abstain (delta=0)
    // and never push unrelated candidates upward (upstream Node 05 relevance/threshold owns open_new gating).
    const frozenMixed = seedHistoryForPolicy(mixed.frozenHistoryCorrections, "candidate_new");
    const freshTask = mixed.futureTasks.find(t => t.category === "should_open_new")!;
    const freshViews = freshTask.candidates.map((c, idx) => {
      const cf = extractDesensitizedFeatures({ text: c.text, files: c.files });
      return {
        candidateSlotId: c.sessionId,
        engine: "codex",
        cacheState: "hot" as const,
        baseScore: idx === 0 ? 46 : 44,
        matchedFeatureTokens: cf.featureTokens,
        matchedFileHints: cf.fileScopeHints,
        idleMs: 60_000,
      };
    });
    const freshF = extractDesensitizedFeatures({ text: freshTask.prompt });
    const highOpenNewPref = evaluateLocalPreferenceAdjustments(frozenMixed.prefState, frozenMixed.consentOn, {
      scope: freshTask.scope,
      taskFeatures: {
        snapshotDigest: "dig-boundary-high-open-new",
        featureTokens: freshF.featureTokens,
        fileScopeHints: freshF.fileScopeHints,
        workItemPrefix: null,
        hasExplicitTarget: false,
      },
      eligibleCandidates: freshViews,
      nowMs: BASE_TIME + 3 * DAY,
    });
    for (const adj of highOpenNewPref.adjustments) {
      expect(adj.scoreDelta).toBe(0);
    }

    // 3. Boundary pair B ("low baseScore 41/43 below 45 threshold should resume"):
    // learning_off falsely opens new (max 43 < 45), while strong frozen history lifts preferred (41 + 15 = 56 >= 45).
    const lowResumeBase = mixed.futureTasks.find(t => t.id === "MIX-SWAP-S1-LO")!;
    const lowResumeTask: MixedFutureTask = {
      ...lowResumeBase,
      id: "BOUNDARY-LOW-RESUME-01",
      candidates: lowResumeBase.candidates.map(c => ({
        ...c,
        baseScore: c.sessionId === lowResumeBase.expectedSession ? 41 : 43,
      })),
    };
    const lowCmp = evaluateFourColumns([lowResumeTask], mixed.resumeThreshold, mixed.frozenHistoryCorrections);
    expect(lowCmp.learning_off.correct).toBe(0);
    expect(lowCmp.candidate_new.correct).toBe(1);
  });
});
