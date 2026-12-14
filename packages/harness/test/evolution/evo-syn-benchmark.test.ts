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
});
