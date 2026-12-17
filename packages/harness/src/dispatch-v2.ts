import { evaluateCodexShadowAdvice } from "./codex-shadow.js";
import { estimateSessionCost } from "./portable/session-cost.js";
import {
  canonicalSessionRefKey, constrainIntentBudgetV2, evaluateScopedQuotaView, inferWorkspacePlatform, normalizeScopePath, resolveDispatchSessionV2,
  SNAPSHOT_ELIGIBILITY_MATRIX, validatePersonalPrior, verifyStepAuthorizationGrant,
  type DispatchDecisionInputV2 as Input, type DispatchDecisionPacketV2 as Packet,
  type PortableCandidateSnapshot, type PortableShadowAdviceSummary, type PreDecisionCandidateExclusionV2 as Exclusion,
  type PreDecisionSnapshotV2, type SessionCardV2, type SessionRef, type SessionSnapshotPortV2,
} from "./portable/contracts-v2.js";
import {
  analyzePromptRelevance, analyzeSessionFeatures, buildPoolIdf, hasAmbiguousRelevanceTie,
  scoreCandidateRelevance, workspaceDirsCompatible,
} from "./relevance.js";
import { isSyntheticSession, type SessionCard } from "./snapshot.js";

type Card = Exclude<SessionCardV2, { readStatus: "unreadable" }>;
type Policy = Input["routingPolicy"];
type Target = NonNullable<Packet["selectedTarget"]>;
type Refusal = NonNullable<Packet["refusal"]>;
type Route = Pick<SessionRef, "computerId" | "engine">;
export type DispatchDecisionResultV2 = { packet: Packet; preDecisionSnapshot: PreDecisionSnapshotV2 };
export const DEFAULT_DISPATCH_STRATEGY_VERSION = "dispatch-v2.0";

export interface DispatchStrategyV2 {
  readonly id: string;
  readonly version: string;
  evaluate(ctx: {
    input: Input;
    candidates: readonly PortableCandidateSnapshot[];
    evaluatePolicy(policy: Policy): DispatchDecisionResultV2;
    select(ref: SessionRef): DispatchDecisionResultV2;
  }): DispatchDecisionResultV2;
}

export function createDispatchStrategyRegistryV2(custom: readonly DispatchStrategyV2[] = []) {
  const registry = new Map<string, DispatchStrategyV2>();
  for (const id of ["fresh_new_only", "legacy_last_session", "shadow", "codex_smart_v1"] as const) {
    registry.set(id, { id, version: DEFAULT_DISPATCH_STRATEGY_VERSION, evaluate: ctx => ctx.evaluatePolicy(id) });
  }
  for (const strategy of custom) registry.set(strategy.id, strategy);
  return registry;
}

export type DispatchOptionsV2 = {
  registry?: ReadonlyMap<string, DispatchStrategyV2>;
  strategyId?: string;
  stalePinMode?: "warn" | "refuse";
  now?: () => number;
};

const BUDGET_1X_CONFIG = {
  codexWeights: { uncached: 1.0, cachedRead: 0.1, cacheWrite: 1.0, output: 1.0 },
  claude1hWeights: { uncached: 1.0, cachedRead: 0.1, cacheWrite: 1.0, output: 1.0 },
  claude5mWeights: { uncached: 1.0, cachedRead: 0.1, cacheWrite: 1.0, output: 1.0 },
} as const;

const defaults = createDispatchStrategyRegistryV2();

function sanitizeSessionRef(ref: SessionRef): SessionRef {
  return {
    accountScope: ref.accountScope,
    computerId: ref.computerId,
    engine: ref.engine,
    sessionId: ref.sessionId,
  };
}

function sanitizeRequestedTarget(r: Packet["requestedTarget"]): Packet["requestedTarget"] {
  return {
    accountScope: r.accountScope,
    computerId: r.computerId,
    engine: r.engine,
    sessionId: r.sessionId,
    pinLevel: r.pinLevel,
    allowEngineFallback: r.allowEngineFallback,
    allowCrossComputer: r.allowCrossComputer,
    defaultComputerId: r.defaultComputerId,
  };
}

function sanitizeSelectedTarget(t: Packet["selectedTarget"]): Packet["selectedTarget"] {
  if (!t) return null;
  return {
    accountScope: t.accountScope,
    computerId: t.computerId,
    engine: t.engine,
    model: t.model,
    sessionId: t.sessionId,
    action: t.action,
    ...(t.substitutedFrom !== undefined ? { substitutedFrom: t.substitutedFrom } : {}),
    ...(t.substitutedReason !== undefined ? { substitutedReason: t.substitutedReason } : {}),
    ...(t.substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent: t.substitutedQuotaPercent } : {}),
    ...(t.userVisibleAuditNote !== undefined ? { userVisibleAuditNote: t.userVisibleAuditNote } : {}),
  };
}

function sanitizeCandidateSnapshot(c: PortableCandidateSnapshot, redactEvidence: boolean): PortableCandidateSnapshot {
  return {
    ref: sanitizeSessionRef(c.ref),
    readStatus: c.readStatus,
    lifecycle: c.lifecycle,
    cacheState: c.cacheState,
    contextTokens: c.contextTokens,
    turnCount: c.turnCount,
    lastActivityAt: c.lastActivityAt,
    score: c.score,
    matchedFiles: redactEvidence ? c.matchedFiles.map(() => "[file]") : [...c.matchedFiles],
    matchedKeywords: redactEvidence ? c.matchedKeywords.map(() => "[keyword]") : [...c.matchedKeywords],
    action: c.action,
    estimatedTokens: c.estimatedTokens,
  };
}

function sanitizeExclusion(e: Exclusion): Exclusion {
  return {
    ref: sanitizeSessionRef(e.ref),
    stage: e.stage,
    reasonCode: e.reasonCode,
    detail: e.detail,
  };
}

function sanitizeQuotaSummaryItem(
  q: PreDecisionSnapshotV2["quotaSnapshotSummary"][number],
): PreDecisionSnapshotV2["quotaSnapshotSummary"][number] {
  return {
    computerId: q.computerId,
    engine: q.engine,
    readStatus: q.readStatus,
    pressureLevel: q.pressureLevel,
    eligibleForAllocation: q.eligibleForAllocation,
    tightestRemainingPct: q.tightestRemainingPct,
  };
}

function sanitizeCostEstimate(ce: Packet["costEstimate"]): Packet["costEstimate"] {
  return {
    budget1xTokens: ce.budget1xTokens,
    billing8xTokens: ce.billing8xTokens,
    ...(ce.threeWay !== undefined ? {
      threeWay: {
        modelVersion: ce.threeWay.modelVersion,
        expectedSteps: ce.threeWay.expectedSteps,
        cacheHitProbability: ce.threeWay.cacheHitProbability,
        cacheZone: ce.threeWay.cacheZone,
        resumeHot: { ...ce.threeWay.resumeHot },
        resumeCold: { ...ce.threeWay.resumeCold },
        expectedResumeTokens: ce.threeWay.expectedResumeTokens,
        openNew: { ...ce.threeWay.openNew },
        chosenAction: ce.threeWay.chosenAction,
        savingsTokens: ce.threeWay.savingsTokens,
        ...(ce.threeWay.briefGenerationCostTokens !== undefined
          ? { briefGenerationCostTokens: ce.threeWay.briefGenerationCostTokens }
          : {}),
        ...(ce.threeWay.evidenceTier !== undefined ? { evidenceTier: ce.threeWay.evidenceTier } : {}),
      },
    } : {}),
    ...(ce.shadowAdvice !== undefined ? {
      shadowAdvice: ce.shadowAdvice ? {
        version: ce.shadowAdvice.version,
        recommendedAction: ce.shadowAdvice.recommendedAction,
        wouldSwitch: ce.shadowAdvice.wouldSwitch,
        modelVerified: ce.shadowAdvice.modelVerified,
        safeForAutoSwitch: ce.shadowAdvice.safeForAutoSwitch,
        guardrail: ce.shadowAdvice.guardrail,
        estimatedBudgetSavingsTokens: ce.shadowAdvice.estimatedBudgetSavingsTokens,
        estimatedBudgetSavingsPct: ce.shadowAdvice.estimatedBudgetSavingsPct,
      } : null,
    } : {}),
  };
}

function sanitizeClarification(c: Packet["clarification"]): Packet["clarification"] {
  if (!c) return undefined;
  return {
    reasonCode: c.reasonCode,
    question: c.question,
    candidateRefs: c.candidateRefs.map(sanitizeSessionRef),
  };
}

function sanitizeRefusal(r: Packet["refusal"]): Packet["refusal"] {
  if (!r) return undefined;
  return { status: r.status, cause: r.cause };
}

function deepFreezeValue<T>(value: T, seen = new Set<unknown>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeValue(item, seen);
    return Object.freeze(value);
  }
  for (const v of Object.values(value as Record<string, unknown>)) deepFreezeValue(v, seen);
  return Object.freeze(value);
}

function cloneStrategyPlainData<T>(value: T, seen = new Map<unknown, unknown>()): T {
  if (typeof value !== "object" || value === null) return value;
  const cached = seen.get(value);
  if (cached) return cached as T;
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    seen.set(value, arr);
    for (const item of value) arr.push(cloneStrategyPlainData(item, seen));
    return arr as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = typeof v === "function" ? v : cloneStrategyPlainData(v, seen);
  }
  return copy as T;
}

function normalizeStepContractTouchScope(step: Input["stepContract"]): Input["stepContract"] {
  const scopePlatform = inferWorkspacePlatform(step.workspaceDir);
  const normalizedTouchScope = step.touchScope.map(p => normalizeScopePath(p, { platform: scopePlatform }) ?? p);
  return {
    ...step,
    acceptanceCriteria: [...step.acceptanceCriteria],
    hardConstraints: [...step.hardConstraints],
    forbiddenActions: [...step.forbiddenActions],
    touchScope: normalizedTouchScope,
    excludeEngines: [...step.excludeEngines],
    inputs: [...step.inputs],
    ...(step.approvalGrant
      ? {
          approvalGrant: {
            ...step.approvalGrant,
            allowedScope: [...step.approvalGrant.allowedScope],
          },
        }
      : {}),
  };
}

function sanitizeCardForStrategy(card: Card, input: Input, allowedRefKeys?: ReadonlySet<string>): Card {
  const auth = input.hostAuth;
  return {
    ...card,
    ref: sanitizeSessionRef(card.ref),
    constraintsHead: [...card.constraintsHead],
    touchedFiles: [...card.touchedFiles],
    mentionedFiles: [...card.mentionedFiles],
    linkedPullRequests: [...card.linkedPullRequests],
    ambiguousFiles: card.ambiguousFiles.map(af => ({
      path: af.path,
      reason: af.reason,
      candidateRefs: af.candidateRefs
        .filter(r => r.accountScope === auth.accountScope && authorized(input, r)
          && (!allowedRefKeys || allowedRefKeys.has(canonicalSessionRefKey(r))))
        .map(sanitizeSessionRef),
    })),
    ...(card.gitContext ? { gitContext: { ...card.gitContext } } : {}),
    provenance: { ...card.provenance },
    ...(card.readStatus === "partial" && card.lastKnown ? { lastKnown: { ...card.lastKnown } } : {}),
  } as Card;
}

function requested(input: Input): Packet["requestedTarget"] {
  const { intent, hostAuth, stepContract } = input;
  const engine = stepContract.pinnedEngine ?? intent.pinnedEngine ?? null;
  const sessionId = resolveDispatchSessionV2(input) ?? null;
  const pinLevel = sessionId ? "session" : engine ? "engine" : intent.pinnedComputerId ? "computer" : "none";
  return {
    accountScope: hostAuth.accountScope, defaultComputerId: hostAuth.defaultComputerId,
    computerId: intent.pinnedComputerId ?? (intent.allowCrossComputer ? null : hostAuth.defaultComputerId),
    engine, sessionId, pinLevel,
    allowEngineFallback: intent.allowEngineFallback && !engine && !sessionId,
    allowCrossComputer: intent.allowCrossComputer === true && !intent.pinnedComputerId,
  };
}

function authorized(input: Input, route: Route) {
  return input.hostAuth.authorizedComputerIds.includes(route.computerId)
    && input.hostAuth.authorizedEngines.includes(route.engine)
    && !input.stepContract.excludeEngines.includes(route.engine);
}

function matches(lock: Packet["requestedTarget"], ref: SessionRef) {
  return (!lock.computerId || lock.computerId === ref.computerId)
    && (!lock.engine || lock.engine === ref.engine) && (!lock.sessionId || lock.sessionId === ref.sessionId);
}

function checkScope(input: Input): Refusal | undefined {
  const { snapshot, hostAuth, stepContract, budgetView } = input;
  if (resolveDispatchSessionV2(input) === null || input.operationId !== stepContract.operationId || input.taskId !== budgetView.taskId) {
    return { status: "target_unavailable", cause: "unauthorized_scope" };
  }
  const ws = stepContract.workspaceDir;
  if (!ws || !ws.trim() || ws.replace(/\\/g, "/").split("/").some(seg => seg.trim() === "..")) {
    return { status: "target_unavailable", cause: "unauthorized_scope" };
  }
  if (snapshot.accountScope !== hostAuth.accountScope) return { status: "target_unavailable", cause: "unauthorized_scope" };
  if (snapshot.authorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return { status: "approval_required", cause: "authorization_revision_stale" };
  }
  const auth = verifyStepAuthorizationGrant(stepContract, hostAuth, input.now);
  if (!auth.valid) return { status: auth.status, cause: auth.cause };
  const lock = requested(input);
  if ((!lock.allowCrossComputer && !lock.computerId) || (lock.computerId && !hostAuth.authorizedComputerIds.includes(lock.computerId))
    || (lock.engine && (!hostAuth.authorizedEngines.includes(lock.engine) || stepContract.excludeEngines.includes(lock.engine)))
    || (input.intent.pinnedEngine && lock.engine !== input.intent.pinnedEngine)) {
    return { status: "target_unavailable", cause: "unauthorized_scope" };
  }
}

function sessionOf(card: Card): SessionCard {
  return {
    ...card.ref, workspaceDir: card.workspaceDir, workItemId: card.workItemId?.trim() || undefined, gitContext: card.gitContext,
    model: card.model ?? undefined, lastHumanMessage: card.lastHumanMessage,
    touchedFiles: [...card.touchedFiles], linkedPullRequests: [...card.linkedPullRequests],
    cacheState: card.cacheState === "hot" ? "hot" : "cold", turnCount: card.turnCount ?? 0,
    lastActivityAt: card.lastActivityAt ?? card.readAt, contextTokens: card.contextTokens ?? (card.readStatus === "partial" ? card.lastKnown?.contextTokens : null) ?? 0,
    lifecycle: card.lifecycle === "unknown" ? "closed_recoverable" : card.lifecycle,
  };
}

function targetFor(input: Input, route: Route, card?: Card): Target {
  return {
    accountScope: input.hostAuth.accountScope, computerId: route.computerId, engine: route.engine,
    model: card?.model ?? null, sessionId: card?.ref.sessionId ?? null,
    action: !card ? "open_new" : card.cacheState === "hot" ? "resume_hot" : "resume_cold",
  };
}

function rank(input: Input, cards: Card[], legacy: boolean) {
  const { stepContract: step, intent } = input;
  const reqWorkItem = intent.workItemId?.trim() || undefined;
  const promptAnalysis = analyzePromptRelevance({
    prompt: step.brief, workspaceDir: step.workspaceDir, targetFiles: intent.targetFiles, workItemId: reqWorkItem,
  });
  const pool = cards.map(card => {
    const session = { ...sessionOf(card), branch: card.gitContext?.branch, title: card.title };
    return { card, session, features: analyzeSessionFeatures(session),
      sameWorkspace: workspaceDirsCompatible(card.workspaceDir, step.workspaceDir),
      sameWorkItem: Boolean(reqWorkItem && reqWorkItem === (card.workItemId?.trim() || undefined)) };
  });
  const poolIdf = buildPoolIdf(pool.map(p => p.features));
  const eligibleWorkspaceCount = pool.filter(p => p.sameWorkspace).length;
  return pool.flatMap(item => {
    const detail = scoreCandidateRelevance({ ...item, promptAnalysis, poolIdf, eligibleWorkspaceCount });
    if (legacy ? !item.sameWorkspace : !detail || (detail.eligibleViaContinuityOnly && !promptAnalysis.hasContinuationIntent)) return [];
    return [{ ...item, detail, relevanceScore: detail?.relevanceScore ?? 0, score: detail?.totalScore ?? 0 }];
  }).sort((a, b) => (legacy ? 0 : b.relevanceScore - a.relevanceScore) || b.session.lastActivityAt - a.session.lastActivityAt);
}

function cost(
  input: Input,
  route: Route,
  card?: Card,
  handoffOverride?: {
    budgetHandoff?: Input["contextHandoff"];
    billingHandoff?: Input["contextHandoff"];
  },
) {
  const session = card && sessionOf(card);
  const calibration = input.modelCalibrations[route.engine];
  const promptTokens = Math.max(1, Math.ceil(input.stepContract.brief.length / 4));
  const extraPromptTokens = Math.max(0, promptTokens - 100);
  const effectiveBillingHandoff = handoffOverride?.billingHandoff ?? input.contextHandoff;
  const effectiveBudgetHandoff = handoffOverride?.budgetHandoff ?? input.contextHandoff;
  const threeWay = estimateSessionCost({
    engine: route.engine, model: session?.model, contextTokens: session?.contextTokens ?? 0,
    idleMs: card?.idleMs ?? 0, prompt: input.stepContract.brief, cacheStateHint: session?.cacheState,
    expectedSteps: input.expectedFollowupSteps, contextHandoff: effectiveBillingHandoff,
  });
  const budgetThreeWay = estimateSessionCost({
    engine: route.engine, model: session?.model, contextTokens: session?.contextTokens ?? 0,
    idleMs: card?.idleMs ?? 0, prompt: input.stepContract.brief, cacheStateHint: session?.cacheState,
    expectedSteps: input.expectedFollowupSteps, contextHandoff: effectiveBudgetHandoff, config: BUDGET_1X_CONFIG,
  });
  const advice = session && route.engine === "codex" ? evaluateCodexShadowAdvice({
    session: { ...session, lastActivityAt: input.now - (card?.idleMs ?? 0) }, now: input.now,
    actualAction: session.cacheState === "hot" ? "resume_hot" : "resume_cold",
    explicitTargetSession: false, expectedFollowupSteps: input.expectedFollowupSteps, contextHandoff: effectiveBudgetHandoff,
  }) : null;
  const promptAwareSavingsTokens = budgetThreeWay.expectedResumeTokens - budgetThreeWay.openNew.estimatedTokens;
  const promptAwareSavingsPct = budgetThreeWay.expectedResumeTokens > 0
    ? Number(((100 * promptAwareSavingsTokens) / budgetThreeWay.expectedResumeTokens).toFixed(2))
    : 0;
  const minCalibrationPct = calibration?.minSavingsPct ?? 10;
  const promptBlocksSwitch = extraPromptTokens > 0 && promptAwareSavingsPct < minCalibrationPct;
  const modelVerified = Boolean(advice?.modelVerified && session?.model && calibration?.calibratedModels.includes(session.model));
  const shadowAdvice: PortableShadowAdviceSummary | null = advice ? {
    version: advice.version,
    recommendedAction: promptBlocksSwitch ? (session?.cacheState === "hot" ? "resume_hot" : "resume_cold") : advice.recommendedAction,
    wouldSwitch: promptBlocksSwitch ? false : advice.wouldSwitch,
    modelVerified,
    safeForAutoSwitch: !promptBlocksSwitch && modelVerified && advice.safeForAutoSwitch,
    guardrail: promptBlocksSwitch ? (promptAwareSavingsTokens > 0 ? "below_min_savings" : null) : advice.guardrail,
    estimatedBudgetSavingsTokens: extraPromptTokens > 0 ? promptAwareSavingsTokens : advice.estimatedBudgetSavingsTokens,
    estimatedBudgetSavingsPct: extraPromptTokens > 0 ? promptAwareSavingsPct : advice.estimatedBudgetSavingsPct,
  } : session ? {
    version: threeWay.modelVersion, recommendedAction: session.cacheState === "hot" ? "resume_hot" : "resume_cold",
    wouldSwitch: false, modelVerified: false, safeForAutoSwitch: false, guardrail: "uncalibrated_engine",
    estimatedBudgetSavingsTokens: 0, estimatedBudgetSavingsPct: 0,
  } : null;
  const brief = advice?.recommendedAction === "open_new_with_brief";
  const canSwitch = Boolean(card && shadowAdvice?.safeForAutoSwitch && calibration
    && promptAwareSavingsPct >= calibration.minSavingsPct
    && shadowAdvice.estimatedBudgetSavingsPct >= calibration.minSavingsPct
    && input.engineCapabilities.snapshotEngines.includes(route.engine)
    && (!brief || input.engineCapabilities.supportsTurnEndBrief(route.engine))
    && SNAPSHOT_ELIGIBILITY_MATRIX[card.readStatus].costSwitch);
  function estimate(open: boolean, extraHandoffBudgetTokens = 0, extraHandoffBillingTokens = extraHandoffBudgetTokens): Packet["costEstimate"] {
    const budget1xTokens = Math.max(
      0,
      Math.round((open ? budgetThreeWay.openNew.estimatedTokens : budgetThreeWay.expectedResumeTokens) + extraHandoffBudgetTokens),
    );
    const baseBilling = route.engine === "codex"
      ? (open ? threeWay.openNew.estimatedTokens : threeWay.expectedResumeTokens)
      : null;
    const billing8xTokens = baseBilling !== null ? Math.max(0, Math.round(baseBilling + extraHandoffBillingTokens)) : null;
    return { threeWay, shadowAdvice, budget1xTokens, billing8xTokens };
  }
  return { estimate, canSwitch, brief, preferredNew: shadowAdvice?.wouldSwitch && modelVerified };
}

function decide(rawInput: Input, options: DispatchOptionsV2, refreshFailure?: Refusal): DispatchDecisionResultV2 {
  const normalizedWorkItemId = rawInput.intent.workItemId?.trim() || undefined;
  const normalizedIntent: Input["intent"] = normalizedWorkItemId === rawInput.intent.workItemId
    ? rawInput.intent
    : {
        ...rawInput.intent,
        ...(normalizedWorkItemId !== undefined ? { workItemId: normalizedWorkItemId } : { workItemId: undefined }),
      };
  const input: Input = normalizedIntent === rawInput.intent ? rawInput : { ...rawInput, intent: normalizedIntent };
  const { hostAuth: auth, snapshot, stepContract, intent, engineCapabilities: caps } = input;
  const budgetView = constrainIntentBudgetV2(input.budgetView, intent.budgetCeilingTokens);
  const lock = requested(input);
  const strategy = (options.registry ?? defaults).get(options.strategyId ?? input.routingPolicy);
  const excludedCandidates: Exclusion[] = [];
  const quotaSnapshotSummary: PreDecisionSnapshotV2["quotaSnapshotSummary"][number][] = [];
  let candidates: PortableCandidateSnapshot[] = [];
  let algorithmPreferred: Packet["selectedTarget"] = null;

  const cleanStepContract = normalizeStepContractTouchScope(stepContract);
  const strategyRegistrySnapshot = snapshot;

  function finish(decisionKind: Packet["decisionKind"], reason: string, fields: Partial<Packet> = {}): DispatchDecisionResultV2 {
    const cleanSelected = sanitizeSelectedTarget(fields.selectedTarget ?? null);
    const cleanCandidates = (fields.candidates ?? candidates).map(c => sanitizeCandidateSnapshot(c, false));
    const cleanCostEstimate = sanitizeCostEstimate(fields.costEstimate ?? { budget1xTokens: 0, billing8xTokens: null });
    const cleanClarification = sanitizeClarification(fields.clarification);
    const cleanRefusal = sanitizeRefusal(fields.refusal);
    const cleanHandoffSourceRef = fields.handoffSourceRef ? sanitizeSessionRef(fields.handoffSourceRef) : fields.handoffSourceRef ?? null;
    const packet: Packet = {
      dispatchId: input.dispatchId ?? input.operationId,
      operationId: input.operationId,
      taskId: input.taskId,
      userRequestId: input.userRequestId,
      decidedAt: input.now,
      snapshotDigest: strategyRegistrySnapshot.snapshotDigest,
      authorizationRevision: strategyRegistrySnapshot.authorizationRevision,
      requestedTarget: sanitizeRequestedTarget(lock),
      decisionKind,
      reason,
      stepContract: cleanStepContract,
      policyVersion: strategy?.version ?? DEFAULT_DISPATCH_STRATEGY_VERSION,
      selectedTarget: cleanSelected,
      candidates: cleanCandidates,
      costEstimate: cleanCostEstimate,
      handoffMode: fields.handoffMode ?? "delta_only",
      ...(cleanHandoffSourceRef ? { handoffSourceRef: cleanHandoffSourceRef } : {}),
      ...(cleanClarification ? { clarification: cleanClarification } : {}),
      ...(cleanRefusal ? { refusal: cleanRefusal } : {}),
    };
    return {
      packet,
      preDecisionSnapshot: {
        schemaVersion: "pre-decision-snapshot-v2",
        dispatchId: packet.dispatchId,
        operationId: packet.operationId,
        userRequestId: packet.userRequestId,
        taskId: packet.taskId,
        decidedAt: packet.decidedAt,
        snapshotDigest: packet.snapshotDigest,
        authorizationRevision: packet.authorizationRevision,
        policyVersion: packet.policyVersion,
        decisionKind: packet.decisionKind,
        requestedTarget: sanitizeRequestedTarget(packet.requestedTarget),
        algorithmPreferred: sanitizeSelectedTarget(algorithmPreferred),
        selectedTarget: sanitizeSelectedTarget(packet.selectedTarget),
        candidates: packet.candidates.map(c => sanitizeCandidateSnapshot(c, true)),
        excludedCandidates: excludedCandidates.map(sanitizeExclusion),
        quotaSnapshotSummary: quotaSnapshotSummary.map(sanitizeQuotaSummaryItem),
        costEstimate: sanitizeCostEstimate(packet.costEstimate),
        handoffMode: packet.handoffMode,
        ...(cleanHandoffSourceRef ? { handoffSourceRef: sanitizeSessionRef(cleanHandoffSourceRef) } : {}),
        ...(cleanClarification ? { clarification: sanitizeClarification(cleanClarification) } : {}),
        ...(cleanRefusal ? { refusal: sanitizeRefusal(cleanRefusal) } : {}),
        redacted: true,
      },
    };
  }
  function refuse(cause: Refusal["cause"], status: Refusal["status"] = "target_unavailable") {
    return finish("refuse", cause, { refusal: { status, cause } });
  }

  const invalid = checkScope(input) ?? refreshFailure;
  if (invalid) return refuse(invalid.cause, invalid.status);
  if (!strategy) throw new Error("Unknown dispatch strategy");
  const requestedComputers = input.computers.filter(host => !lock.computerId || host.computerId === lock.computerId);
  const onlineComputers = requestedComputers.filter(host => host.online);
  if (!onlineComputers.length) return refuse("computer_offline");
  const authComputers = onlineComputers.filter(host => auth.authorizedComputerIds.includes(host.computerId));
  if (!authComputers.length) return refuse("unauthorized_scope");

  const routes = input.computers.flatMap(host => {
    if (!host.online || !auth.authorizedComputerIds.includes(host.computerId)) return [];
    return host.deliverableEngines.flatMap(engine => {
      const route = { computerId: host.computerId, engine };
      if (!authorized(input, route) || !caps.schedulerEngines.includes(engine) || !caps.deliverableEngines.includes(engine)) return [];
      const quota = evaluateScopedQuotaView(input.quotas, engine, host.computerId, auth.accountScope, input.quotaPressureThreshold);
      const { readStatus, pressureLevel, tightestRemainingPct } = quota;
      quotaSnapshotSummary.push({
        ...route, readStatus, pressureLevel, tightestRemainingPct,
        eligibleForAllocation: !quota.hasAnyEntries || quota.eligibleEntries.length > 0,
      });
      return [{ ...route, quota }];
    });
  });
  const available = routes.filter(r => !lock.computerId || lock.computerId === r.computerId);
  const allowed = available.filter(r => !lock.engine || lock.engine === r.engine);
  if (!allowed.length) {
    const anyAuthEngineDenied = authComputers.some(host =>
      host.deliverableEngines.some(engine =>
        (!lock.engine || lock.engine === engine)
        && caps.schedulerEngines.includes(engine)
        && caps.deliverableEngines.includes(engine)
        && !authorized(input, { computerId: host.computerId, engine })),
    );
    return refuse(anyAuthEngineDenied ? "unauthorized_scope" : "engine_unavailable");
  }
  const routeFor = (ref: SessionRef) => routes.find(r => r.engine === ref.engine && r.computerId === ref.computerId);
  const scoped = snapshot.cards.filter(c => c.ref.accountScope === auth.accountScope && authorized(input, c.ref));
  const pinned = lock.sessionId ? scoped.filter(c => matches(lock, c.ref)) : [];
  let explicit: Card | undefined;
  if (lock.sessionId) {
    const card = pinned[0];
    if (!card || pinned.length !== 1) {
      const sameAcctUnauthorized = snapshot.cards.some(
        c => c.ref.accountScope === auth.accountScope && c.ref.sessionId === lock.sessionId && !authorized(input, c.ref),
      );
      return refuse(sameAcctUnauthorized ? "unauthorized_scope" : "session_not_found");
    }
    if (card.readStatus === "unreadable" || !card.hasReliableRuntimeLifecycle
      || card.lifecycle === "unknown" || (card.readStatus === "stale" && options.stalePinMode === "refuse")) return refuse("session_not_found");
    if (isSyntheticSession({ sessionId: card.ref.sessionId, workspaceDir: card.workspaceDir, humanMessage: card.lastHumanMessage })) {
      return refuse("session_not_found");
    }
    if (!workspaceDirsCompatible(card.workspaceDir, cleanStepContract.workspaceDir)) {
      return refuse("unauthorized_scope");
    }
    if (card.lifecycle === "archived") return refuse("session_archived");
    if (intent.eligibleSessionIds && card.readStatus !== "fresh") return refuse("session_not_found");
    if (card.lifecycle === "waiting_user" || (card.lifecycle === "working" &&
        (intent.eligibleSessionIds || intent.allowQueueMatchedBusy === false))) return refuse("session_busy");
    const host = input.computers.find(c => c.computerId === card.ref.computerId);
    if (!host?.online) return refuse("computer_offline");
    if (!routeFor(card.ref)) return refuse("engine_unavailable");
    explicit = card;
  }
  if (budgetView.halted || !(budgetView.remainingTokens > 0)) return refuse("budget_exceeded", "budget_exceeded");

  const requestedWorkItem = intent.workItemId?.trim() || null;
  const sameWsNonArchived = scoped.filter((c): c is Card =>
    c.readStatus !== "unreadable"
    && c.lifecycle !== "archived"
    && !isSyntheticSession({ sessionId: c.ref.sessionId, workspaceDir: c.workspaceDir, humanMessage: c.lastHumanMessage })
    && workspaceDirsCompatible(c.workspaceDir, cleanStepContract.workspaceDir));
  const exactWorkMatches = requestedWorkItem
    ? sameWsNonArchived.filter(c =>
        (c.workItemId?.trim() || null) === requestedWorkItem
        && matches(lock, c.ref)
        && caps.snapshotEngines.includes(c.ref.engine))
    : [];
  const pool: Card[] = [];
  for (const card of scoped) {
    const { ref } = card;
    const exclude = (stage: Exclusion["stage"], reasonCode: string) =>
      excludedCandidates.push({ ref, stage, reasonCode, detail: reasonCode });
    if (card === explicit && (card.readStatus !== "fresh" || card.lifecycle === "working")) continue;
    if (card.readStatus === "unreadable" || SNAPSHOT_ELIGIBILITY_MATRIX[card.readStatus].autoSelect !== true) {
      exclude("snapshot_matrix", card.readStatus);
    } else if (!workspaceDirsCompatible(card.workspaceDir, cleanStepContract.workspaceDir)) {
      exclude("availability", "cross_workspace");
    } else if (!routeFor(ref) || !caps.snapshotEngines.includes(ref.engine)
      || !["idle_open", "closed_recoverable"].includes(card.lifecycle)
      || isSyntheticSession({ sessionId: ref.sessionId, workspaceDir: card.workspaceDir, humanMessage: card.lastHumanMessage })) {
      exclude("availability", "not_available");
    } else if (card.contextTokens === 0 && !card.turnCount && !card.lastHumanMessage && !card.touchedFiles.length
      && !(requestedWorkItem && requestedWorkItem === (card.workItemId?.trim() || null))) {
      exclude("availability", "empty_context");
    } else {
      pool.push(card);
      if (!matches(lock, ref)) exclude("pin_lock", "pinned_elsewhere");
      else if (routeFor(ref)?.quota.blocksDispatch) exclude("quota", "quota_exhausted");
    }
  }
  const unlockedRanking = rank(input, pool, false);
  const unlocked = unlockedRanking[0]?.card ?? explicit;
  const first = unlocked ? routeFor(unlocked.ref)! : routes[0];
  algorithmPreferred = targetFor(input, first, unlocked && !cost(input, first, unlocked).preferredNew ? unlocked : undefined);

  const eligible = pool.filter(card => matches(lock, card.ref) && !routeFor(card.ref)!.quota.blocksDispatch);
  const blocked = pool.filter(card => matches(lock, card.ref) && routeFor(card.ref)!.quota.blocksDispatch);
  const eligibleRanked = pool.length === eligible.length ? unlockedRanking : rank(input, eligible, false);
  const blockedRanked = blocked.length
    ? rank(input, blocked, input.routingPolicy === "legacy_last_session")
        .slice()
        .sort((x, y) => Number(y.sameWorkItem) - Number(x.sameWorkItem)
          || (input.routingPolicy === "legacy_last_session"
            ? (y.card.lastActivityAt ?? 0) - (x.card.lastActivityAt ?? 0)
            : y.relevanceScore - x.relevanceScore))
    : [];
  const blockedExactWork = blockedRanked.some(b => b.sameWorkItem);
  const eligibleExactWork = eligibleRanked.some(r => r.sameWorkItem);
  const exactWorkStateScore = (c: Card) =>
    (c.readStatus === "fresh" ? 0 : 2) + (["idle_open", "closed_recoverable", "working"].includes(c.lifecycle) ? 0 : 1);
  const rankedExactWorkMatches = exactWorkMatches.length
    ? rank(input, exactWorkMatches, input.routingPolicy === "legacy_last_session")
        .slice()
        .sort((x, y) => exactWorkStateScore(x.card) - exactWorkStateScore(y.card)
          || (input.routingPolicy === "legacy_last_session" ? 0 : (y.relevanceScore - x.relevanceScore || y.score - x.score))
          || (y.card.lastActivityAt ?? 0) - (x.card.lastActivityAt ?? 0))
    : [];
  const blockedExactWorkCard = !eligibleExactWork ? rankedExactWorkMatches[0]?.card : undefined;
  const maxEligibleLegacyTs = eligible.length ? Math.max(...eligible.map(c => c.lastActivityAt ?? 0)) : -1;
  const maxBlockedLegacyTs = blockedRanked.length ? (blockedRanked[0]!.card.lastActivityAt ?? 0) : -1;
  const hasStrongEligible = eligibleExactWork || (
    !blockedExactWork && !blockedExactWorkCard && (
      input.routingPolicy === "legacy_last_session"
        ? eligible.length > 0 && maxEligibleLegacyTs >= maxBlockedLegacyTs
        : eligibleRanked.some(r => {
            const cardWorkItem = r.card.workItemId?.trim() || null;
            return !(requestedWorkItem && cardWorkItem && cardWorkItem !== requestedWorkItem)
              && !r.detail?.eligibleViaContinuityOnly && r.relevanceScore > 0;
          })
    )
  );
  const blockedOutranksEligible =
    Boolean(blockedExactWorkCard)
    || (blockedRanked.length > 0
      && (
        (blockedExactWork && !eligibleExactWork)
        || (!hasStrongEligible && (
          eligibleRanked.length === 0
          || (input.routingPolicy === "legacy_last_session"
            ? maxBlockedLegacyTs > maxEligibleLegacyTs
            : blockedRanked.some(b => b.sameWorkItem || (!b.detail?.eligibleViaContinuityOnly && b.relevanceScore > (eligibleRanked[0]?.relevanceScore ?? 0))))
        ))
      ));
  const effectiveEligible = blockedOutranksEligible ? [] : eligible;
  const ranked = blockedOutranksEligible ? [] : eligibleRanked;
  const blockedPreference = blockedExactWorkCard ?? blockedRanked[0]?.card;
  const lockedWorkItemOwner = blockedExactWorkCard ?? (eligibleExactWork ? eligibleRanked.find(r => r.sameWorkItem)?.card : undefined);
  const exactWorkMatchKeys = new Set(exactWorkMatches.map(c => canonicalSessionRefKey(c.ref)));
  function summarize(card: Card, score: number, detail?: typeof ranked[number]["detail"]): PortableCandidateSnapshot {
    const { ref, readStatus, lifecycle, cacheState, contextTokens, turnCount, lastActivityAt } = card;
    return { ref: sanitizeSessionRef(ref), readStatus, lifecycle, cacheState, contextTokens, turnCount, lastActivityAt, score,
      matchedFiles: detail?.matchedFiles ?? [], matchedKeywords: detail?.matchedKeywords ?? [],
      action: targetFor(input, ref, card).action,
      estimatedTokens: cost(input, ref, card).estimate(false).budget1xTokens };
  }
  candidates = explicit ? [summarize(explicit, 0)] : ranked.slice(0, 5).map(p => summarize(p.card, p.relevanceScore, p.detail));

  function select(card: Card | undefined, policy: Policy, candidatesOverride?: PortableCandidateSnapshot[]): DispatchDecisionResultV2 {
    const preferred = card ?? (policy !== "fresh_new_only" ? blockedPreference : undefined);
    const openNewRoute = !preferred
      ? (allowed.find(r => r.quota.allowsAutoSwitch && !r.quota.isPressured)
        ?? allowed.find(r => !r.quota.blocksDispatch && !r.quota.isPressured)
        ?? allowed.find(r => !r.quota.blocksDispatch)
        ?? allowed[0])
      : allowed[0];
    const source = preferred ? routeFor(preferred.ref)! : openNewRoute;
    const q = source.quota;
    const needsHistoryHandoff = Boolean(preferred && policy !== "fresh_new_only");
    const handoffReliable =
      input.contextHandoff?.reliability === "self_contained"
      || input.contextHandoff?.reliability === "verified_brief";
    const alternativeAllowed = !needsHistoryHandoff || handoffReliable;
    const canTryFallback = lock.allowEngineFallback && alternativeAllowed && (q.blocksDispatch || (q.allowsAutoSwitch && q.isPressured));
    const alternative = canTryFallback
      ? (allowed.find(r => r.engine !== source.engine && r.computerId === source.computerId
          && r.quota.allowsAutoSwitch && !r.quota.blocksDispatch && !r.quota.isPressured)
        ?? (q.blocksDispatch
          ? allowed.find(r => r.engine !== source.engine && r.computerId === source.computerId
              && r.quota.allowsAutoSwitch && !r.quota.blocksDispatch)
          : undefined))
      : undefined;
    if (!alternative && q.blocksDispatch) {
      const trustedAltExists = allowed.some(r =>
        r.engine !== source.engine
        && r.computerId === source.computerId
        && r.quota.allowsAutoSwitch
        && !r.quota.blocksDispatch);
      if (needsHistoryHandoff && !handoffReliable && lock.allowEngineFallback && trustedAltExists && preferred) {
        return finish("clarify", "insufficient_evidence", {
          clarification: {
            reasonCode: "insufficient_evidence",
            question: "当前会话所在引擎配额已耗尽且上下文交接未获可靠证明，是否允许在其他引擎新开会话继续？",
            candidateRefs: [sanitizeSessionRef(preferred.ref)],
          },
        });
      }
      return refuse("quota_exhausted");
    }
    const route = alternative ?? source;
    const retained = alternative ? undefined : card;
    const analysis = cost(input, route, retained);
    const canKeepLockedWork = !lockedWorkItemOwner || Boolean(analysis.brief);
    const switched = input.routingPolicy === "codex_smart_v1" && policy === "codex_smart_v1" && !lock.sessionId
      && retained?.lifecycle !== "working" && canKeepLockedWork
      && analysis.canSwitch && route.quota.allowsAutoSwitch;
    const substitutedReason = q.blocksDispatch ? "quota_exhausted" : "quota_pressure";
    const selectedTarget: Target = {
      ...targetFor(input, route, switched ? undefined : retained),
      ...(alternative ? {
        substitutedFrom: source.engine, substitutedReason,
        ...(q.tightestRemainingPct !== null ? { substitutedQuotaPercent: 100 - q.tightestRemainingPct } : {}),
        userVisibleAuditNote: `${source.engine} 配额受限，已切换至 ${route.engine}。`,
      } : retained?.readStatus === "stale" ? { userVisibleAuditNote: "指定会话快照已过期，已禁用成本切换。" } : {}),
    };
    let costEstimate: Packet["costEstimate"];
    if (alternative && needsHistoryHandoff && preferred) {
      const briefHandoffMeta = {
        ...(input.contextHandoff ?? {}),
        reliability: "verified_brief" as const,
        briefSource: input.contextHandoff?.briefSource ?? ("pre_cached_turn_end" as const),
        ...(input.contextHandoff?.briefGenerationCostTokens !== undefined
          ? { briefGenerationCostTokens: input.contextHandoff.briefGenerationCostTokens }
          : {}),
      };
      const targetAlreadyChargedBrief = input.contextHandoff?.reliability === "verified_brief"
        ? estimateSessionCost({
            engine: route.engine,
            contextTokens: 0,
            idleMs: 0,
            prompt: input.stepContract.brief,
            expectedSteps: input.expectedFollowupSteps,
            contextHandoff: input.contextHandoff,
            config: BUDGET_1X_CONFIG,
          }).briefGenerationCostTokens ?? 0
        : 0;
      const targetAlreadyChargedBilling = input.contextHandoff?.reliability === "verified_brief" && route.engine === "codex"
        ? estimateSessionCost({
            engine: route.engine,
            contextTokens: 0,
            idleMs: 0,
            prompt: input.stepContract.brief,
            expectedSteps: input.expectedFollowupSteps,
            contextHandoff: input.contextHandoff,
          }).briefGenerationCostTokens ?? 0
        : 0;
      const sourceBriefBudget = estimateSessionCost({
        engine: source.engine,
        model: preferred.model,
        contextTokens: preferred.contextTokens ?? 0,
        idleMs: preferred.idleMs ?? 0,
        prompt: input.stepContract.brief,
        expectedSteps: input.expectedFollowupSteps,
        contextHandoff: briefHandoffMeta,
        config: BUDGET_1X_CONFIG,
      }).briefGenerationCostTokens ?? 0;
      const sourceBriefBilling = source.engine === "codex"
        ? estimateSessionCost({
            engine: source.engine,
            model: preferred.model,
            contextTokens: preferred.contextTokens ?? 0,
            idleMs: preferred.idleMs ?? 0,
            prompt: input.stepContract.brief,
            expectedSteps: input.expectedFollowupSteps,
            contextHandoff: briefHandoffMeta,
          }).briefGenerationCostTokens ?? 0
        : sourceBriefBudget;
      const extraHandoffBudget = Math.max(0, sourceBriefBudget - targetAlreadyChargedBrief);
      const extraHandoffBilling = Math.max(0, sourceBriefBilling - targetAlreadyChargedBilling);
      const combinedBriefBudget = targetAlreadyChargedBrief + extraHandoffBudget;
      const combinedBriefBilling = targetAlreadyChargedBilling + extraHandoffBilling;
      costEstimate = cost(input, route, retained, {
        budgetHandoff: { ...briefHandoffMeta, briefGenerationCostTokens: combinedBriefBudget },
        billingHandoff: {
          ...briefHandoffMeta,
          briefGenerationCostTokens: route.engine === "codex" ? combinedBriefBilling : combinedBriefBudget,
        },
      }).estimate(selectedTarget.action === "open_new");
    } else {
      costEstimate = analysis.estimate(selectedTarget.action === "open_new");
    }
    if (costEstimate.budget1xTokens > budgetView.remainingTokens) {
      return finish("refuse", "budget_exceeded", { costEstimate, refusal: { status: "budget_exceeded", cause: "budget_exceeded" } });
    }
    const handoffMode = alternative && needsHistoryHandoff
      ? "portable_packet"
      : switched && analysis.brief
        ? "hot_brief"
        : "delta_only";
    const handoffSourceRef = (handoffMode === "portable_packet" || handoffMode === "hot_brief") && preferred
      ? sanitizeSessionRef(preferred.ref)
      : null;
    return finish(retained?.lifecycle === "working" ? "enqueue" : "dispatch_now", selectedTarget.action, {
      selectedTarget, costEstimate, handoffMode,
      ...(handoffSourceRef ? { handoffSourceRef } : {}),
      ...(candidatesOverride ? { candidates: candidatesOverride } : {}),
    });
  }

  if (explicit) return select(explicit, input.routingPolicy);
  if (allowed.every(r => r.quota.blocksDispatch)) return refuse("quota_exhausted");
  if (blockedExactWorkCard) {
    if (input.routingPolicy === "fresh_new_only") {
      return select(undefined, "fresh_new_only");
    }
    const [exactA, exactB] = rankedExactWorkMatches;
    const sameOrderTie = Boolean(
      exactA && exactB
      && exactWorkStateScore(exactA.card) === exactWorkStateScore(exactB.card)
      && (input.routingPolicy === "legacy_last_session"
        ? (exactA.card.lastActivityAt ?? 0) === (exactB.card.lastActivityAt ?? 0)
        : (hasAmbiguousRelevanceTie(exactA, exactB)
          || (!(isSyntheticSession({ sessionId: exactA.card.ref.sessionId, workspaceDir: exactA.card.workspaceDir, humanMessage: exactA.card.lastHumanMessage })
              && isSyntheticSession({ sessionId: exactB.card.ref.sessionId, workspaceDir: exactB.card.workspaceDir, humanMessage: exactB.card.lastHumanMessage }))
            && exactA.relevanceScore === exactB.relevanceScore
            && exactA.score === exactB.score
            && (exactA.card.lastActivityAt ?? 0) === (exactB.card.lastActivityAt ?? 0)))),
    );
    if (sameOrderTie) {
      return finish("clarify", "ambiguous_tie", { clarification: {
        reasonCode: "ambiguous_tie", question: "要继续哪个会话？",
        candidateRefs: [sanitizeSessionRef(exactA!.card.ref), sanitizeSessionRef(exactB!.card.ref)],
      } });
    }
    const exactRoute = routeFor(blockedExactWorkCard.ref);
    if (!exactRoute) return refuse("engine_unavailable");
    if (!caps.snapshotEngines.includes(blockedExactWorkCard.ref.engine)) return refuse("session_not_found");
    if (exactRoute.quota.blocksDispatch) {
      return select(undefined, input.routingPolicy);
    }
    if (SNAPSHOT_ELIGIBILITY_MATRIX[blockedExactWorkCard.readStatus].autoSelect !== true) {
      return refuse("session_not_found");
    }
    if (blockedExactWorkCard.lifecycle === "waiting_user" ||
        (blockedExactWorkCard.lifecycle === "working" && intent.allowQueueMatchedBusy === false)) return refuse("session_busy");
    if (blockedExactWorkCard.lifecycle === "working") return select(blockedExactWorkCard, input.routingPolicy);
    return refuse("session_not_found");
  }
  const tiePair = blockedOutranksEligible ? blockedRanked : ranked;
  const [a, b] = tiePair;
  const tie = Boolean(
    a && b && input.routingPolicy !== "fresh_new_only"
    && (input.routingPolicy === "legacy_last_session"
      ? (blockedOutranksEligible && Number(a.sameWorkItem) === Number(b.sameWorkItem) && (a.card.lastActivityAt ?? 0) === (b.card.lastActivityAt ?? 0))
      : hasAmbiguousRelevanceTie(a, b)),
  );
  if (tie) {
    return finish("clarify", "ambiguous_tie", { clarification: {
      reasonCode: "ambiguous_tie", question: "要继续哪个会话？", candidateRefs: [sanitizeSessionRef(a!.card.ref), sanitizeSessionRef(b!.card.ref)],
    } });
  }
  if (blockedOutranksEligible && input.routingPolicy !== "fresh_new_only") {
    return select(undefined, input.routingPolicy);
  }
  const validatedPrior = validatePersonalPrior(input.personalPrior, auth, input.now);
  const rankedRefKeys = new Set(ranked.map(p => canonicalSessionRefKey(p.card.ref)));
  const strategyCards = ranked.map(p => sanitizeCardForStrategy(p.card, input, rankedRefKeys));
  const candidateFilteredBoosts: Record<string, number> = {};
  for (const [k, v] of Object.entries(validatedPrior.boosts)) {
    if (rankedRefKeys.has(k)) candidateFilteredBoosts[k] = v;
  }
  const sanitizedPrior = input.personalPrior && validatedPrior.eligible
    ? {
        ownerUserId: input.personalPrior.ownerUserId,
        consentMode: input.personalPrior.consentMode,
        policyVersion: input.personalPrior.policyVersion,
        learningRevocationVersion: input.personalPrior.learningRevocationVersion,
        expiresAt: input.personalPrior.expiresAt,
        accountScope: input.personalPrior.accountScope,
        projectKey: input.personalPrior.projectKey,
        sessionBoosts: candidateFilteredBoosts,
      }
    : null;
  const authorizedComputersForStrategy = input.computers
    .filter(host => auth.authorizedComputerIds.includes(host.computerId) && (!lock.computerId || lock.computerId === host.computerId))
    .map(host => ({
      ...host,
      deliverableEngines: host.deliverableEngines.filter(e => authorized(input, { computerId: host.computerId, engine: e })),
    }));
  const strategyInput = deepFreezeValue(cloneStrategyPlainData({
    userRequestId: input.userRequestId,
    taskId: input.taskId,
    operationId: input.operationId,
    now: input.now,
    routingPolicy: input.routingPolicy,
    hostAuth: {
      ...auth,
      authorizedComputerIds: [...auth.authorizedComputerIds],
      authorizedEngines: [...auth.authorizedEngines],
    },
    stepContract: cleanStepContract,
    intent: {
      ...intent,
      ...(intent.targetFiles ? { targetFiles: [...intent.targetFiles] } : {}),
    },
    computers: authorizedComputersForStrategy,
    budgetView: { ...budgetView },
    engineCapabilities: {
      schedulerEngines: [...caps.schedulerEngines],
      deliverableEngines: [...caps.deliverableEngines],
      snapshotEngines: [...caps.snapshotEngines],
      supportsTurnEndBrief: (engine: Parameters<typeof caps.supportsTurnEndBrief>[0]) => caps.supportsTurnEndBrief(engine),
    },
    modelCalibrations: input.modelCalibrations,
    ...(input.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: input.expectedFollowupSteps } : {}),
    ...(input.contextHandoff !== undefined ? { contextHandoff: input.contextHandoff } : {}),
    ...(input.quotaPressureThreshold !== undefined ? { quotaPressureThreshold: input.quotaPressureThreshold } : {}),
    ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
    personalPrior: sanitizedPrior,
    snapshot: {
      snapshotDigest: snapshot.snapshotDigest,
      authorizationRevision: snapshot.authorizationRevision,
      readAt: snapshot.readAt,
      accountScope: snapshot.accountScope,
      cards: strategyCards,
      degradedSources: [],
      excludedTestCount: snapshot.excludedTestCount,
      modelCallsUsed: snapshot.modelCallsUsed,
    },
    quotas: allowed.flatMap(r => r.quota.eligibleEntries.map(q => ({ ...q }))),
  }) as Input);
  const frozenCandidates = deepFreezeValue(candidates.map(c => sanitizeCandidateSnapshot(c, false)));
  const trustedResults = new WeakSet<DispatchDecisionResultV2>();
  const trustResult = (result: DispatchDecisionResultV2): DispatchDecisionResultV2 => {
    const frozen = deepFreezeValue(cloneStrategyPlainData(result));
    trustedResults.add(frozen);
    return frozen;
  };
  const validateFinalStrategyResult = (rawResult: DispatchDecisionResultV2): DispatchDecisionResultV2 => {
    const trusted = trustedResults.has(rawResult);
    let candidateResult = rawResult;
    if (!trusted) {
      const untrustedTarget = rawResult?.packet?.selectedTarget;
      if (rawResult?.packet?.decisionKind === "dispatch_now" && untrustedTarget) {
        if (untrustedTarget.sessionId) {
          const targetKey = canonicalSessionRefKey({
            accountScope: untrustedTarget.accountScope ?? auth.accountScope,
            computerId: untrustedTarget.computerId,
            engine: untrustedTarget.engine,
            sessionId: untrustedTarget.sessionId,
          });
          const verified = ranked.find(p => canonicalSessionRefKey(p.card.ref) === targetKey);
          candidateResult = verified ? select(verified.card, input.routingPolicy) : refuse("unauthorized_scope");
        } else if (allowed.some(r => r.computerId === untrustedTarget.computerId && r.engine === untrustedTarget.engine)) {
          candidateResult = select(undefined, "fresh_new_only");
        } else {
          return refuse("unauthorized_scope");
        }
      } else {
        return refuse("unauthorized_scope");
      }
    }
    if (lockedWorkItemOwner && input.routingPolicy !== "fresh_new_only") {
      const targetOut = candidateResult.packet.selectedTarget;
      const kind = candidateResult.packet.decisionKind;
      if (kind === "dispatch_now" || kind === "enqueue") {
        if (!targetOut) return refuse("unauthorized_scope");
        if (targetOut.sessionId) {
          const outKey = canonicalSessionRefKey({
            accountScope: targetOut.accountScope ?? auth.accountScope,
            computerId: targetOut.computerId,
            engine: targetOut.engine,
            sessionId: targetOut.sessionId,
          });
          if (!exactWorkMatchKeys.has(outKey)) return refuse("unauthorized_scope");
        } else {
          const reliable = input.contextHandoff?.reliability === "self_contained" || input.contextHandoff?.reliability === "verified_brief";
          const handoffSourceKey = candidateResult.packet.handoffSourceRef
            ? canonicalSessionRefKey(candidateResult.packet.handoffSourceRef)
            : null;
          const lockedWorkItemHandoffMatch = handoffSourceKey !== null && exactWorkMatchKeys.has(handoffSourceKey);
          const sourceEngine = candidateResult.packet.handoffSourceRef?.engine ?? null;
          const sameEngineBrief = sourceEngine !== null
            && targetOut.engine === sourceEngine
            && candidateResult.packet.handoffMode === "hot_brief"
            && lockedWorkItemHandoffMatch;
          const portableCross = sourceEngine !== null
            && targetOut.engine !== sourceEngine
            && lock.allowEngineFallback && reliable
            && candidateResult.packet.handoffMode === "portable_packet"
            && lockedWorkItemHandoffMatch;
          if (!sameEngineBrief && !portableCross) return refuse("unauthorized_scope");
        }
      }
    }
    return candidateResult;
  };
  const rawResult = strategy.evaluate({
    input: strategyInput,
    candidates: frozenCandidates,
    select(ref) {
      const match = ranked.find(p => canonicalSessionRefKey(p.card.ref) === canonicalSessionRefKey(ref));
      return trustResult(match ? select(match.card, input.routingPolicy) : refuse("session_not_found"));
    },
    evaluatePolicy(policy) {
      if (policy === "fresh_new_only") {
        return trustResult(lockedWorkItemOwner && input.routingPolicy !== "fresh_new_only"
          ? refuse("unauthorized_scope")
          : select(undefined, policy));
      }
      if (policy === "legacy_last_session") {
        const rawLegacyPool = (input.routingPolicy === "legacy_last_session" || options.strategyId === "local")
          ? effectiveEligible
          : ranked.map(p => p.card);
        const legacyPool = lockedWorkItemOwner
          ? rawLegacyPool.filter(c => exactWorkMatchKeys.has(canonicalSessionRefKey(c.ref)))
          : rawLegacyPool;
        const legacy = rank(input, legacyPool, true);
        const [l1, l2] = legacy;
        if (
          l1 && l2
          && (l1.card.lastActivityAt ?? 0) === (l2.card.lastActivityAt ?? 0)
        ) {
          return trustResult(finish("clarify", "ambiguous_tie", {
            clarification: {
              reasonCode: "ambiguous_tie",
              question: "要继续哪个会话？",
              candidateRefs: [sanitizeSessionRef(l1.card.ref), sanitizeSessionRef(l2.card.ref)],
            },
          }));
        }
        const legacyCandidates = legacy.slice(0, 5).map(p => summarize(p.card, p.relevanceScore, p.detail));
        return trustResult(select(legacy[0]?.card, policy, legacyCandidates));
      }
      const boosts = candidateFilteredBoosts;
      const boosted = (p: typeof ranked[number]) => p.relevanceScore + (boosts[canonicalSessionRefKey(p.card.ref)] ?? 0);
      const sorted = ranked.slice().sort((x, y) => Number(y.sameWorkItem) - Number(x.sameWorkItem)
        || boosted(y) - boosted(x) || y.score - x.score || (y.card.lastActivityAt ?? 0) - (x.card.lastActivityAt ?? 0));
      const [top1, top2] = sorted;
      if (
        top1 && top2
        && Number(top1.sameWorkItem) === Number(top2.sameWorkItem)
        && boosted(top1) === boosted(top2)
        && !(isSyntheticSession({ sessionId: top1.card.ref.sessionId, workspaceDir: top1.card.workspaceDir, humanMessage: top1.card.lastHumanMessage })
          && isSyntheticSession({ sessionId: top2.card.ref.sessionId, workspaceDir: top2.card.workspaceDir, humanMessage: top2.card.lastHumanMessage })
          && top1.card.cacheState === top2.card.cacheState
          && top1.card.lifecycle === top2.card.lifecycle
          && (top1.card.lastActivityAt ?? 0) === (top2.card.lastActivityAt ?? 0)
          && top1.features.normalizedTopicSignature === top2.features.normalizedTopicSignature)
      ) {
        return trustResult(finish("clarify", "ambiguous_tie", {
          clarification: {
            reasonCode: "ambiguous_tie",
            question: "要继续哪个会话？",
            candidateRefs: [sanitizeSessionRef(top1.card.ref), sanitizeSessionRef(top2.card.ref)],
          },
        }));
      }
      return trustResult(select(sorted[0]?.card, policy));
    },
  });
  return validateFinalStrategyResult(rawResult);
}

export function decideDispatchV2(input: Input, options: DispatchOptionsV2 = {}): DispatchDecisionResultV2 {
  return decide(input, options);
}

export async function decideDispatchV2WithRefresh(input: Input, snapshotPort?: SessionSnapshotPortV2,
  options: DispatchOptionsV2 = {}): Promise<DispatchDecisionResultV2> {
  if (!snapshotPort || checkScope(input)) return decide(input, options);
  const lock = requested(input);
  const auth = input.hostAuth;
  const caps = input.engineCapabilities;
  const workspace = input.stepContract.workspaceDir;
  const refs = input.snapshot.cards.filter(c => c.readStatus === "stale" && c.ref.accountScope === auth.accountScope
    && input.computers.some(host => host.online && host.computerId === c.ref.computerId && host.deliverableEngines.includes(c.ref.engine))
    && caps.schedulerEngines.includes(c.ref.engine)
    && caps.deliverableEngines.includes(c.ref.engine)
    && (Boolean(lock.sessionId) || caps.snapshotEngines.includes(c.ref.engine))
    && authorized(input, c.ref) && matches(lock, c.ref)
    && !isSyntheticSession({ sessionId: c.ref.sessionId, workspaceDir: c.workspaceDir, humanMessage: c.lastHumanMessage })
    && workspaceDirsCompatible(c.workspaceDir, workspace)
    && (lock.sessionId || (input.routingPolicy !== "fresh_new_only" && ["idle_open", "closed_recoverable"].includes(c.lifecycle))))
    .map(c => c.ref);
  if (!refs.length) return decide(input, options);
  const { userId, accountScope, authorizedComputerIds, authorizedEngines, currentAuthorizationRevision } = auth;
  const enteredWallMs = Date.now();
  const computeNowAfter = (readAt = 0) => {
    if (options.now) return options.now();
    const wallNow = Date.now();
    const elapsedWallMs = Math.max(0, wallNow - enteredWallMs);
    return Math.max(wallNow, input.now + elapsedWallMs, readAt);
  };
  try {
    const refreshed = await snapshotPort.refreshForDispatch({
      userId, accountScope, authorizedComputerIds, authorizedEngines, currentAuthorizationRevision,
    }, refs, input.snapshot.snapshotDigest, currentAuthorizationRevision);
    const nowAfter = computeNowAfter(refreshed.status === "ok" ? refreshed.snapshot.readAt : 0);
    const postInput = { ...input, now: nowAfter };
    if (refreshed.status === "ok") return decide({ ...postInput, snapshot: refreshed.snapshot }, options);
    if (refreshed.status === "digest_conflict") {
      return decide(postInput, options, { status: "target_unavailable", cause: "session_not_found" });
    }
    return decide(postInput, options, refreshed.reason === "authorization_revision_stale"
      ? { status: "approval_required", cause: "authorization_revision_stale" }
      : { status: "target_unavailable", cause: "unauthorized_scope" });
  } catch {
    return decide({ ...input, now: computeNowAfter(0) }, options, { status: "target_unavailable", cause: "session_not_found" });
  }
}
