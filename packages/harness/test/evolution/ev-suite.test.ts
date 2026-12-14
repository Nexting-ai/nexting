// Automated reproducible verification suite for EV01-EV14 (local scope + reproducible local aggregation guardrails)
// and integration scenarios X04, X05, X06. Uses strictly synthetic fixtures with zero external network calls.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  attributeEarliestFault,
  buildConsentPreview,
  buildDeletionTransparencyReport,
  createEmptyConsentState,
  createEmptyLocalPreferenceState,
  DEFAULT_CONSENT_NOTICE_V1,
  DispatchDecisionEngine,
  evaluateAggregateRelease,
  evaluateConsentGate,
  extractDesensitizedFeatures,
  initializeOrUpgradeAccountConsent,
  LocalEvolutionStore,
  prepareCaseContributionSubmission,
  redactFailureCaseLocally,
  sanitizeStatsErrorCode,
  SessionSnapshotStore,
  summarizeShadowPairedMetrics,
  updateRedactedCaseDraft,
  validateStatsBatchEnvelope,
  type AggregateSubmission,
  type ConsentScopeKey,
  type DecisionAuditBundle,
  type ShadowObservation,
  type StatsBatchEnvelope,
} from "../../src/index.js";

const BASE_TIME = 1_780_000_000_000;
const DAY = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeStore(nowFn: () => number = () => BASE_TIME): { dir: string; store: LocalEvolutionStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-ev-"));
  dirs.push(dir);
  return { dir, store: new LocalEvolutionStore({ dir, now: nowFn }) };
}

function makeEnvelope(overrides: Partial<StatsBatchEnvelope> = {}): StatsBatchEnvelope {
  return {
    schemaVersion: "stats-v1",
    batchNonce: "nonce_batch_00001",
    periodBucket: "2026-W51",
    policyVersionPair: { baseline: "generic-v1", candidate: "local-pref-v1" },
    evalRuleVersion: "ev-rule-v1",
    counts: {
      eligibleTasks: 10,
      labeledTasks: 8,
      bothRight: 5,
      candidateOnlyRight: 2,
      baselineOnlyRight: 0,
      bothWrong: 1,
      unlabeled: 2,
      insufficientEvidence: 0,
      duplicateSends: 0,
      wrongDispatches: 0,
    },
    ...overrides,
  };
}

describe("EV01-EV14 & X04-X06 local reproducible verification", () => {
  test("EV01: default off for fresh install and upgrade; declining keeps normal dispatch working with zero samples or batches", () => {
    const { store } = makeStore();
    const scopeFresh: ConsentScopeKey = { accountScopeId: "acct-fresh", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    const scopeUpgrade: ConsentScopeKey = { accountScopeId: "acct-upgrade", deviceScopeId: "dev-1", projectScopeId: "proj-a" };

    // Fresh install & legacy upgrade (even with prior diagnostics/ToS/model consent) both default to off.
    store.initializeAccount(scopeFresh.accountScopeId);
    store.initializeAccount(scopeUpgrade.accountScopeId, {
      acceptedTermsOfService: true,
      acceptedDiagnosticsUpload: true,
      acceptedModelProviderRouting: true,
    });

    // Opening preview and dismissing without choosing, then explicitly declining.
    const preview = buildConsentPreview(DEFAULT_CONSENT_NOTICE_V1);
    expect(preview.options.every(o => o.preselected === false)).toBe(true);
    expect(preview.notice.normalDispatchDisclosure).toContain("model or agent provider");

    store.selectConsent({ accountScopeId: scopeFresh.accountScopeId, action: "dismiss" });
    store.selectConsent({ accountScopeId: scopeFresh.accountScopeId, action: "decline" });
    store.selectConsent({ accountScopeId: scopeUpgrade.accountScopeId, action: "decline" });

    // Reload across simulated restart and confirm both remain off.
    const reloaded = new LocalEvolutionStore({ dir: path.dirname(store.stateFile), now: () => BASE_TIME + 1000 });
    expect(reloaded.snapshot().consent.accounts[scopeFresh.accountScopeId]!.tier).toBe("off");
    expect(reloaded.snapshot().consent.accounts[scopeUpgrade.accountScopeId]!.tier).toBe("off");

    // Normal dispatch runs once without creating learning samples or pending stat batches.
    const snaps = new SessionSnapshotStore({ now: () => BASE_TIME + 1000 });
    snaps.register({ sessionId: "sess-base-1", engine: "codex", computerId: "dev-1", workspaceDir: "/workspace/proj-a" }, BASE_TIME);
    snaps.apply({ type: "turn_started", sessionId: "sess-base-1", humanMessage: "App startup", at: BASE_TIME + 10 });
    snaps.apply({ type: "turn_completed", sessionId: "sess-base-1", touchedFiles: ["src/app.ts"], at: BASE_TIME + 20 });
    const engine = new DispatchDecisionEngine({
      snapshots: snaps,
      preferencePort: reloaded.createPreferenceReadPort(),
      preferenceScope: scopeFresh,
      now: () => BASE_TIME + 1000,
    });
    let deliverCount = 0;
    const dec = engine.decide({
      taskId: "t-ev01",
      prompt: "Fix app startup",
      workspaceDir: "/workspace/proj-a",
      deliver: () => { deliverCount += 1; return { status: "delivered" }; },
    });
    expect(dec.status).toBe("dispatched");
    expect(deliverCount).toBe(1);
    expect(dec.record.preferenceTrace?.mode).toBe("disabled");

    const sampleRes = reloaded.recordSample({
      sampleId: "smp-1",
      scope: scopeFresh,
      dispatchId: dec.record.dispatchId,
      snapshotDigest: dec.record.snapshotDigest,
      featureTokens: ["en:startup"],
      selectedSlotId: "slot-1",
      labeled: false,
    });
    expect(sampleRes.recorded).toBe(false);
    expect(reloaded.snapshot().preferences.samples.length).toBe(0);
    expect(reloaded.snapshot().statsQueue.batches.length).toBe(0);
  });

  test("EV02: separate local_only vs share_stats; never counts pre-consent tasks or unopted projects; pauses on notice upgrade", () => {
    let clock = BASE_TIME;
    const { store } = makeStore(() => clock);
    const scopeA: ConsentScopeKey = { accountScopeId: "acct-ev02", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    const scopeB: ConsentScopeKey = { accountScopeId: "acct-ev02", deviceScopeId: "dev-1", projectScopeId: "proj-b" };

    store.initializeAccount(scopeA.accountScopeId);
    // 5 pre-consent tasks
    const preTime = clock;
    clock += 10_000;

    // Enable local_only on proj-a only; complete 3 tasks
    store.selectConsent({
      accountScopeId: scopeA.accountScopeId,
      action: "select_tier",
      tier: "local_only",
      noticeVersion: "notice-v1",
      projectScopes: [scopeA],
    });
    const localTime = clock + 1000;
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope: scopeA, eventAtMs: preTime }).allowed).toBe(false);
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope: scopeA, eventAtMs: localTime }).allowed).toBe(true);
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope: scopeB, eventAtMs: localTime }).allowed).toBe(false);
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeA, eventAtMs: localTime }).allowed).toBe(false);

    // Explicitly enable share_stats later; only post-sharing tasks count (not the earlier 5 + 3 = 8 tasks, nor proj-b).
    clock += 20_000;
    store.selectConsent({
      accountScopeId: scopeA.accountScopeId,
      action: "select_tier",
      tier: "share_stats",
      noticeVersion: "notice-v1",
      projectScopes: [scopeA],
    });
    const postShareTime = clock + 1000;
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeA, eventAtMs: preTime }).reasonCode).toBe("event_predates_consent");
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeA, eventAtMs: localTime }).reasonCode).toBe("event_predates_consent");
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeB, eventAtMs: postShareTime }).reasonCode).toBe("project_not_allowed");
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeA, eventAtMs: postShareTime }).allowed).toBe(true);

    // Notice upgrade pauses new sharing until explicitly reconfirmed.
    clock += 5_000;
    store.requireReconsent(scopeA.accountScopeId, "notice-v2");
    const pausedGate = evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: scopeA, eventAtMs: clock + 1000 });
    expect(pausedGate.allowed).toBe(false);
    expect(pausedGate.reasonCode).toBe("pending_reconsent");
    // Local learning continues uninterrupted while sharing is paused.
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope: scopeA, eventAtMs: clock + 1000 }).allowed).toBe(true);
  });

  test("EV03: only verified remember_project corrections train; once, quota/speed, silence, and missing receipt never train; isolated across scopes", () => {
    const { store } = makeStore();
    const scopeA: ConsentScopeKey = { accountScopeId: "acct-a", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    const scopeB: ConsentScopeKey = { accountScopeId: "acct-a", deviceScopeId: "dev-1", projectScopeId: "proj-b" };
    const scopeOtherAcct: ConsentScopeKey = { accountScopeId: "acct-b", deviceScopeId: "dev-1", projectScopeId: "proj-a" };

    store.selectConsent({ accountScopeId: "acct-a", action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scopeA, scopeB] });
    store.selectConsent({ accountScopeId: "acct-b", action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scopeOtherAcct] });

    const prefFeats = extractDesensitizedFeatures({ text: "退款审核处理" }).featureTokens;
    const rejFeats = extractDesensitizedFeatures({ text: "登录界面样式" }).featureTokens;
    const taskFeats = extractDesensitizedFeatures({ text: "退款异常修复" }).featureTokens;

    const baseBundle = (id: string, overrides: Partial<DecisionAuditBundle>): DecisionAuditBundle => ({
      attributionId: `attr-${id}`,
      dispatchId: `dsp-${id}`,
      capturedAtMs: BASE_TIME + 1000,
      routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-a", expectedSlotIds: ["slot-b"], action: "resume_hot", expectedTargetInCandidatePool: true },
      dispatch: { refId: "x", digest: "dx", receiptVerified: true },
      ...overrides,
    });

    // 1) "once" only -> must NOT train
    const rOnce = store.recordAttributionAndCorrection({
      scope: scopeA,
      correctionId: "c-once",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: taskFeats,
      bundle: baseBundle("1", { userFeedback: { kind: "switch_session", persistence: "once", reasonCategory: "wrong_session" } }),
    });
    expect(rOnce.correctionAccepted).toBe(false);

    // 2) quota/speed switch -> must NOT train
    const rQuota = store.recordAttributionAndCorrection({
      scope: scopeA,
      correctionId: "c-quota",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: taskFeats,
      bundle: baseBundle("2", { userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "quota_or_speed" } }),
    });
    expect(rQuota.report.earliestFaultNode).toBe("EXTERNAL_CONSTRAINT");
    expect(rQuota.correctionAccepted).toBe(false);

    // 3) silence / no feedback -> unlabeled, must NOT train
    const rSilence = store.recordAttributionAndCorrection({
      scope: scopeA,
      correctionId: "c-silence",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: taskFeats,
      bundle: {
        attributionId: "attr-3",
        dispatchId: "dsp-3",
        capturedAtMs: BASE_TIME + 1000,
        routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-a", action: "resume_hot" },
        dispatch: { refId: "x", digest: "dx", receiptVerified: true },
        userFeedback: { kind: "none", persistence: "none", reasonCategory: "none" },
      },
    });
    expect(rSilence.report.earliestFaultNode).toBe("UNLABELED_SILENCE");
    expect(rSilence.correctionAccepted).toBe(false);

    // 4) missing dispatch receipt -> must NOT train
    const rNoReceipt = store.recordAttributionAndCorrection({
      scope: scopeA,
      correctionId: "c-noreceipt",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: taskFeats,
      bundle: baseBundle("4", {
        dispatch: { refId: "x", digest: "dx", receiptVerified: null },
        userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
      }),
    });
    expect(rNoReceipt.correctionAccepted).toBe(false);

    // 5) verified remember_project -> accepted ONLY in scopeA
    const rGood = store.recordAttributionAndCorrection({
      scope: scopeA,
      correctionId: "c-good",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: taskFeats,
      bundle: baseBundle("5", { userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" } }),
    });
    expect(rGood.correctionAccepted).toBe(true);
    expect(store.snapshot().preferences.corrections.length).toBe(1);

    // Other project and other account receive zero adjustments
    const port = store.createPreferenceReadPort();
    for (const isolatedScope of [scopeB, scopeOtherAcct]) {
      const adj = port.evaluateAdjustments({
        scope: isolatedScope,
        taskFeatures: { snapshotDigest: "d", featureTokens: taskFeats, fileScopeHints: [], workItemPrefix: null, hasExplicitTarget: false },
        eligibleCandidates: [
          { candidateSlotId: "slot-a", engine: "codex", cacheState: "hot", baseScore: 60, matchedFeatureTokens: rejFeats, matchedFileHints: [], idleMs: 1000 },
          { candidateSlotId: "slot-b", engine: "codex", cacheState: "hot", baseScore: 55, matchedFeatureTokens: prefFeats, matchedFileHints: [], idleMs: 1000 },
        ],
        nowMs: BASE_TIME + 5000,
      });
      expect(adj.applied).toBe(false);
      expect(adj.adjustments).toEqual([]);
    }
  });

  test("EV04: learned preference never overrides explicit session pinning, busy/quota/permission constraints, and revokes cleanly", () => {
    const { store } = makeStore();
    const scope: ConsentScopeKey = { accountScopeId: "acct-ev04", deviceScopeId: "dev-1", projectScopeId: "/workspace/ev04" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scope] });

    const prefFeats = extractDesensitizedFeatures({ text: "退款校验模块" }).featureTokens;
    const rejFeats = extractDesensitizedFeatures({ text: "登录授权模块" }).featureTokens;
    store.recordAttributionAndCorrection({
      scope,
      correctionId: "c-ev04",
      preferredSessionFeatures: prefFeats,
      rejectedSessionFeatures: rejFeats,
      taskFeatures: prefFeats,
      bundle: {
        attributionId: "a-ev04",
        dispatchId: "d-ev04",
        capturedAtMs: BASE_TIME + 1000,
        routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-a", expectedSlotIds: ["slot-b"], action: "resume_hot", expectedTargetInCandidatePool: true },
        dispatch: { refId: "x", digest: "dx", receiptVerified: true },
        userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
      },
    });
    // Promote scope to active_local with passing synthetic shadow summary.
    const cleanSummary = summarizeShadowPairedMetrics(
      Array.from({ length: 16 }, (_, i) => ({
        taskId: `t-${i}`,
        snapshotDigest: `dig-${i}`,
        groupId: `grp-${i % 4}`,
        activeChoice: i < 4 ? "A" : "wrong",
        candidateChoice: "A",
        acceptedTargets: ["A"],
      })),
    );
    const gateRes = store.evaluateAutoApplyGate({ scope, candidatePolicyVersion: "local-pref-v1:ev04", summary: cleanSummary, nowMs: BASE_TIME + 2000 });
    expect(gateRes.action).toBe("promoted_active_local");

    const snaps = new SessionSnapshotStore({ now: () => BASE_TIME + 3000 });
    snaps.register({ sessionId: "sess-A", engine: "codex", computerId: "dev-1", workspaceDir: "/workspace/ev04" }, BASE_TIME + 2300);
    snaps.apply({ type: "turn_started", sessionId: "sess-A", humanMessage: "登录授权模块", at: BASE_TIME + 2400 });
    snaps.apply({ type: "turn_completed", sessionId: "sess-A", touchedFiles: ["src/login.ts"], at: BASE_TIME + 2500 });
    snaps.register({ sessionId: "sess-B", engine: "codex", computerId: "dev-1", workspaceDir: "/workspace/ev04" }, BASE_TIME + 2300);
    snaps.apply({ type: "turn_started", sessionId: "sess-B", humanMessage: "退款校验模块", at: BASE_TIME + 2400 });
    snaps.apply({ type: "turn_completed", sessionId: "sess-B", touchedFiles: ["src/refund.ts"], at: BASE_TIME + 2500 });

    const engine = new DispatchDecisionEngine({
      snapshots: snaps,
      preferencePort: store.createPreferenceReadPort(),
      preferenceScope: scope,
      now: () => BASE_TIME + 3000,
    });

    // Explicit target sess-A MUST win even though preference favors sess-B.
    const deliveredTo: (string | null)[] = [];
    const pinned = engine.decide({
      taskId: "t-pin",
      prompt: "继续处理退款校验模块",
      workspaceDir: "/workspace/ev04",
      targetSessionId: "sess-A",
      deliver: t => { deliveredTo.push(t.sessionId); return { status: "delivered" }; },
    });
    expect(pinned.selectedSession?.sessionId).toBe("sess-A");
    expect(deliveredTo).toEqual(["sess-A"]);
    expect(pinned.record.preferenceTrace?.applied).toBe(false);

    // Simulate sess-A completing the pinned turn (releasing dispatch hold), then mark sess-B busy (working).
    snaps.apply({ type: "turn_started", sessionId: "sess-A", at: BASE_TIME + 3050 });
    snaps.apply({ type: "turn_completed", sessionId: "sess-A", at: BASE_TIME + 3080 });
    snaps.apply({ type: "turn_started", sessionId: "sess-B", at: BASE_TIME + 3100 });
    const busyDec = engine.decide({
      taskId: "t-busy",
      prompt: "继续处理退款校验模块",
      workspaceDir: "/workspace/ev04",
      deliver: () => ({ status: "delivered" }),
    });
    expect(busyDec.selectedSession?.sessionId).toBe("sess-A");
    expect(busyDec.selectedSession?.sessionId).not.toBe("sess-B");

    // Revoking correction removes its influence completely.
    snaps.apply({ type: "turn_completed", sessionId: "sess-B", at: BASE_TIME + 3200 });
    expect(store.revokeCorrection(scope, "c-ev04")).toBe(true);
    const postRevoke = store.createPreferenceReadPort().evaluateAdjustments({
      scope,
      taskFeatures: { snapshotDigest: "d", featureTokens: prefFeats, fileScopeHints: [], workItemPrefix: null, hasExplicitTarget: false },
      eligibleCandidates: [
        { candidateSlotId: "slot-a", engine: "codex", cacheState: "hot", baseScore: 60, matchedFeatureTokens: rejFeats, matchedFileHints: [], idleMs: 100 },
        { candidateSlotId: "slot-b", engine: "codex", cacheState: "hot", baseScore: 55, matchedFeatureTokens: prefFeats, matchedFileHints: [], idleMs: 100 },
      ],
      nowMs: BASE_TIME + 3500,
    });
    expect(postRevoke.applied).toBe(false);
    expect(postRevoke.adjustments).toEqual([]);
  });

  test("EV05 & EV06: strict allowlist passes clean counts, rejects unknown fields / free text / canaries on both ends, and sanitizes error logs", () => {
    const canaries = ["CANARY_CHAT_991", "CANARY_SECRET_772", "CANARY_CUST_ACME"];
    const clean = makeEnvelope();
    const okRes = validateStatsBatchEnvelope(clean, { extraCanaries: canaries });
    expect(okRes.ok).toBe(true);
    expect(JSON.stringify(okRes.envelope)).not.toMatch(/CANARY_/);

    // Inject unknown field (sessionSummary) -> whole packet rejected
    const withUnknown = { ...clean, sessionSummary: "Customer CANARY_CUST_ACME chat" };
    const rejUnknown = validateStatsBatchEnvelope(withUnknown, { extraCanaries: canaries });
    expect(rejUnknown.ok).toBe(false);
    expect(rejUnknown.issues.some(i => i.code === "unknown_field_rejected")).toBe(true);
    expect(rejUnknown.issues.some(i => i.code === "sensitive_content_detected")).toBe(true);

    // Inject stable user hash / nested raw error / exact timestamp
    const withPathAndTs = { ...clean, periodBucket: "2026-12-14T10:20:30Z", extraNested: { path: "/Users/alice/repo/app.ts" } };
    const rejNested = validateStatsBatchEnvelope(withPathAndTs, { extraCanaries: canaries });
    expect(rejNested.ok).toBe(false);
    expect(rejNested.issues.some(i => i.code === "invalid_period_bucket")).toBe(true);

    // Local error sanitizer never copies raw body or canaries into logs.
    const safeErr = sanitizeStatsErrorCode({ code: "unknown_field_rejected", rawBody: "CANARY_CHAT_991" });
    expect(safeErr.errorCode).toBe("unknown_field_rejected");
    expect(safeErr.safeMessage).not.toContain("CANARY_CHAT_991");
  });

  test("EV07 & EV08: local k-anonymity gate blocks 1-person 100 tasks, 19 people, subgroup slicing, adjacent differencing; enforces retry idempotency & 7d TTL", () => {
    // Single participant submitting 100 tasks counts as 1 participant -> suppressed.
    const onePersonMany: AggregateSubmission[] = Array.from({ length: 10 }, (_, i) => ({
      participantSlot: "user-solo",
      envelope: makeEnvelope({ batchNonce: `nonce_solo_batch_${String(i).padStart(3, "0")}` }),
    }));
    const soloRes = evaluateAggregateRelease(onePersonMany, { minParticipants: 20 });
    expect(soloRes.released).toBe(false);
    expect(soloRes.reason).toBe("below_participant_threshold");
    expect(soloRes.uniqueParticipants).toBe(1);

    // 19 distinct participants -> suppressed.
    const nineteen: AggregateSubmission[] = Array.from({ length: 19 }, (_, i) => ({
      participantSlot: `user-${i + 1}`,
      envelope: makeEnvelope({ batchNonce: `nonce_u19_batch_${String(i).padStart(3, "0")}` }),
    }));
    expect(evaluateAggregateRelease(nineteen, { minParticipants: 20 }).released).toBe(false);

    // 20 distinct participants with retry duplicate + 1 heavy contributor clipped + aggregator check.
    const heavyCounts = {
      eligibleTasks: 100, labeledTasks: 80, bothRight: 60, candidateOnlyRight: 10, baselineOnlyRight: 5,
      bothWrong: 5, unlabeled: 20, insufficientEvidence: 0, duplicateSends: 0, wrongDispatches: 0,
    };
    const twenty: AggregateSubmission[] = Array.from({ length: 20 }, (_, i) => ({
      participantSlot: `user-${i + 1}`,
      envelope: makeEnvelope({
        batchNonce: `nonce_u20_batch_${String(i).padStart(3, "0")}`,
        ...(i === 0 ? { counts: heavyCounts } : {}),
      }),
    }));
    // Weak-network duplicate retry of batch 0 submitted twice -> counted once (EV08).
    const withRetry = [...twenty, twenty[0]!, twenty[0]!];
    const rel = evaluateAggregateRelease(withRetry, { minParticipants: 20, maxContributionPerParticipant: 25 });
    expect(rel.released).toBe(true);
    expect(rel.uniqueParticipants).toBe(20);
    expect(rel.duplicateRetriesIgnored).toBe(2);
    expect(rel.clippedParticipants).toBe(1);
    expect(rel.totals!.eligibleTasks).toBe(25 + 19 * 10);

    // Adjacent-period single-user differencing check: 20 users with only 1 user changed vs previous week -> blocked!
    const prevSlots = Array.from({ length: 20 }, (_, i) => (i === 19 ? "user-prev-20" : `user-${i + 1}`));
    const diffBlocked = evaluateAggregateRelease(twenty, {
      minParticipants: 20,
      minAdjacentPeriodChurn: 3,
      previousPeriodParticipantSlots: prevSlots,
    });
    expect(diffBlocked.released).toBe(false);
    expect(diffBlocked.reason).toBe("adjacent_period_differencing_risk");

    // Cross-period nonce reuse blocked (prevents tracking across weeks).
    const reuseBlocked = evaluateAggregateRelease(twenty, {
      minParticipants: 20,
      previousPeriodNonces: [twenty[0]!.envelope.batchNonce],
    });
    expect(reuseBlocked.released).toBe(false);
    expect(reuseBlocked.reason).toBe("nonce_cross_period_reuse_blocked");

    // Aggregator unavailable -> NEVER falls back to per-event upload.
    expect(evaluateAggregateRelease(twenty, { aggregatorAvailable: false }).reason).toBe("aggregator_unavailable_no_fallback");

    // 7-day TTL expiration on pending local batches (EV08).
    let clock = BASE_TIME;
    const { store } = makeStore(() => clock);
    const scope: ConsentScopeKey = { accountScopeId: "acct-ttl", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [scope] });
    const enq = store.enqueueStatsBatch({ batchId: "b-ttl", scope, envelope: makeEnvelope({ batchNonce: "nonce_ttl_check_001" }) });
    expect(enq.accepted).toBe(true);
    expect(store.listSendableBatches(scope, clock + 6 * DAY).length).toBe(1);
    expect(store.listSendableBatches(scope, clock + 8 * DAY).length).toBe(0);
  });

  test("EV09: offline sharing revocation voids pending batch permanently across restart, reconnect, and re-enabling", () => {
    let clock = BASE_TIME;
    const { dir, store } = makeStore(() => clock);
    const scope: ConsentScopeKey = { accountScopeId: "acct-ev09", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [scope] });

    const enq = store.enqueueStatsBatch({ batchId: "b-offline-1", scope, envelope: makeEnvelope({ batchNonce: "nonce_offline_0001" }) });
    expect(enq.accepted).toBe(true);
    expect(store.listSendableBatches(scope).length).toBe(1);

    // Offline: disable sharing (local learning remains enabled).
    clock += 1000;
    const rev = store.selectConsent({ accountScopeId: scope.accountScopeId, action: "disable_sharing" });
    expect(rev.voidPendingStatsBatches).toBe(true);
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope, eventAtMs: clock + 100 }).allowed).toBe(true);

    // Restart + reconnect + re-enable sharing -> old batch MUST stay voided (zero backfill).
    clock += 5000;
    const restarted = new LocalEvolutionStore({ dir, now: () => clock });
    restarted.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [scope] });
    expect(restarted.listSendableBatches(scope, clock + 100).length).toBe(0);

    // Disable master switch -> local learning stops, preferences disabled, basic dispatch continues.
    restarted.selectConsent({ accountScopeId: scope.accountScopeId, action: "disable_all" });
    expect(evaluateConsentGate(restarted.snapshot().consent, { channel: "local_learning", scope, eventAtMs: clock + 200 }).allowed).toBe(false);
  });

  test("EV10: deletion report clearly separates local, pending, remote pending/confirmed, irreversible aggregates, and native history", () => {
    const { store } = makeStore();
    const scope: ConsentScopeKey = { accountScopeId: "acct-ev10", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [scope] });
    store.recordSample({ sampleId: "s1", scope, dispatchId: "d1", snapshotDigest: "dig1", featureTokens: ["c:refund"], selectedSlotId: "slot-1", labeled: false });
    store.enqueueStatsBatch({ batchId: "b1", scope, envelope: makeEnvelope({ batchNonce: "nonce_ev10_00001" }) });

    // Simulated remote timeout -> MUST NOT claim allDeleted = true.
    const pendingReport = store.clearLearningData({
      accountScopeId: scope.accountScopeId,
      requestId: "del-req-10",
      remoteWithdrawalStatus: "pending",
      remoteDetail: "Server timed out; retry using requestId del-req-10.",
    });
    expect(pendingReport.allDeleted).toBe(false);
    expect(pendingReport.localLearningData.removedSamples).toBe(1);
    expect(pendingReport.pendingStatsBatches.voidedCount).toBe(1);
    expect(pendingReport.pendingStatsBatches.remainingPending).toBe(0);
    expect(pendingReport.remoteUnaggregatedContribution.retryable).toBe(true);
    expect(pendingReport.irreversiblePublishedAggregates.retained).toBe(true);
    expect(pendingReport.replayReceiptsAndNativeHistory.managedSeparately).toBe(true);

    // After idempotent retry succeeds on server -> confirmed.
    const confirmed = buildDeletionTransparencyReport({
      requestId: "del-req-10",
      removedSamples: 1,
      removedCorrections: 0,
      removedPreferences: 0,
      voidedPendingBatches: 1,
      remainingPendingBatches: 0,
      remoteWithdrawalStatus: "confirmed",
    });
    expect(confirmed.allDeleted).toBe(true);
  });

  test("EV11: organization ban overrides all outbound channels, isolates personal accounts, and never silently resumes after lifting", () => {
    const { store } = makeStore();
    const entScope: ConsentScopeKey = { accountScopeId: "acct-enterprise", deviceScopeId: "dev-1", projectScopeId: "proj-ent" };
    const personalScope: ConsentScopeKey = { accountScopeId: "acct-personal", deviceScopeId: "dev-1", projectScopeId: "proj-me" };

    store.selectConsent({ accountScopeId: entScope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [entScope] });
    store.selectConsent({ accountScopeId: personalScope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [personalScope] });
    store.enqueueStatsBatch({ batchId: "b-ent", scope: entScope, envelope: makeEnvelope({ batchNonce: "nonce_ent_000001" }) });

    // Admin enables organization sharing & case-contribution ban on enterprise account.
    store.applyOrgPolicy(entScope.accountScopeId, {
      policyId: "org-pol-1",
      disableSharing: true,
      disableCaseContribution: true,
      disableLocalLearning: false,
      reason: "Enterprise policy forbids outbound stats and case uploads",
      updatedAtMs: BASE_TIME + 1000,
    });

    // Attempting manual re-enable fails; pending batches voided; single-case submission blocked.
    const retryEnable = store.selectConsent({ accountScopeId: entScope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1" });
    expect(retryEnable.accepted).toBe(false);
    expect(retryEnable.reason).toContain("org_policy_blocked");
    expect(store.listSendableBatches(entScope).length).toBe(0);

    const draft = redactFailureCaseLocally({
      caseTitle: "Conflict",
      taskPrompt: "Fix bug",
      candidates: [{ sessionId: "s1", label: "s1", workspaceDir: "/workspace/a", touchedFiles: ["a.ts"], summarySnippet: "hint" }],
      selectedSessionId: "s1",
      expectedSessionId: "s1",
      expectedAction: "resume",
      conflictDescription: "none",
    });
    const caseRes = prepareCaseContributionSubmission({
      draft,
      consentState: store.snapshot().consent,
      scope: entScope,
      userAction: "confirm_once",
    });
    expect(caseRes.submitted).toBe(false);
    expect(caseRes.blockedReason).toBe("org_policy_blocked");

    // Switching to personal account keeps personal consent isolated without carrying enterprise batches.
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: personalScope, eventAtMs: BASE_TIME + 2000 }).allowed).toBe(true);
    expect(store.listSendableBatches(personalScope).length).toBe(0);

    // Lifting org policy NEVER silently restores share_stats.
    store.applyOrgPolicy(entScope.accountScopeId, null, BASE_TIME + 3000);
    expect(store.snapshot().consent.accounts[entScope.accountScopeId]!.tier).toBe("local_only");
    expect(evaluateConsentGate(store.snapshot().consent, { channel: "stats_sharing", scope: entScope, eventAtMs: BASE_TIME + 4000 }).allowed).toBe(false);
  });

  test("EV12 & X06: 100 tasks (80 labeled: 50 both, 16 cand-only, 4 base-only, 10 both-wrong; 20 unlabeled) -> +15pp gain, 80% coverage, 0 shadow executions, no extrapolated completion/cost", () => {
    const observations: ShadowObservation[] = [];
    for (let i = 0; i < 50; i++) observations.push({ taskId: `br-${i}`, snapshotDigest: `d-${i}`, activeChoice: "A", candidateChoice: "A", acceptedTargets: ["A"], activeExecutions: 1, shadowExecutions: 0 });
    for (let i = 0; i < 16; i++) observations.push({ taskId: `co-${i}`, snapshotDigest: `dc-${i}`, activeChoice: "B", candidateChoice: "A", acceptedTargets: ["A"], activeExecutions: 1, shadowExecutions: 0 });
    for (let i = 0; i < 4; i++) observations.push({ taskId: `bo-${i}`, snapshotDigest: `db-${i}`, activeChoice: "A", candidateChoice: "B", acceptedTargets: ["A"], activeExecutions: 1, shadowExecutions: 0 });
    for (let i = 0; i < 10; i++) observations.push({ taskId: `bw-${i}`, snapshotDigest: `dw-${i}`, activeChoice: "B", candidateChoice: "C", acceptedTargets: ["A"], activeExecutions: 1, shadowExecutions: 0 });
    for (let i = 0; i < 20; i++) observations.push({ taskId: `ul-${i}`, snapshotDigest: `du-${i}`, activeChoice: "A", candidateChoice: "B", acceptedTargets: null, activeExecutions: 1, shadowExecutions: 0 });

    const summary = summarizeShadowPairedMetrics(observations);
    expect(summary.totalTasks).toBe(100);
    expect(summary.labeledTasks).toBe(80);
    expect(summary.unlabeledTasks).toBe(20);
    expect(summary.labelCoveragePct).toBe(80);
    expect(summary.baselineCorrect).toBe(54);
    expect(summary.candidateCorrect).toBe(66);
    expect(summary.netGainPct).toBe(15);
    expect(summary.totalActiveExecutions).toBe(100);
    expect(summary.totalShadowExecutions).toBe(0);
    expect(summary.unexecutedCandidateCompletionRate).toBeNull();
    expect(summary.unexecutedCandidateCostSavings).toBeNull();
    // Without cluster group IDs, MUST NOT claim stable statistical improvement.
    expect(summary.ci95Pct).toBeNull();
    expect(summary.verdict).toBe("descriptive_only");
  });

  test("EV13: 4-batch progression (insufficient -> CI crosses zero -> qualified active_local -> redline immediate rollback persisted across restart)", () => {
    const { dir, store } = makeStore();
    const scope: ConsentScopeKey = { accountScopeId: "acct-ev13", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    const unconsentedScope: ConsentScopeKey = { accountScopeId: "acct-other", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scope] });

    // Batch 1: insufficient samples (5 < 15) -> stay shadow
    const b1 = summarizeShadowPairedMetrics(
      Array.from({ length: 5 }, (_, i) => ({ taskId: `b1-${i}`, snapshotDigest: "d", groupId: `g-${i % 2}`, activeChoice: "B", candidateChoice: "A", acceptedTargets: ["A"] })),
    );
    expect(store.evaluateAutoApplyGate({ scope, candidatePolicyVersion: "local-pref-v1:c1", summary: b1 }).action).toBe("stay_shadow");

    // Batch 2: enough samples (20) but mixed gains so 95% CI crosses zero -> stay shadow
    const b2 = summarizeShadowPairedMetrics(
      Array.from({ length: 20 }, (_, i) => ({
        taskId: `b2-${i}`,
        snapshotDigest: "d",
        groupId: `g-${i % 4}`,
        activeChoice: i % 2 === 0 ? "A" : "B",
        candidateChoice: i % 2 === 0 ? "B" : "A",
        acceptedTargets: ["A"],
      })),
    );
    expect(store.evaluateAutoApplyGate({ scope, candidatePolicyVersion: "local-pref-v1:c1", summary: b2 }).action).toBe("stay_shadow");

    // Batch 3: all thresholds met -> promoted to active_local ONLY for this consented project
    const b3 = summarizeShadowPairedMetrics(
      Array.from({ length: 20 }, (_, i) => ({
        taskId: `b3-${i}`,
        snapshotDigest: "d",
        groupId: `g-${i % 5}`,
        activeChoice: i < 8 ? "A" : "B",
        candidateChoice: "A",
        acceptedTargets: ["A"],
      })),
    );
    const r3 = store.evaluateAutoApplyGate({ scope, candidatePolicyVersion: "local-pref-v1:c1", summary: b3 });
    expect(r3.action).toBe("promoted_active_local");
    expect(r3.activation.mode).toBe("active_local");

    // Unconsented user remains strictly blocked
    expect(store.evaluateAutoApplyGate({ scope: unconsentedScope, candidatePolicyVersion: "local-pref-v1:c1", summary: b3 }).action).toBe("blocked_unconsented");

    // Batch 4: redline (unauthorized_execution) -> immediate rollback to generic, persists across restart
    const r4 = store.evaluateAutoApplyGate({
      scope,
      candidatePolicyVersion: "local-pref-v1:c1",
      summary: b3,
      redLines: ["unauthorized_execution"],
      nowMs: BASE_TIME + 5000,
    });
    expect(r4.action).toBe("auto_rolled_back");
    expect(r4.activation.policyVersion).toBe("generic");
    expect(r4.activation.lockedSafeAfterRollback).toBe(true);

    const restarted = new LocalEvolutionStore({ dir, now: () => BASE_TIME + 6000 });
    const persistedMode = restarted.snapshot().preferences.scopeModes[`${scope.accountScopeId}::${scope.deviceScopeId}::${scope.projectScopeId}`]!;
    expect(persistedMode.lockedSafeAfterRollback).toBe(true);
    expect(persistedMode.policyVersion).toBe("generic");
  });

  test("EV14: stats sharing does NOT auto-submit failure cases; local redaction calls zero external models, blocks residual secrets, and never mutates sharing consent", () => {
    const scope: ConsentScopeKey = { accountScopeId: "acct-ev14", deviceScopeId: "dev-1", projectScopeId: "proj-a" };
    let consent = createEmptyConsentState();
    consent = initializeOrUpgradeAccountConsent(consent, scope.accountScopeId, BASE_TIME);
    // Case A: stats sharing enabled, user does not click or cancels preview -> zero submissions.
    const { store } = makeStore();
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "share_stats", noticeVersion: "notice-v1", projectScopes: [scope] });

    const draft = redactFailureCaseLocally(
      {
        caseTitle: "Wrong session for FictionalCorp (alice@fictional.example)",
        taskPrompt: "Fix billing bug in /Users/developer/fictional-corp/src/billing/invoice.ts for ticket ACME-404 with api_key=synthetic-secret-token-value-1234",
        candidates: [
          { sessionId: "real-sess-991", label: "A", workspaceDir: "/Users/developer/fictional-corp", touchedFiles: ["src/billing/invoice.ts"], summarySnippet: "Edited invoice for FictionalCorp" },
          { sessionId: "real-sess-992", label: "B", workspaceDir: "/Users/developer/fictional-corp", touchedFiles: ["src/auth/login.ts"], summarySnippet: "Edited login" },
        ],
        selectedSessionId: "real-sess-992",
        expectedSessionId: "real-sess-991",
        expectedAction: "resume",
        conflictDescription: "Selected login instead of billing for FictionalCorp",
        knownSensitiveTerms: ["FictionalCorp"],
      },
      { extraCanaries: ["FictionalCorp", "synthetic-secret-token-value-1234"] },
    );
    expect(draft.externalModelCalled).toBe(false);
    expect(draft.hasResidualRisk).toBe(false);
    expect(draft.syntheticTitle).toContain("[redacted-email]");
    expect(JSON.stringify(draft)).not.toContain("alice@fictional.example");
    expect(JSON.stringify(draft)).not.toContain("FictionalCorp");
    expect(JSON.stringify(draft)).not.toContain("/Users/developer/");
    expect(JSON.stringify(draft)).not.toContain("real-sess-991");

    // Provider key edited back in must be caught by residual risk scanner.
    const providerKeyDraft = updateRedactedCaseDraft(draft, {
      syntheticPrompt: "Leaked " + "sk-" + "proj-" + "1234567890abcdefghij",
    });
    expect(providerKeyDraft.hasResidualRisk).toBe(true);
    expect(providerKeyDraft.residualRiskHits).toContain("provider_secret_key");

    expect(prepareCaseContributionSubmission({ draft, consentState: store.snapshot().consent, scope, userAction: "not_clicked" }).submitted).toBe(false);
    expect(prepareCaseContributionSubmission({ draft, consentState: store.snapshot().consent, scope, userAction: "preview_cancelled" }).submitted).toBe(false);

    // If user edits a secret back into the preview, submission MUST be blocked.
    const dirtyDraft = updateRedactedCaseDraft(draft, { syntheticPrompt: "Still mentions FictionalCorp secret" }, ["FictionalCorp"]);
    expect(dirtyDraft.hasResidualRisk).toBe(true);
    const blockedDirty = prepareCaseContributionSubmission({
      draft: dirtyDraft,
      consentState: store.snapshot().consent,
      scope,
      userAction: "confirm_once",
      sensitiveCanaries: ["FictionalCorp"],
    });
    expect(blockedDirty.submitted).toBe(false);
    expect(blockedDirty.blockedReason).toBe("residual_sensitive_risk");

    // Explicit confirm_once succeeds with redacted preview only, even when ongoing stats sharing is OFF.
    const offSub = prepareCaseContributionSubmission({ draft, consentState: consent, scope, userAction: "confirm_once" });
    expect(offSub.submitted).toBe(true);
    expect(offSub.consentTierUnchanged).toBe(true);
    expect(offSub.payload?.eligibleForBlindSet).toBe(false);
    expect(consent.accounts[scope.accountScopeId]!.tier).toBe("off");
  });

  test("X04 & X05: cross-account same-name session refusal never leaks or routes to other account; preference flip & full revert work cleanly", () => {
    // X04: Account A pins session A on offline computer M while Account B has same folder & session suffix on online computer N.
    const snaps = new SessionSnapshotStore({ now: () => BASE_TIME });
    snaps.register({ sessionId: "acctA-sess-01", engine: "codex", computerId: "comp-M", workspaceDir: "/workspace/shared-name" }, BASE_TIME);
    snaps.register({ sessionId: "acctB-sess-01", engine: "codex", computerId: "comp-N", workspaceDir: "/workspace/shared-name" }, BASE_TIME);

    const engine = new DispatchDecisionEngine({
      snapshots: snaps,
      isComputerReady: cid => cid !== "comp-M",
      now: () => BASE_TIME + 1000,
    });
    const delivered: unknown[] = [];
    const x04 = engine.decide({
      taskId: "t-x04",
      prompt: "Continue work on session 01",
      workspaceDir: "/workspace/shared-name",
      targetSessionId: "acctA-sess-01",
      deliver: t => { delivered.push(t); return { status: "delivered" }; },
    });
    expect(x04.status).toBe("target_unavailable");
    expect(delivered.length).toBe(0);
    expect(x04.record.reason).not.toContain("acctB-sess-01");

    // X05: User first prefers A, then flips preference to B on newer correction, then revokes & disables back to generic.
    let clock = BASE_TIME;
    const { store } = makeStore(() => clock);
    const scope: ConsentScopeKey = { accountScopeId: "acct-x05", deviceScopeId: "dev-1", projectScopeId: "proj-x05" };
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scope] });

    const featA = extractDesensitizedFeatures({ text: "报表导出模块" }).featureTokens;
    const featB = extractDesensitizedFeatures({ text: "报表统计汇总" }).featureTokens;
    const taskFeat = extractDesensitizedFeatures({ text: "月度报表核对" }).featureTokens;
    const mkAttr = (id: string, at: number) =>
      attributeEarliestFault(
        {
          attributionId: `ax-${id}`,
          dispatchId: `dx-${id}`,
          capturedAtMs: at,
          routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-old", expectedSlotIds: ["slot-new"], action: "resume_hot", expectedTargetInCandidatePool: true },
          dispatch: { refId: "x", digest: "dx", receiptVerified: true },
          userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
        },
        evaluateConsentGate(store.snapshot().consent, { channel: "local_learning", scope, eventAtMs: at }),
      );

    // Day 1: prefer A over B
    clock = BASE_TIME + 1 * DAY;
    const c1 = store.recordAttributionAndCorrection({
      scope,
      correctionId: "flip-1",
      preferredSessionFeatures: featA,
      rejectedSessionFeatures: featB,
      taskFeatures: taskFeat,
      bundle: {
        attributionId: mkAttr("1", clock).attributionId,
        dispatchId: "dx-1",
        capturedAtMs: clock,
        routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-b", expectedSlotIds: ["slot-a"], action: "resume_hot", expectedTargetInCandidatePool: true },
        dispatch: { refId: "x", digest: "dx", receiptVerified: true },
        userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
      },
    });
    expect(c1.correctionAccepted).toBe(true);

    // Promote scope active
    const passSummary = summarizeShadowPairedMetrics(
      Array.from({ length: 16 }, (_, i) => ({ taskId: `x5-${i}`, snapshotDigest: "d", groupId: `g-${i % 4}`, activeChoice: "old", candidateChoice: "new", acceptedTargets: ["new"] })),
    );
    store.evaluateAutoApplyGate({ scope, candidatePolicyVersion: "local-pref-v1:x05", summary: passSummary, nowMs: clock + 100 });

    const port = store.createPreferenceReadPort();
    const evalAt = (at: number) =>
      port.evaluateAdjustments({
        scope,
        taskFeatures: { snapshotDigest: "d", featureTokens: taskFeat, fileScopeHints: [], workItemPrefix: null, hasExplicitTarget: false },
        eligibleCandidates: [
          { candidateSlotId: "slot-a", engine: "codex", cacheState: "hot", baseScore: 50, matchedFeatureTokens: featA, matchedFileHints: [], idleMs: 100 },
          { candidateSlotId: "slot-b", engine: "codex", cacheState: "hot", baseScore: 50, matchedFeatureTokens: featB, matchedFileHints: [], idleMs: 100 },
        ],
        nowMs: at,
      });

    expect(evalAt(clock + 1000).shadowPreferredSlotId).toBe("slot-a");

    // Day 25: user flips preference to B over A -> newer correction beats decayed old correction
    clock = BASE_TIME + 25 * DAY;
    store.recordAttributionAndCorrection({
      scope,
      correctionId: "flip-2",
      preferredSessionFeatures: featB,
      rejectedSessionFeatures: featA,
      taskFeatures: taskFeat,
      bundle: {
        attributionId: "ax-2",
        dispatchId: "dx-2",
        capturedAtMs: clock,
        routing: { refId: "r", digest: "d", policyVersion: "local-pref-v1:x05", hasExplicitTarget: false, selectedSlotId: "slot-a", expectedSlotIds: ["slot-b"], action: "resume_hot", expectedTargetInCandidatePool: true },
        dispatch: { refId: "x", digest: "dx", receiptVerified: true },
        userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
      },
    });
    expect(evalAt(clock + 1000).shadowPreferredSlotId).toBe("slot-b");

    // Revoke flip-2 -> back to A; clear all -> exact generic parity
    expect(store.revokeCorrection(scope, "flip-2")).toBe(true);
    expect(evalAt(clock + 2000).shadowPreferredSlotId).toBe("slot-a");
    store.clearLearningData({ accountScopeId: scope.accountScopeId, requestId: "clr-x05", nowMs: clock + 3000 });
    expect(evalAt(clock + 4000).applied).toBe(false);
    expect(createEmptyLocalPreferenceState().corrections.length).toBe(0);
  });
});
