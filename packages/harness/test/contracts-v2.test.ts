import { describe, expect, test } from "vitest";
import {
  canonicalSessionRefKey,
  computeRawUsageMetrics,
  evaluateScopedQuotaView,
  formatProvenanceBannerV2,
  fromPortableHandoffV1,
  isScopeSubset,
  normalizeScopePath,
  parseCanonicalSessionRefKey,
  redactPortableHandoffSecrets,
  resolveDispatchStateTransition,
  stripProvenanceBanners,
  toPortableHandoffV1,
  validatePersonalPrior,
  verifyBridgeDeliveryIdentity,
  verifyStepAuthorizationGrant,
  type AuthorizedStepExecutionContractV2,
  type HostAuthContext,
  type PortableHandoffPacketV2,
  type RawBridgeDeliveryAck,
  type ScopedQuotaView,
} from "../src/portable/contracts-v2.js";

const NOW = 1_800_000_000_000;

function makeHostAuth(overrides: Partial<HostAuthContext> = {}): HostAuthContext {
  return {
    userId: "user-1",
    accountScope: "acct_scope_a",
    projectKey: "proj_billing",
    authorizedComputerIds: ["mac-1"],
    authorizedEngines: ["codex", "cc"],
    defaultComputerId: "mac-1",
    learningConsentMode: "local_only",
    currentAuthorizationRevision: 3,
    currentLearningRevocationVersion: 2,
    ...overrides,
  };
}

function makeContract(overrides: Partial<AuthorizedStepExecutionContractV2> = {}): AuthorizedStepExecutionContractV2 {
  return {
    planId: "plan-1",
    matterId: "matter-1",
    matterRevision: 1,
    stepId: "step-1",
    operationId: "op-1",
    index: 0,
    act: "fix bug",
    kind: "code",
    size: "S",
    role: "worker",
    participantId: "codex:main",
    workspaceDir: "/repo/app",
    brief: "fix billing pagination",
    acceptanceCriteria: ["passes unit tests"],
    hardConstraints: ["do not change schema"],
    forbiddenActions: ["git push"],
    touchScope: ["src/billing.ts"],
    readOnly: false,
    clarified: true,
    requiresConfirmBeforeSideEffect: true,
    expectedAuthorizationRevision: 3,
    approvalGrant: {
      grantKind: "step_execution",
      grantId: "grant-1",
      accountScope: "acct_scope_a",
      operationId: "op-1",
      matterId: "matter-1",
      matterRevision: 1,
      authorizationRevision: 3,
      allowedScope: ["src"],
      grantedAt: NOW - 10_000,
      expiresAt: NOW + 60_000,
      grantedBy: "user",
    },
    excludeEngines: [],
    requiresPledge: false,
    inputs: [],
    requiredForAcceptance: true,
    ...overrides,
  };
}

describe("contracts-v2 portable pure helpers", () => {
  test("verifyStepAuthorizationGrant enforces all seven authorization invariants", () => {
    const hostAuth = makeHostAuth();
    expect(verifyStepAuthorizationGrant(makeContract(), hostAuth, NOW).valid).toBe(true);

    const missing = verifyStepAuthorizationGrant(makeContract({ approvalGrant: null }), hostAuth, NOW);
    expect(missing.valid).toBe(false);
    if (!missing.valid) expect(missing.cause).toBe("missing_approval_grant");

    const baseGrant = makeContract().approvalGrant!;
    const policyAuto = verifyStepAuthorizationGrant(
      makeContract({ approvalGrant: { ...baseGrant, grantedBy: "policy_auto" } }),
      hostAuth,
      NOW,
    );
    expect(policyAuto.valid).toBe(false);
    if (!policyAuto.valid) expect(policyAuto.cause).toBe("policy_auto_not_allowed");

    const expired = verifyStepAuthorizationGrant(
      makeContract({ approvalGrant: { ...baseGrant, expiresAt: NOW - 1 } }),
      hostAuth,
      NOW,
    );
    expect(expired.valid).toBe(false);
    if (!expired.valid) expect(expired.cause).toBe("authorization_revision_stale");

    const outOfScope = verifyStepAuthorizationGrant(
      makeContract({ touchScope: ["cloud/secrets.ts"] }),
      hostAuth,
      NOW,
    );
    expect(outOfScope.valid).toBe(false);
    if (!outOfScope.valid) expect(outOfScope.cause).toBe("unauthorized_scope");

    const staleRev = verifyStepAuthorizationGrant(
      makeContract({ expectedAuthorizationRevision: 2 }),
      hostAuth,
      NOW,
    );
    expect(staleRev.valid).toBe(false);
    if (!staleRev.valid) expect(staleRev.cause).toBe("authorization_revision_stale");

    const wrongAcct = verifyStepAuthorizationGrant(
      makeContract({ approvalGrant: { ...baseGrant, accountScope: "other_scope" } }),
      hostAuth,
      NOW,
    );
    expect(wrongAcct.valid).toBe(false);
    if (!wrongAcct.valid) expect(wrongAcct.cause).toBe("unauthorized_scope");

    const cancelled = verifyStepAuthorizationGrant(
      makeContract({ cancelledInRevision: 1 }),
      hostAuth,
      NOW,
    );
    expect(cancelled.valid).toBe(false);
    if (!cancelled.valid) expect(cancelled.cause).toBe("cancelled");

    expect(isScopeSubset(["src/a.ts"], ["(read-only)"])).toBe(false);
    expect(isScopeSubset([], ["(read-only)"])).toBe(false);
    expect(isScopeSubset([], [])).toBe(false);
    expect(isScopeSubset([], ["src/a.ts"])).toBe(true);
    expect(isScopeSubset(["src/a/b.ts"], ["src/a"])).toBe(true);
    expect(isScopeSubset(["../etc/passwd"], ["*"])).toBe(false);
    expect(isScopeSubset(["/etc/passwd"], ["*"])).toBe(false);
    expect(isScopeSubset(["C:\\Windows\\win.ini"], ["*"])).toBe(false);
    expect(isScopeSubset(["./C:/outside.txt"], ["*"])).toBe(false);
    expect(isScopeSubset([".\\.\\C:\\outside.txt"], ["*"])).toBe(false);
    // POSIX rejects raw backslash paths AND padded/semantically-changing segments (`src/.. /`, trailing spaces)
    expect(isScopeSubset(["src\\file.ts"], ["src"])).toBe(false);
    expect(isScopeSubset(["src\\file.ts"], ["*"])).toBe(false);
    expect(isScopeSubset(["outside.ts"], [" * "])).toBe(false);
    expect(isScopeSubset(["src/.. /"], ["src"])).toBe(false);
    expect(isScopeSubset(["src/.. "], ["src"])).toBe(false);
    expect(normalizeScopePath("src/.. /")).toBeNull();
    expect(normalizeScopePath("src\\file.ts", { platform: "posix" })).toBeNull();
    expect(normalizeScopePath("src\\file.ts", { platform: "win32" })).toBe("src/file.ts");
    expect(isScopeSubset(["src\\file.ts"], ["src"], { platform: "win32" })).toBe(true);
    expect(verifyStepAuthorizationGrant(
      makeContract({ workspaceDir: "/repo/app", touchScope: ["src\\file.ts"] }),
      hostAuth,
      NOW,
    ).valid).toBe(false);
    expect(verifyStepAuthorizationGrant(
      makeContract({ workspaceDir: "C:\\repo\\app", touchScope: ["src\\file.ts"] }),
      hostAuth,
      NOW,
    ).valid).toBe(true);

    // Non-readOnly empty touchScope must STILL be rejected when grant is (read-only)
    const roGrantOnWritable = verifyStepAuthorizationGrant(
      makeContract({ readOnly: false, touchScope: [], approvalGrant: { ...baseGrant, allowedScope: ["(read-only)"] } }),
      hostAuth,
      NOW,
    );
    expect(roGrantOnWritable.valid).toBe(false);
    if (!roGrantOnWritable.valid) expect(roGrantOnWritable.cause).toBe("unauthorized_scope");

    // readOnly + writable touchScope must be rejected even when grant=null and requiresConfirmBeforeSideEffect=false
    const roWithScopeNoConfirm = verifyStepAuthorizationGrant(
      makeContract({ readOnly: true, touchScope: ["src/a.ts"], requiresConfirmBeforeSideEffect: false, approvalGrant: null }),
      hostAuth,
      NOW,
    );
    expect(roWithScopeNoConfirm.valid).toBe(false);
    if (!roWithScopeNoConfirm.valid) expect(roWithScopeNoConfirm.cause).toBe("unauthorized_scope");

    // Invalid path in touchScope must also fail without grant
    const traversalNoConfirm = verifyStepAuthorizationGrant(
      makeContract({ readOnly: false, touchScope: ["/etc/passwd"], requiresConfirmBeforeSideEffect: false, approvalGrant: null }),
      hostAuth,
      NOW,
    );
    expect(traversalNoConfirm.valid).toBe(false);

    // Invalid numbers (NaN/future grantedAt/inverted expiry) must always be rejected
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(verifyStepAuthorizationGrant(makeContract(), hostAuth, badNow).valid).toBe(false);
    }
    for (const badGrant of [
      { ...baseGrant, expiresAt: Number.NaN },
      { ...baseGrant, grantedAt: NOW + 1_000 },
      { ...baseGrant, grantedAt: NOW - 10_000, expiresAt: NOW - 20_000 },
    ]) {
      expect(verifyStepAuthorizationGrant(makeContract({ approvalGrant: badGrant }), hostAuth, NOW).valid).toBe(false);
    }

    // verifyBridgeDeliveryIdentity checks each single-field mismatch independently
    const baseAck = {
      operationId: "op-1",
      dispatchId: "dsp-1",
      transportStatus: "acked" as const,
      nativeAccountScopePresent: true,
      nativeAccountScope: "acct_scope_a",
      nativeComputerId: "mac-1",
      nativeEngine: "codex" as const,
      nativeSessionId: "s-1",
    };
    const expectAckTarget = {
      expectedAccountScope: "acct_scope_a",
      expectedOperationId: "op-1",
      expectedDispatchId: "dsp-1",
      expectedTarget: { computerId: "mac-1", engine: "codex" as const, sessionId: "s-1" },
    };
    expect(verifyBridgeDeliveryIdentity({ ack: baseAck, ...expectAckTarget })).toEqual({ verified: true, diffs: [] });
    const singleFieldMutations: Array<[string, Partial<RawBridgeDeliveryAck>, string]> = [
      ["missing_account_flag", { nativeAccountScopePresent: false }, "accountScope"],
      ["wrong_account_scope", { nativeAccountScope: "acct_other" }, "accountScope"],
      ["wrong_operation_id", { operationId: "op-wrong" }, "operationId"],
      ["wrong_dispatch_id", { dispatchId: "dsp-wrong" }, "dispatchId"],
      ["wrong_computer_id", { nativeComputerId: "mac-wrong" }, "computerId"],
      ["wrong_engine", { nativeEngine: "cc" }, "engine"],
      ["wrong_session_id", { nativeSessionId: "s-wrong" }, "sessionId"],
    ];
    for (const [label, patch, expectedDiff] of singleFieldMutations) {
      const ack = { ...baseAck, ...patch };
      const res = verifyBridgeDeliveryIdentity({ ack, ...expectAckTarget });
      expect(res, label).toEqual({ verified: false, diffs: [expectedDiff] });
      expect(resolveDispatchStateTransition({
        decisionKind: "dispatch_now",
        ack,
        expectedIdentity: { accountScope: "acct_scope_a", operationId: "op-1", dispatchId: "dsp-1", target: { computerId: "mac-1", engine: "codex", sessionId: "s-1" } },
      }).legacyStatus, label).toBe("delivery_uncertain");
    }
    expect(resolveDispatchStateTransition({
      decisionKind: "dispatch_now",
      ack: baseAck,
      expectedIdentity: { accountScope: "acct_scope_a", operationId: "op-1", dispatchId: "dsp-1", target: { computerId: "mac-1", engine: "codex", sessionId: "s-1" } },
    }).legacyStatus).toBe("dispatched");
  });

  test("validatePersonalPrior isolates null accountScope users, consent downgrades, revocations, and canonical keys", () => {
    const authNullA = makeHostAuth({ userId: "user-a", accountScope: null, learningConsentMode: "local_only" });
    const authNullB = makeHostAuth({ userId: "user-b", accountScope: null, learningConsentMode: "local_only" });
    const keyA = canonicalSessionRefKey({ accountScope: null, computerId: "mac-1", engine: "codex", sessionId: "s-1" });
    const keyWrongScope = canonicalSessionRefKey({ accountScope: "other", computerId: "mac-1", engine: "codex", sessionId: "s-1" });

    expect(parseCanonicalSessionRefKey(keyA)).toEqual({
      accountScope: null,
      computerId: "mac-1",
      engine: "codex",
      sessionId: "s-1",
    });

    const priorA = {
      ownerUserId: "user-a",
      consentMode: "local_only" as const,
      policyVersion: "prior-v1",
      learningRevocationVersion: 2,
      expiresAt: NOW + 10_000,
      accountScope: null,
      projectKey: "proj_billing",
      sessionBoosts: { [keyA]: 0.35, [keyWrongScope]: 0.99 },
    };

    const okA = validatePersonalPrior(priorA, authNullA, NOW);
    expect(okA.eligible).toBe(true);
    expect(okA.boosts).toEqual({ [keyA]: 0.35 });

    // Different user sharing null accountScope must NOT inherit prior
    const crossUserNull = validatePersonalPrior(priorA, authNullB, NOW);
    expect(crossUserNull.eligible).toBe(false);

    // Downgrade from shared_stats -> local_only invalidates old shared_stats prior
    const downgraded = validatePersonalPrior({ ...priorA, consentMode: "shared_stats" }, authNullA, NOW);
    expect(downgraded.eligible).toBe(false);

    // Revocation increment disables prior
    const revoked = validatePersonalPrior(priorA, { ...authNullA, currentLearningRevocationVersion: 3 }, NOW);
    expect(revoked.eligible).toBe(false);
  });

  test("evaluateScopedQuotaView separates readStatus/pressure and ignores displayOnly entries", () => {
    const displayOnlyRow: ScopedQuotaView = {
      computerId: "mac-1",
      accountScope: "acct_scope_a",
      engine: "codex",
      readStatus: "fresh",
      pressureLevel: "exhausted",
      eligibleForAllocation: false,
      tightestRemainingPct: 0,
      resetsAtMs: null,
      observedAt: NOW,
      source: "display_card",
    };
    const eligibleRow: ScopedQuotaView = {
      computerId: "mac-1",
      accountScope: "acct_scope_a",
      engine: "codex",
      readStatus: "fresh",
      pressureLevel: "ok",
      eligibleForAllocation: true,
      tightestRemainingPct: 68,
      resetsAtMs: null,
      observedAt: NOW,
      source: "subscription",
    };

    const withEligible = evaluateScopedQuotaView([displayOnlyRow, eligibleRow], "codex", "mac-1", "acct_scope_a");
    expect(withEligible.ignoredDisplayOnlyCount).toBe(1);
    expect(withEligible.blocksDispatch).toBe(false);
    expect(withEligible.tightestRemainingPct).toBe(68);
    expect(withEligible.allowsAutoSwitch).toBe(true);

    const onlyDisplay = evaluateScopedQuotaView([displayOnlyRow], "codex", "mac-1", "acct_scope_a");
    expect(onlyDisplay.hasAnyEntries).toBe(false);
    expect(onlyDisplay.ignoredDisplayOnlyCount).toBe(1);
    expect(onlyDisplay.blocksDispatch).toBe(false);
    expect(onlyDisplay.allowsAutoSwitch).toBe(false);
    expect(onlyDisplay.refusalCause).toBeNull();

    const emptyEval = evaluateScopedQuotaView([], "codex", "mac-1", "acct_scope_a");
    expect(emptyEval.blocksDispatch).toBe(false);
    expect(emptyEval.allowsAutoSwitch).toBe(false);
    expect(emptyEval.readStatus).toBe("unknown");

    // Exhausted fresh + unknown row must remain blocked and disallow auto-switch
    const exhaustedRow: ScopedQuotaView = { ...eligibleRow, pressureLevel: "exhausted", tightestRemainingPct: 0 };
    const unknownRow: ScopedQuotaView = { ...eligibleRow, readStatus: "unknown", pressureLevel: "unknown", tightestRemainingPct: null };
    const mixedExhausted = evaluateScopedQuotaView([exhaustedRow, unknownRow], "codex", "mac-1", "acct_scope_a");
    expect(mixedExhausted.blocksDispatch).toBe(true);
    expect(mixedExhausted.allowsAutoSwitch).toBe(false);
    expect(mixedExhausted.refusalCause).toBe("quota_exhausted");

    const staleRow: ScopedQuotaView = {
      ...eligibleRow,
      readStatus: "stale",
      pressureLevel: "warning",
      tightestRemainingPct: 22,
      lastValidRemainingPct: 22,
    };
    const staleEval = evaluateScopedQuotaView([staleRow], "codex", "mac-1", "acct_scope_a");
    expect(staleEval.blocksDispatch).toBe(false);
    expect(staleEval.allowsAutoSwitch).toBe(false);
    expect(staleEval.tightestRemainingPct).toBe(22);

    const unsupportedRow: ScopedQuotaView = {
      ...eligibleRow,
      readStatus: "unsupported",
      pressureLevel: "unknown",
      tightestRemainingPct: null,
    };
    const unsupportedEval = evaluateScopedQuotaView([unsupportedRow], "codex", "mac-1", "acct_scope_a");
    expect(unsupportedEval.blocksDispatch).toBe(false);
    expect(unsupportedEval.allowsAutoSwitch).toBe(false);
    expect(unsupportedEval.tightestRemainingPct).toBeNull();
  });

  test("resolveDispatchStateTransition enforces strict table-driven state invariants across all transitions", () => {
    const cases: Array<[
      string,
      Parameters<typeof resolveDispatchStateTransition>[0],
      ReturnType<typeof resolveDispatchStateTransition>,
    ]> = [
      [
        "clarify",
        { decisionKind: "clarify" },
        {
          receiptStatus: "clarify",
          legacyStatus: "clarify",
          queueOwner: "none",
          reservationAction: "none",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "refuse approval_required",
        { decisionKind: "refuse", refusalStatus: "approval_required" },
        {
          receiptStatus: "target_unavailable",
          legacyStatus: "approval_required",
          queueOwner: "none",
          reservationAction: "none",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "refuse contract_cancelled",
        { decisionKind: "refuse", refusalStatus: "contract_cancelled" },
        {
          receiptStatus: "cancelled",
          legacyStatus: "cancelled",
          queueOwner: "none",
          reservationAction: "none",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "refuse budget_exceeded",
        { decisionKind: "refuse", refusalStatus: "budget_exceeded" },
        {
          receiptStatus: "budget_exceeded",
          legacyStatus: "budget_exceeded",
          queueOwner: "none",
          reservationAction: "none",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now missing ack stays uncertain",
        { decisionKind: "dispatch_now" },
        {
          receiptStatus: "delivery_uncertain",
          legacyStatus: "delivery_uncertain",
          queueOwner: "none",
          reservationAction: "keep_reserved",
          maxPhysicalSends: 1,
          requiresQueueTicket: false,
          recheckBeforeRetry: true,
        },
      ],
      [
        "dispatch_now acked without identityVerified stays uncertain",
        { decisionKind: "dispatch_now", ack: { transportStatus: "acked" } },
        {
          receiptStatus: "delivery_uncertain",
          legacyStatus: "delivery_uncertain",
          queueOwner: "none",
          reservationAction: "keep_reserved",
          maxPhysicalSends: 1,
          requiresQueueTicket: false,
          recheckBeforeRetry: true,
        },
      ],
      [
        "dispatch_now acked with identityVerified=true confirms",
        { decisionKind: "dispatch_now", ack: { transportStatus: "acked" }, identityVerified: true },
        {
          receiptStatus: "confirmed",
          legacyStatus: "dispatched",
          queueOwner: "none",
          reservationAction: "reserve_and_admit",
          maxPhysicalSends: 1,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now busy with allowQueueOnBusy enqueues locally",
        { decisionKind: "dispatch_now", ack: { transportStatus: "busy" }, allowQueueOnBusy: true },
        {
          receiptStatus: "queued",
          legacyStatus: "queued",
          queueOwner: "local_session_queue",
          reservationAction: "re_reserve_on_dequeue",
          maxPhysicalSends: 0,
          requiresQueueTicket: true,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now queued with valid ticket uses bridge queue",
        { decisionKind: "dispatch_now", ack: { transportStatus: "queued", queueTicket: "qt-1" } },
        {
          receiptStatus: "queued",
          legacyStatus: "queued",
          queueOwner: "bridge_native_queue",
          reservationAction: "re_reserve_on_dequeue",
          maxPhysicalSends: 0,
          requiresQueueTicket: true,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now queued with whitespace ticket becomes uncertain",
        { decisionKind: "dispatch_now", ack: { transportStatus: "queued", queueTicket: "   " } },
        {
          receiptStatus: "delivery_uncertain",
          legacyStatus: "delivery_uncertain",
          queueOwner: "none",
          reservationAction: "keep_reserved",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: true,
        },
      ],
      [
        "dispatch_now target_unavailable releases",
        { decisionKind: "dispatch_now", ack: { transportStatus: "target_unavailable" } },
        {
          receiptStatus: "target_unavailable",
          legacyStatus: "target_unavailable",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now waiting_user releases",
        { decisionKind: "dispatch_now", ack: { transportStatus: "waiting_user" } },
        {
          receiptStatus: "target_unavailable",
          legacyStatus: "target_unavailable",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now lease_conflict releases",
        { decisionKind: "dispatch_now", ack: { transportStatus: "lease_conflict" } },
        {
          receiptStatus: "target_unavailable",
          legacyStatus: "target_unavailable",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now revoked cancels",
        { decisionKind: "dispatch_now", ack: { transportStatus: "revoked" } },
        {
          receiptStatus: "cancelled",
          legacyStatus: "cancelled",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now cancelled releases",
        { decisionKind: "dispatch_now", ack: { transportStatus: "cancelled", lateDeliveredAfterCancel: true } },
        {
          receiptStatus: "cancelled",
          legacyStatus: "cancelled",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "dispatch_now uncertain keeps reserved",
        { decisionKind: "dispatch_now", ack: { transportStatus: "uncertain" } },
        {
          receiptStatus: "delivery_uncertain",
          legacyStatus: "delivery_uncertain",
          queueOwner: "none",
          reservationAction: "keep_reserved",
          maxPhysicalSends: 1,
          requiresQueueTicket: false,
          recheckBeforeRetry: true,
        },
      ],
      [
        "enqueue without ack queues locally",
        { decisionKind: "enqueue" },
        {
          receiptStatus: "queued",
          legacyStatus: "queued",
          queueOwner: "local_session_queue",
          reservationAction: "re_reserve_on_dequeue",
          maxPhysicalSends: 0,
          requiresQueueTicket: true,
          recheckBeforeRetry: false,
        },
      ],
      [
        "enqueue with revoked ack cancels instead of enqueueing locally",
        { decisionKind: "enqueue", ack: { transportStatus: "revoked" } },
        {
          receiptStatus: "cancelled",
          legacyStatus: "cancelled",
          queueOwner: "none",
          reservationAction: "release",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: false,
        },
      ],
      [
        "enqueue with whitespace bridge ticket becomes uncertain without local fallback",
        { decisionKind: "enqueue", ack: { transportStatus: "queued", queueTicket: "  " } },
        {
          receiptStatus: "delivery_uncertain",
          legacyStatus: "delivery_uncertain",
          queueOwner: "none",
          reservationAction: "keep_reserved",
          maxPhysicalSends: 0,
          requiresQueueTicket: false,
          recheckBeforeRetry: true,
        },
      ],
    ];
    for (const [label, inputCase, expected] of cases) {
      expect(resolveDispatchStateTransition(inputCase), label).toEqual(expected);
    }

    // expectedIdentity mismatches fail closed across queued/busy/waiting_user/lease_conflict/target_unavailable/revoked/cancelled
    const expectedIdentity = {
      accountScope: "acct_prod",
      operationId: "op_expected",
      dispatchId: "dsp_expected",
      target: { computerId: "mac-1", engine: "cc" as const, sessionId: "s_1" },
    };
    expect(verifyBridgeDeliveryIdentity({
      ack: {
        operationId: "op_expected", dispatchId: "dsp_expected", transportStatus: "acked",
        nativeAccountScopePresent: true, nativeAccountScope: "acct_prod",
        nativeComputerId: "", nativeEngine: "cc", nativeSessionId: "s_1",
      },
      expectedAccountScope: "acct_prod",
      expectedOperationId: "op_expected",
      expectedDispatchId: "dsp_expected",
      expectedTarget: { computerId: "", engine: "cc", sessionId: "s_1" },
    }).verified).toBe(false);
    expect(verifyBridgeDeliveryIdentity({
      ack: {
        operationId: "op_expected", dispatchId: "dsp_expected", transportStatus: "acked",
        nativeAccountScopePresent: true, nativeAccountScope: "acct_prod",
        nativeComputerId: "   ", nativeEngine: "cc", nativeSessionId: "s_1",
      },
      expectedAccountScope: "acct_prod",
      expectedOperationId: "op_expected",
      expectedDispatchId: "dsp_expected",
      expectedTarget: { computerId: "   ", engine: "cc", sessionId: "s_1" },
    }).verified).toBe(false);

    for (const badAck of [
      { transportStatus: "queued" as const, queueTicket: "qt-other", operationId: "op_wrong", dispatchId: "dsp_expected" },
      { transportStatus: "queued" as const, queueTicket: "qt-other", operationId: "op_expected", dispatchId: "dsp_wrong" },
      { transportStatus: "cancelled" as const, operationId: "op_wrong", dispatchId: "dsp_expected" },
      { transportStatus: "revoked" as const, operationId: "op_expected", dispatchId: "dsp_wrong" },
      { transportStatus: "busy" as const, operationId: "op_wrong", dispatchId: "dsp_expected" },
      { transportStatus: "waiting_user" as const, operationId: "op_expected", dispatchId: "dsp_expected", nativeComputerId: "mac-wrong" },
      { transportStatus: "lease_conflict" as const, operationId: "op_expected", dispatchId: "dsp_expected", nativeAccountScopePresent: true, nativeAccountScope: "acct_wrong" },
      { transportStatus: "target_unavailable" as const, operationId: "op_expected", dispatchId: "dsp_expected", nativeEngine: "codex" as const },
    ]) {
      const transitioned = resolveDispatchStateTransition({
        decisionKind: "dispatch_now",
        ack: badAck,
        expectedIdentity,
        allowQueueOnBusy: true,
      });
      expect(transitioned.receiptStatus).toBe("delivery_uncertain");
      expect(transitioned.queueOwner).toBe("none");
      expect(transitioned.reservationAction).toBe("keep_reserved");
      expect(transitioned.recheckBeforeRetry).toBe(true);
    }
    expect(resolveDispatchStateTransition({
      decisionKind: "dispatch_now",
      ack: { transportStatus: "queued", queueTicket: "qt-ok", operationId: "op_expected", dispatchId: "dsp_expected" },
      expectedIdentity,
    })).toMatchObject({ receiptStatus: "queued", queueOwner: "bridge_native_queue", reservationAction: "re_reserve_on_dequeue" });
    expect(resolveDispatchStateTransition({
      decisionKind: "dispatch_now",
      ack: { transportStatus: "cancelled", operationId: "op_expected", dispatchId: "dsp_expected" },
      expectedIdentity,
    })).toMatchObject({ receiptStatus: "cancelled", reservationAction: "release" });
  });

  test("computeRawUsageMetrics, provenance banners, secret redaction, and v1/v2 handoff roundtrip", () => {
    const codexUsage = computeRawUsageMetrics(
      {
        uncachedInput: 4_500,
        cacheRead: 41_500,
        cacheWrite: 0,
        output: 900,
        reasoning: 300,
        reasoningIncludedInOutput: true,
        dedupStrategy: "cumulative_thread_delta",
      },
      "codex",
    );
    expect(codexUsage).toEqual({
      totalInputTokens: 46_000,
      effectiveOutputTokens: 900,
      budget1xTokens: 9_550,
      billing8xTokens: 15_850,
    });

    const ccUsage = computeRawUsageMetrics(
      {
        uncachedInput: 1_000,
        cacheRead: 2_000,
        cacheWrite: 500,
        output: 400,
        reasoning: 100,
        reasoningIncludedInOutput: false,
        dedupStrategy: "message_or_turn_delta",
      },
      "cc",
    );
    expect(ccUsage).toEqual({
      totalInputTokens: 3_500,
      effectiveOutputTokens: 500,
      budget1xTokens: 2_200,
      billing8xTokens: null,
    });

    const banner = formatProvenanceBannerV2({
      dispatchId: "dsp-9",
      matterId: "m-1",
      matterRevision: 2,
      operationId: "op-3",
    });
    expect(banner).toBe("[Next 派来｜id=dsp-9｜matter=m-1@r2｜op=op-3]");
    expect(stripProvenanceBanners(`${banner}\nfix billing`)).toBe("fix billing");
    expect(stripProvenanceBanners("[Dispatched by Next | id=dsp-1]\nfix login")).toBe("fix login");
    expect(stripProvenanceBanners(`[Dispatched by Next | id=dsp-0]\r\n\r\n${banner}\r\n\r\nactual line`)).toBe("actual line");

    // Synthetic secrets assembled at runtime so export-gate does not mistake test strings for real credentials.
    const pemBlock = ["-----BEGIN RSA " + "PRIVATE KEY-----", "MIIBOgIBAAJBAKj34Gkx", "-----END RSA " + "PRIVATE KEY-----"].join("\n");
    const samples = [
      pemBlock,
      "Bearer " + "lowercasecred",
      "Authorization: Bearer " + "tok_test_" + "12345678",
      ["sk", "live", "abcdefghijklmnop"].join("_"),
      ["ghp", "1234567890abcdef"].join("_"),
      "AKIA" + "1234567890ABCDEF",
      ["xoxb", "1234567890", "abcdefghij"].join("-"),
      "AIza" + "SyDummyTestKey123456789012345678901",
      ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiIxMjM0NSJ9", "sig_dummy_value_99"].join("."),
      "pxk_" + "synthetic_proxy_1234",
      "whsec_" + "synthetic_hook_987",
      "postgres://" + "appuser:" + "urlpass123" + "@db.invalid/app",
      `MY_SECRET="has space, and comma" GITHUB_TOKEN="tok\\"escaped123" DB_PASSWORD=s3`,
      `JSON_CFG={"MY_SECRET":"esc\\"val","GITHUB_TOKEN":"ab\\"cd","token":"jt1","accessToken":"at2","clientSecret":"cs3","apiKey":"ak4"} token_budget=120000`,
      `TOKEN=rawtok X_SECRET=example_sec X_PASSWORD=synthetic_pw DB_PASSWORD=first,second MY_SECRET=abc]def`,
      `const password =\n  "pw_after_eq_nl";\nconst token =\r\n  'sq_after_eq_nl';\napiKey =\n  \`bt_eq_1\n\nbt_eq_2\`;\nconst obj = { token:\n  \`tok_col_1\n\ntok_col_2\`, password:\r\n  "crlf_after_colon" };`,
      `password = """\r\ntriple_dq_l1\r\n\r\ntriple_dq_l2\r\n"""\nsecret = '''\ntriple_sq_l1\n\ntriple_sq_l2\n'''`,
      `const cfg = { apiKey: \`js_bt_secret\`, token: "obj_l1\n\nobj_l2", secret: 'sq_l1\n\nsq_l2' };`,
      `{"to\\u006ben":"$abc123","apiKey":"quoted$val"}\nMY_SECRET="blank_q_1\n\nblank_q_2"\nDB_PASSWORD=\`bt_line1\n\nbt_line2\`\nMY_SECRET='$single_raw' API_KEY="\${SAFE_ENV_PLACEHOLDER}"`,
      `{\n  "token"\n  :\n  "true",\n  "password"\n  :\n  "none",\n  "accessToken"\n  :\n  "at_nl_99"\n}\nMY_SECRET="line1_sec\nline2_sec"\nDB_PASSWORD=first second NEXT_PUBLIC_FLAG=true\nMY_SECRET="unclosed_trunc`,
    ];
    const redacted = redactPortableHandoffSecrets(samples.join("\n"), "goal");
    expect(redacted.text).not.toContain("MIIBOgIBAAJBAKj34Gkx");
    expect(redacted.text).not.toContain("lowercasecred");
    expect(redacted.text).not.toContain("tok_test_12345678");
    expect(redacted.text).not.toContain("has space, and comma");
    expect(redacted.text).not.toContain("escaped123");
    expect(redacted.text).not.toContain("esc\\\"val");
    expect(redacted.text).not.toContain("DB_PASSWORD=s3");
    expect(redacted.text).not.toContain("jt1");
    expect(redacted.text).not.toContain("at2");
    expect(redacted.text).not.toContain("cs3");
    expect(redacted.text).not.toContain("ak4");
    expect(redacted.text).not.toContain("rawtok");
    expect(redacted.text).not.toContain("example_sec");
    expect(redacted.text).not.toContain("synthetic_pw");
    expect(redacted.text).not.toContain("first");
    expect(redacted.text).not.toContain("second");
    expect(redacted.text).not.toContain("abc]def");
    expect(redacted.text).not.toContain("js_bt_secret");
    expect(redacted.text).not.toContain("obj_l1");
    expect(redacted.text).not.toContain("obj_l2");
    expect(redacted.text).not.toContain("sq_l1");
    expect(redacted.text).not.toContain("sq_l2");
    expect(redacted.text).not.toContain("pw_after_eq_nl");
    expect(redacted.text).not.toContain("sq_after_eq_nl");
    expect(redacted.text).not.toContain("bt_eq_1");
    expect(redacted.text).not.toContain("bt_eq_2");
    expect(redacted.text).not.toContain("tok_col_1");
    expect(redacted.text).not.toContain("tok_col_2");
    expect(redacted.text).not.toContain("crlf_after_colon");
    expect(redacted.text).not.toContain("triple_dq_l1");
    expect(redacted.text).not.toContain("triple_dq_l2");
    expect(redacted.text).not.toContain("triple_sq_l1");
    expect(redacted.text).not.toContain("triple_sq_l2");
    const unclosedTriple = redactPortableHandoffSecrets("token = \"\"\"\r\nunclosed_triple_1\r\n\r\nunclosed_triple_2", "goal");
    expect(unclosedTriple.text).not.toContain("unclosed_triple_1");
    expect(unclosedTriple.text).not.toContain("unclosed_triple_2");
    const safeNewlineAfterEq = redactPortableHandoffSecrets("DB_PASSWORD=\nSAFE_VAR=keep_me", "goal");
    expect(safeNewlineAfterEq.text).toContain("SAFE_VAR=keep_me");
    const unclosedAfterColonNl = redactPortableHandoffSecrets("const obj = { token:\n  `unclosed_colon_nl_1\n\nunclosed_colon_nl_2", "goal");
    expect(unclosedAfterColonNl.text).not.toContain("unclosed_colon_nl_1");
    expect(unclosedAfterColonNl.text).not.toContain("unclosed_colon_nl_2");
    const unclosedBacktickRes = redactPortableHandoffSecrets("const x = { password: `unclosed_obj_bt", "goal");
    expect(unclosedBacktickRes.text).not.toContain("unclosed_obj_bt");

    // Python raw/prefixed strings and YAML block scalars (with CRLF, blank lines, and EOF)
    const pyAndYaml = redactPortableHandoffSecrets([
      `password = r"""\r\npy_raw_secret_1\r\n\r\npy_raw_secret_2\r\n"""`,
      `api_key = f'py_fstr_sec'`,
      `client_secret = rb"py_rb_sec"`,
      `config:`,
      `  password: | # keep header comment`,
      `    yml_block_1`,
      ``,
      `    yml_block_2`,
      `  next_safe_flag: true`,
      `items:`,
      `  - token: >-2`,
      `      yml_fold_1`,
      ``,
      `      yml_fold_2`,
      `    sibling_safe: keep_item`,
      `  - token: |`,
      `    seq_next_safe: keep_after_seq_empty`,
      `quoted_yaml:`,
      `  "password": |`,
      `    quoted_dq_yml_1`,
      ``,
      `    quoted_dq_yml_2`,
      `  'token': >-\r\n    quoted_sq_yml_1\r\n    quoted_sq_yml_2`,
      `  after_quoted_yml: keep_quoted_sibling`,
      `  # credentials,`,
      `  "password": |\r\n    comment_comma_sec_1\r\n\r\n    comment_comma_sec_2`,
      `  safe_after_comment_comma: keep_after_cc`,
      `wrapped_header:`,
      `  password:`,
      `    |`,
      `      wrap_block_1`,
      `      wrap_block_2`,
      `  safe_after_wrap: keep_wrap`,
      `tagged_header:`,
      `  password: !!str |`,
      `    tag_block_1`,
      `    tag_block_2`,
      `  safe_after_tag: keep_tag`,
      `  "password": multi word yaml plain`,
      `  safe_after_mw: keep_mw`,
      `  'token': sq multi word plain`,
      `  safe_after_sq_mw: keep_sq_mw`,
      `flow_json={"token": json_unq, "password": json_pw}`,
      `anchor_yaml:`,
      `  password: &secret |`,
      `    anchor_blk_1`,
      `    anchor_blk_2`,
      `  safe_after_anchor: keep_anchor`,
      `cmt_wrap_yaml:`,
      `  password: # note comment`,
      `    |\r\n      cmt_wrap_1\r\n      cmt_wrap_2`,
      `  safe_after_cmt_wrap: keep_cmt_wrap`,
      `plain_wrap_yaml:`,
      `  password:`,
      `    wrapped_plain_1`,
      `    wrapped_plain_2`,
      `  safe_after_plain_wrap: keep_plain_wrap`,
      `multiline_plain_yaml:`,
      `  password: multi_plain_1`,
      `    multi_plain_2`,
      ``,
      `    multi_plain_3`,
      `  safe_after_multi_plain: keep_multi_plain`,
      `empty_then_quoted_block:`,
      `  password:`,
      `  "token": |`,
      `    sibling_after_empty_1`,
      `    sibling_after_empty_2`,
      `  safe_after_sib_quoted: keep_sib_quoted`,
      `password: |`,
      `empty_yaml_next_safe: keep_after_empty_block`,
      `b64_yaml:`,
      `  password:`,
      `    YWJjZGVmZw==`,
      `  safe_after_b64_1: keep_b64_1`,
      `  token:`,
      `    aGVsbG8=`,
      `  safe_after_b64_2: keep_b64_2`,
      `trail_ws_yaml:`,
      `  password: first_part   `,
      `    second_part`,
      `  safe_after_trail_ws: keep_trail_ws`,
      `anchor_cmt_yaml:`,
      `  password:`,
      `    &a # comment`,
      `    |-`,
      `      anchor_cmt_hidden`,
      `  safe_after_anc_cmt: keep_anc_cmt`,
      `tag_cmt_yaml:`,
      `  password:`,
      `    !!str # comment`,
      `    |-`,
      `      tag_cmt_hidden`,
      `  safe_after_tag_cmt: keep_tag_cmt`,
      `sq_escaped_yaml:`,
      `  password: 'my''secret'`,
      `  safe_after_sq_esc: keep_sq_esc`,
      `plain_quote_yaml:`,
      `  password: ab'cdef123`,
      `  safe_after_plain_q: keep_plain_q`,
      `only_anchor_yaml:`,
      `  password: &only_lbl`,
      `  safe_lbl: keep_lbl`,
      `flow_sq_yaml: {password: 'my''secret', keep: keep_flow_sq}`,
      `flow_tag_yaml: {password: !!str my_password, keep: keep_flow_tag}`,
      `flow_anc_sq: {password: &anc 'flow''sec', keep: keep_flow_anc}`,
      `flow_pfx_plain: {password: f'oo'bar_private, keep: keep_flow_pfx}`,
      `pfx_yaml:`,
      `  password: f'oo'bar_private`,
      `  token: r"raw"tail`,
      `  api_key: b'byte'tail`,
      `  secret: rf"combo"tail`,
      `safe_after_block_pfx: keep_after_pfx`,
    ].join("\n"), "goal");
    expect(pyAndYaml.text).not.toContain("py_raw_secret_1");
    expect(pyAndYaml.text).not.toContain("py_raw_secret_2");
    expect(pyAndYaml.text).not.toContain("py_fstr_sec");
    expect(pyAndYaml.text).not.toContain("py_rb_sec");
    expect(pyAndYaml.text).not.toContain("yml_block_1");
    expect(pyAndYaml.text).not.toContain("yml_block_2");
    expect(pyAndYaml.text).not.toContain("yml_fold_1");
    expect(pyAndYaml.text).not.toContain("yml_fold_2");
    expect(pyAndYaml.text).not.toContain("quoted_dq_yml_1");
    expect(pyAndYaml.text).not.toContain("quoted_dq_yml_2");
    expect(pyAndYaml.text).not.toContain("quoted_sq_yml_1");
    expect(pyAndYaml.text).not.toContain("quoted_sq_yml_2");
    expect(pyAndYaml.text).not.toContain("comment_comma_sec_1");
    expect(pyAndYaml.text).not.toContain("comment_comma_sec_2");
    expect(pyAndYaml.text).not.toContain("wrap_block_1");
    expect(pyAndYaml.text).not.toContain("wrap_block_2");
    expect(pyAndYaml.text).not.toContain("tag_block_1");
    expect(pyAndYaml.text).not.toContain("tag_block_2");
    expect(pyAndYaml.text).not.toContain("multi word yaml plain");
    expect(pyAndYaml.text).not.toContain("sq multi word plain");
    expect(pyAndYaml.text).not.toContain("json_unq");
    expect(pyAndYaml.text).not.toContain("json_pw");
    expect(pyAndYaml.text).not.toContain("anchor_blk_1");
    expect(pyAndYaml.text).not.toContain("anchor_blk_2");
    expect(pyAndYaml.text).not.toContain("cmt_wrap_1");
    expect(pyAndYaml.text).not.toContain("cmt_wrap_2");
    expect(pyAndYaml.text).not.toContain("wrapped_plain_1");
    expect(pyAndYaml.text).not.toContain("wrapped_plain_2");
    expect(pyAndYaml.text).not.toContain("multi_plain_1");
    expect(pyAndYaml.text).not.toContain("multi_plain_2");
    expect(pyAndYaml.text).not.toContain("multi_plain_3");
    expect(pyAndYaml.text).not.toContain("sibling_after_empty_1");
    expect(pyAndYaml.text).not.toContain("sibling_after_empty_2");
    expect(pyAndYaml.text).toContain('"token": |');
    expect(pyAndYaml.text).toContain("safe_after_anchor: keep_anchor");
    expect(pyAndYaml.text).toContain("safe_after_cmt_wrap: keep_cmt_wrap");
    expect(pyAndYaml.text).toContain("safe_after_plain_wrap: keep_plain_wrap");
    expect(pyAndYaml.text).toContain("safe_after_multi_plain: keep_multi_plain");
    expect(pyAndYaml.text).toContain("safe_after_sib_quoted: keep_sib_quoted");
    expect(pyAndYaml.text).toContain("next_safe_flag: true");
    expect(pyAndYaml.text).toContain("sibling_safe: keep_item");
    expect(pyAndYaml.text).toContain("seq_next_safe: keep_after_seq_empty");
    expect(pyAndYaml.text).toContain("after_quoted_yml: keep_quoted_sibling");
    expect(pyAndYaml.text).toContain("safe_after_comment_comma: keep_after_cc");
    expect(pyAndYaml.text).toContain("safe_after_wrap: keep_wrap");
    expect(pyAndYaml.text).toContain("safe_after_tag: keep_tag");
    expect(pyAndYaml.text).toContain("safe_after_mw: keep_mw");
    expect(pyAndYaml.text).toContain("safe_after_sq_mw: keep_sq_mw");
    expect(pyAndYaml.text).toContain("empty_yaml_next_safe: keep_after_empty_block");
    expect(pyAndYaml.text).not.toContain("YWJjZGVmZw==");
    expect(pyAndYaml.text).not.toContain("aGVsbG8=");
    expect(pyAndYaml.text).not.toContain("first_part");
    expect(pyAndYaml.text).not.toContain("second_part");
    expect(pyAndYaml.text).not.toContain("anchor_cmt_hidden");
    expect(pyAndYaml.text).not.toContain("tag_cmt_hidden");
    expect(pyAndYaml.text).not.toContain("my''secret");
    expect(pyAndYaml.text).not.toContain("secret'");
    expect(pyAndYaml.text).not.toContain("ab'cdef123");
    expect(pyAndYaml.text).not.toContain("cdef123");
    expect(pyAndYaml.text).toContain("safe_after_b64_1: keep_b64_1");
    expect(pyAndYaml.text).toContain("safe_after_b64_2: keep_b64_2");
    expect(pyAndYaml.text).toContain("safe_after_trail_ws: keep_trail_ws");
    expect(pyAndYaml.text).toContain("safe_after_anc_cmt: keep_anc_cmt");
    expect(pyAndYaml.text).toContain("safe_after_tag_cmt: keep_tag_cmt");
    expect(pyAndYaml.text).toContain("safe_after_sq_esc: keep_sq_esc");
    expect(pyAndYaml.text).toContain("safe_after_plain_q: keep_plain_q");
    expect(pyAndYaml.text).toContain("safe_lbl: keep_lbl");

    const yamlCrlf = redactPortableHandoffSecrets([
      `password:`,
      `  YWJjZGVmZw==`,
      `safe_crlf_1: keep_c1`,
      `password: first_part   `,
      `  second_part`,
      `safe_crlf_2: keep_c2`,
      `password:`,
      `  &a # comment`,
      `  !!str # tag cmt`,
      `  |-`,
      `    crlf_nested_hidden`,
      `safe_crlf_3: keep_c3`,
      `password: 'my''secret'`,
      `safe_crlf_4: keep_c4`,
      `password: ab'cdef123`,
      `safe_crlf_5: keep_c5`,
      `password: &only_lbl`,
      `safe_crlf_6: keep_c6`,
    ].join("\r\n"), "goal");
    for (const secretFrag of ["YWJjZGVmZw==", "first_part", "second_part", "crlf_nested_hidden", "my''secret", "ab'cdef123", "cdef123"]) {
      expect(yamlCrlf.text).not.toContain(secretFrag);
    }
    for (const safeLine of [
      "safe_crlf_1: keep_c1", "safe_crlf_2: keep_c2", "safe_crlf_3: keep_c3",
      "safe_crlf_4: keep_c4", "safe_crlf_5: keep_c5", "safe_crlf_6: keep_c6",
    ]) {
      expect(yamlCrlf.text).toContain(safeLine);
    }

    for (const badFrag of [
      "my''secret", "secret'", "my_password", "flow''sec", "bar_private", "f'oo'", "\"raw\"", "tail", "'byte'", "\"combo\"",
    ]) {
      expect(pyAndYaml.text).not.toContain(badFrag);
    }
    for (const safeFlow of [
      "keep: keep_flow_sq", "keep: keep_flow_tag", "keep: keep_flow_anc",
      "keep: keep_flow_pfx", "safe_after_block_pfx: keep_after_pfx",
    ]) {
      expect(pyAndYaml.text).toContain(safeFlow);
    }
    const flowAndPfxCrlf = redactPortableHandoffSecrets([
      `cfg: {password: 'my''secret', keep: ok_1}`,
      `cfg2: {password: !!str my_password, keep: ok_2}`,
      `cfg3: {password: f'oo'bar_private, keep: ok_3}`,
      `password: f'oo'bar_private`,
      `password: r"raw"tail`,
      `safe_after_crlf_pfx: ok_4`,
    ].join("\r\n"), "goal");
    for (const bad of ["my''secret", "secret'", "my_password", "bar_private", "f'oo'", "\"raw\"", "tail"]) {
      expect(flowAndPfxCrlf.text).not.toContain(bad);
    }
    for (const good of ["keep: ok_1", "keep: ok_2", "keep: ok_3", "safe_after_crlf_pfx: ok_4"]) {
      expect(flowAndPfxCrlf.text).toContain(good);
    }

    for (const sep of ["\n", "\r\n"] as const) {
      const flowEdge = redactPortableHandoffSecrets([
        `cfg_cmt: {password: # note`,
        `  top_secret_123, keep: keep_cmt}`,
        `cfg_nl: {password:`,
        `  top_secret_nl_456, keep: keep_nl}`,
        `cfg_nl_pfx: {password:`,
        `  f'oo'bar_crlf_pw, keep: keep_nl_pfx}`,
        `cfg_sq_bs: {password: 'abc\\', token: 'second_secret', keep: keep_bs}`,
        `cfg_sq_mix: {password: 'abc\\''mix_suffix', token: 'after_mix', keep: keep_mix}`,
      ].join(sep), "goal");
      for (const secretFrag of [
        "top_secret_123", "top_secret_nl_456", "bar_crlf_pw", "f'oo'",
        "abc\\", "second_secret", "mix_suffix", "after_mix",
      ]) {
        expect(flowEdge.text).not.toContain(secretFrag);
      }
      for (const safeField of ["keep: keep_cmt}", "keep: keep_nl}", "keep: keep_nl_pfx}", "keep: keep_bs}", "keep: keep_mix}"]) {
        expect(flowEdge.text).toContain(safeField);
      }
    }

    // JS escaped single quotes near ',', '}', '#' vs YAML flow scalars, multiline flow & ';', and composite arrays/objects
    const jsVsYamlFlow = redactPortableHandoffSecrets([
      `const cfg = {password: 'abc\\',private_suffix', keep: 'ok_js_comma'};`,
      `const cfg2 = {password: 'abc\\'}private_suffix', keep: 'ok_js_brace'};`,
      `const cfg3 = {password: 'abc\\'#private_suffix', keep: 'ok_js_hash'};`,
      `bare_js1: {password: 'abc\\',private_suffix', keep: 'ok_bare_c'}`,
      `bare_js2: {password: 'abc\\'}private_suffix', keep: 'ok_bare_b'}`,
      `bare_js3: {password: 'abc\\'#private_suffix', keep: 'ok_bare_h'}`,
      `yaml_c: {password: 'abc\\', token: 'sec_yaml_tok', keep: ok_yaml_c}`,
      `yaml_cmt: {password: 'abc\\' # trailing note\n  , token: 'sec_yaml_cmt', keep: ok_yaml_cmt}`,
      `{"secrets":["primary_test_value","backup_test_value"],"keep":"ok_arr"}`,
      `{"secrets":{"a":"nested_secret_1","b":["nested_secret_2","nested_secret_3"]},"keep":"ok_obj"}`,
      `yaml_arr: {secrets: [flow_arr_s1, flow_arr_s2], keep: ok_flow_arr}`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "private_suffix", "sec_yaml_tok", "sec_yaml_cmt",
      "primary_test_value", "backup_test_value", "nested_secret_1", "nested_secret_2", "nested_secret_3",
      "flow_arr_s1", "flow_arr_s2",
    ]) {
      expect(jsVsYamlFlow.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: 'ok_js_comma'", "keep: 'ok_js_brace'", "keep: 'ok_js_hash'",
      "keep: 'ok_bare_c'", "keep: 'ok_bare_b'", "keep: 'ok_bare_h'",
      "keep: ok_yaml_c", "keep: ok_yaml_cmt", '"keep":"ok_arr"', '"keep":"ok_obj"', "keep: ok_flow_arr",
    ]) {
      expect(jsVsYamlFlow.text).toContain(kept);
    }
    for (const nlSep of ["\n", "\r\n"] as const) {
      const mlAndSemiFlow = redactPortableHandoffSecrets([
        `cfg: {password: first`,
        `  second_secret, keep: ok_ml}`,
        `cfg_semi: {password: x;secret_tail, keep: ok_semi}`,
        `password: y;block_semi_tail`,
        `safe_after_semi: ok_after_semi`,
      ].join(nlSep), "goal");
      for (const secretLeak of ["second_secret", "secret_tail", "block_semi_tail"]) {
        expect(mlAndSemiFlow.text).not.toContain(secretLeak);
      }
      for (const kept of ["keep: ok_ml}", "keep: ok_semi}", "safe_after_semi: ok_after_semi"]) {
        expect(mlAndSemiFlow.text).toContain(kept);
      }
    }
    const truncatedArr = redactPortableHandoffSecrets(`{"secrets":["primary_trunc","backup_trunc`, "goal");
    expect(truncatedArr.text).not.toContain("primary_trunc");
    expect(truncatedArr.text).not.toContain("backup_trunc");
    const alreadyRedactedComposite = redactPortableHandoffSecrets(`password: [REDACTED:env_secret]\nkeep: ok_idemp`, "goal");
    expect(alreadyRedactedComposite.text).toBe(`password: [REDACTED:env_secret]\nkeep: ok_idemp`);
    expect(alreadyRedactedComposite.redactions).toEqual([]);

    // JS escaped single quote immediately before closing quote / return object / comments in arrays & bracketed env scalar
    const jsEdgeRedacted = redactPortableHandoffSecrets([
      `const cfg = {password: 'abc\\'', token: 'second_private'};`,
      `function f() { return {password: 'abc\\', name: secret_tail', keep: 'ok_ret'}; }`,
      `bare_sq_adj: {password: 'abc\\'', token: 'bare_second_private'}`,
      `const cfgCmt = {secrets: [/* ] */ 'first_cmt_sec','second_cmt_sec'], keep: 'ok_cmt_blk'};`,
      `const cfgLineCmt = {secrets: [ // ]\n  'first_lc_sec','second_lc_sec'], keep: 'ok_cmt_line'};`,
      `DB_PASSWORD=[prod]private_tail NEXT_PUBLIC_FLAG=true`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "second_private", "secret_tail", "bare_second_private",
      "first_cmt_sec", "second_cmt_sec", "first_lc_sec", "second_lc_sec", "private_tail",
    ]) {
      expect(jsEdgeRedacted.text).not.toContain(secretLeak);
    }
    for (const kept of ["keep: 'ok_ret'", "keep: 'ok_cmt_blk'", "keep: 'ok_cmt_line'", "NEXT_PUBLIC_FLAG=true"]) {
      expect(jsEdgeRedacted.text).toContain(kept);
    }
    for (const sep of ["\n", "\r\n"] as const) {
      const yamlNestedAndDash = redactPortableHandoffSecrets([
        `cfg_dash: {password: first`,
        `  - second_dash_sec, keep: ok_dash_flow}`,
        `secrets:`,
        `  - list_sec_1`,
        `  - list_sec_2`,
        `keep: ok_seq`,
        `secrets:`,
        `  primary: map_sec_1`,
        `  backup: map_sec_2`,
        `keep: ok_map`,
      ].join(sep), "goal");
      for (const secretLeak of ["second_dash_sec", "list_sec_1", "list_sec_2", "map_sec_1", "map_sec_2"]) {
        expect(yamlNestedAndDash.text).not.toContain(secretLeak);
      }
      for (const kept of ["keep: ok_dash_flow}", "keep: ok_seq", "keep: ok_map"]) {
        expect(yamlNestedAndDash.text).toContain(kept);
      }
    }

    const r18Redactions = redactPortableHandoffSecrets([
      `cfg: {password: 'abc\\'', private_tail', keep: ok_yaml_sq_comma}`,
      `const cfgNested = {host: {}, password: 'abc\\', name: secret_tail', keep: 'ok_js_nested'};`,
      `export default {host: {}, password: 'abc\\', name: exp_secret_tail', keep: 'ok_exp_nested'}`,
      `defineConfig({host: {}, password: 'abc\\', name: dc_secret_tail', keep: 'ok_dc_nested'})`,
      `- secrets:`,
      `  - first_seq_sec`,
      `  - second_seq_sec`,
      `  keep: ok_indentless_seq`,
      `secrets:`,
      `  primary key: space_map_sec1`,
      `  backup: space_map_sec2`,
      `keep: ok_space_map`,
      `password: first`,
      `  - second_dash_sec`,
      `keep: ok_block_dash_plain`,
      `const cfgPreCmt = {secrets: /* rotate */ ['cmt_arr_sec1', 'cmt_arr_sec2'], keep: true};`,
      `DB_PASSWORD=[prod],env_comma_tail NEXT_PUBLIC_FLAG=ok_env_comma`,
      `DB_PASSWORD=[prod]//env_slash_tail NEXT_PUBLIC_FLAG=ok_env_slash`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "private_tail", "secret_tail", "exp_secret_tail", "dc_secret_tail",
      "first_seq_sec", "second_seq_sec", "space_map_sec1", "space_map_sec2",
      "second_dash_sec", "cmt_arr_sec1", "cmt_arr_sec2", "env_comma_tail", "env_slash_tail",
    ]) {
      expect(r18Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_yaml_sq_comma}", "keep: 'ok_js_nested'", "keep: 'ok_exp_nested'", "keep: 'ok_dc_nested'",
      "keep: ok_indentless_seq", "keep: ok_space_map", "keep: ok_block_dash_plain", "keep: true}",
      "NEXT_PUBLIC_FLAG=ok_env_comma", "NEXT_PUBLIC_FLAG=ok_env_slash",
    ]) {
      expect(r18Redactions.text).toContain(kept);
    }

    const r19Redactions = redactPortableHandoffSecrets([
      `cfg_yml_member: {password: 'abc\\'', name: private_tail', keep: ok_yml_member}`,
      `cfg_yml_nl: {password: 'abc\\''`,
      `  private_tail_nl', keep: ok_yml_nl}`,
      `const cfgKeyCmt = { secrets /* rotate */ : ['cmt_key_1', 'cmt_key_2'], "password" // nl_cmt`,
      `  : 'cmt_key_3', keep: 'ok_key_cmt' };`,
      `const cfgPreCmt = { // note`,
      `secrets: // rotate`,
      `['pre_cmt_1','pre_cmt_2'], keep: 'ok_pre_cmt_arr' };`,
      `const cfgPreCmtPw = { // note`,
      `password: 'abc\\', pre_cmt_tail', keep: 'ok_pre_cmt_pw' };`,
      `const cfgWrap = { secrets: /* rotate */ Object.freeze(['wrap_1','wrap_2']), password: (['wrap_3','wrap_4']), keep: 'ok_wrap' };`,
      `DB_PASSWORD=[prod] ,sp_comma_tail NEXT_PUBLIC_FLAG=ok_sp_comma`,
      `DB_PASSWORD=[prod] //sp_slash_tail NEXT_PUBLIC_FLAG=ok_sp_slash`,
      `DB_PASSWORD=[prod],pa'ssword_q`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "private_tail", "private_tail_nl", "cmt_key_1", "cmt_key_2", "cmt_key_3",
      "pre_cmt_1", "pre_cmt_2", "pre_cmt_tail", "wrap_1", "wrap_2", "wrap_3", "wrap_4",
      "sp_comma_tail", "sp_slash_tail", "ssword_q", "pa'ssword_q",
    ]) {
      expect(r19Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_yml_member}", "keep: ok_yml_nl}", "keep: 'ok_key_cmt'",
      "keep: 'ok_pre_cmt_arr'", "keep: 'ok_pre_cmt_pw'", "keep: 'ok_wrap'",
      "NEXT_PUBLIC_FLAG=ok_sp_comma", "NEXT_PUBLIC_FLAG=ok_sp_slash",
    ]) {
      expect(r19Redactions.text).toContain(kept);
    }

    const r20Redactions = redactPortableHandoffSecrets([
      `env_block: |`,
      `  DB_HOST=local`,
      `cfg_env_prior: {password: 'abc\\'', name: ${"x".repeat(1060)}long_private_tail', keep: ok_env_prior}`,
      `const cfgCmtColon = { password /* note: a, b */ : 'cmt_col_priv1', keep: 'ok_cmt_col1' };`,
      `const cfgLineCmtColon = { password // note: a, b`,
      `  : 'cmt_col_priv2', keep: 'ok_cmt_col2' };`,
      `const cfgMultilineCmt = { /* old: {`,
      `} */ secrets: // first, then`,
      `['ml_cmt_arr_priv'], keep: 'ok_ml_cmt' };`,
      `const cfgConcat = { password: 'abc' + 'concat_priv_tail', secrets: ['arr_head']`,
      `.concat(['chain_priv_tail']), keep: 'ok_concat' };`,
      `DB_PASSWORD=b'abc'dot_priv_tail1`,
      `DB_PASSWORD=r'abc' dot_priv_tail2 NEXT_PUBLIC_FLAG=ok_pref_dot`,
      `const cfgComputed = { ['password']: 'comp_priv1', ["secrets"]: Object.freeze(['comp_priv2']), keep: 'ok_comp' };`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "long_private_tail", "cmt_col_priv1", "cmt_col_priv2", "ml_cmt_arr_priv",
      "concat_priv_tail", "arr_head", "chain_priv_tail", "dot_priv_tail1", "dot_priv_tail2",
      "comp_priv1", "comp_priv2", "x".repeat(128),
    ]) {
      expect(r20Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_env_prior}", "keep: 'ok_cmt_col1'", "keep: 'ok_cmt_col2'",
      "keep: 'ok_ml_cmt'", "keep: 'ok_concat'", "NEXT_PUBLIC_FLAG=ok_pref_dot", "keep: 'ok_comp'",
      "note: a, b",
    ]) {
      expect(r20Redactions.text).toContain(kept);
    }

    const r21Redactions = redactPortableHandoffSecrets([
      `example: |`,
      `  const defaults = {`,
      `config: {password: 'abc\\'', name: r21_priv_tail1', keep: ok_r21_1}`,
      `const cfgNlColon = {password // note: a, b`,
      `: 'r21_priv_colon_nl', keep: 'ok_r21_2'};`,
      `const cfgOnlyNlColon = {password`,
      `: 'r21_priv_only_nl', keep: 'ok_r21_3'};`,
      `const cfgMlCmt = { /* old: {`,
      `} // example don't */ secrets: // first, then`,
      `['r21_ml_cmt_arr'], keep: 'ok_r21_4'};`,
      `const cfgTernary = {password: enabled ?`,
      `'r21_tern_a' : 'r21_tern_b', keep: 'ok_r21_5'};`,
      `const makeArrow = () => ({password: 'abc' /* split */ + 'r21_arrow_tail', keep: 'ok_r21_6'});`,
      `const password = 'abc' + 'r21_code_eq_tail'; const keepCodeEq = 'ok_r21_7';`,
      `const cfgTplNested = {password: \`abc\${enabled ? \`x,r21_tpl_priv\` : 'other'}\`, keep: 'ok_r21_8'};`,
      `DB_PASSWORD=b'abc',r21_dotenv_comma`,
      `const cfgLongComputed = { a: '${"x".repeat(4150)}', ['password']: 'r21_long_comp_priv', keep: 'ok_r21_9' };`,
      `const cfgHexComputed = { ["pass\\x77ord"]: "r21_hex_priv", ['\\u{70}assword']: 'r21_ucp_priv', keep: 'ok_r21_10' };`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "r21_priv_tail1", "r21_priv_colon_nl", "r21_priv_only_nl", "r21_ml_cmt_arr",
      "r21_tern_a", "r21_tern_b", "r21_arrow_tail", "r21_code_eq_tail", "r21_tpl_priv",
      "r21_dotenv_comma", "r21_long_comp_priv", "r21_hex_priv", "r21_ucp_priv",
    ]) {
      expect(r21Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_r21_1}", "keep: 'ok_r21_2'", "keep: 'ok_r21_3'", "keep: 'ok_r21_4'",
      "keep: 'ok_r21_5'", "keep: 'ok_r21_6'", "const keepCodeEq = 'ok_r21_7';",
      "keep: 'ok_r21_8'", "keep: 'ok_r21_9'", "keep: 'ok_r21_10'",
    ]) {
      expect(r21Redactions.text).toContain(kept);
    }

    const r22LongLines = Array.from({ length: 4097 }, (_, idx) => `  a${idx}: '${idx}',`).join("\n");
    const r22Redactions = redactPortableHandoffSecrets([
      `example: |2-`,
      `  const defaults = {`,
      `config: {password: 'abc\\'', name: r22_blk_digit', keep: ok_r22_1}`,
      `- |`,
      `  const seqDefaults = {`,
      `- {password: 'abc\\'', name: r22_seq_blk', keep: ok_r22_2}`,
      `const password /* note */ = 'r22_cmt_eq'; const keepCmtEq = 'ok_r22_3';`,
      `const token`,
      `= 'r22_nl_eq'; const keepNlEq = 'ok_r22_4';`,
      `const secret =`,
      `  process.env.PASS || 'r22_ml_or'; const keepMlOr = 'ok_r22_5';`,
      `const apiKey =`,
      `  ['r22_arr_a','r22_arr_b'].join(''); const keepArrJoin = 'ok_r22_6';`,
      `const authKey = await`,
      `  Promise.resolve('r22_await_val'); const keepAwait = 'ok_r22_7';`,
      `let passwd; passwd = 'r22_re_a' + 'r22_re_b'; const keepReassign = 'ok_r22_8';`,
      `const hmacKey = /dev,local/.test('prod') ? 'r22_rx_a' : 'r22_rx_b'; const keepRx = 'ok_r22_9';`,
      `const signingKey = \`pre\${/}/.test('x') ? 'r22_tpl_rx_a' : 'r22_tpl_rx_b'}\`; const keepTplRx = 'ok_r22_10';`,
      `const compObj = { [('password')]: 'r22_comp_paren', ['pass' + 'word']: 'r22_comp_cat', ['pass\\\nword']: 'r22_comp_cont', keep: 'ok_r22_11' };`,
      `const hugeObj = {\n${r22LongLines}\n  ['password']: 'r22_4097_priv',\n  keep: 'ok_r22_12'\n};`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "r22_blk_digit", "r22_seq_blk", "r22_cmt_eq", "r22_nl_eq", "r22_ml_or",
      "r22_arr_a", "r22_arr_b", "r22_await_val", "r22_re_a", "r22_re_b",
      "r22_rx_a", "r22_rx_b", "r22_tpl_rx_a", "r22_tpl_rx_b",
      "r22_comp_paren", "r22_comp_cat", "r22_comp_cont", "r22_4097_priv",
    ]) {
      expect(r22Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_r22_1}", "keep: ok_r22_2}",
      "const keepCmtEq = 'ok_r22_3';", "const keepNlEq = 'ok_r22_4';",
      "const keepMlOr = 'ok_r22_5';", "const keepArrJoin = 'ok_r22_6';",
      "const keepAwait = 'ok_r22_7';", "const keepReassign = 'ok_r22_8';",
      "const keepRx = 'ok_r22_9';", "const keepTplRx = 'ok_r22_10';",
      "keep: 'ok_r22_11'", "keep: 'ok_r22_12'",
    ]) {
      expect(r22Redactions.text).toContain(kept);
    }

    const denseJson = JSON.stringify(Array.from({ length: 600 }, () => ({ password: "demo" })), null, 2);
    const tDenseStart = Date.now();
    const denseRes = redactPortableHandoffSecrets(denseJson, "dense_json");
    expect(Date.now() - tDenseStart).toBeLessThan(150);
    expect(denseRes.text).not.toContain('"demo"');
    expect(denseRes.redactions.find(r => r.kind === "env_secret")?.count).toBe(600);

    // Compact single-line JSON scales linearly (4800 items ~96KB) and truncated ZH provenance banner avoids ReDoS
    const compactDense = JSON.stringify(Array.from({ length: 4800 }, () => ({ password: "demo" })));
    const tCompactStart = Date.now();
    const compactRes = redactPortableHandoffSecrets(compactDense, "compact_dense");
    expect(Date.now() - tCompactStart).toBeLessThan(200);
    expect(compactRes.text).not.toContain('"demo"');
    expect(compactRes.redactions.find(r => r.kind === "env_secret")?.count).toBe(4800);

    const truncatedZhBanner = `[Next 派来｜a｜b｜c｜${"seg｜".repeat(25)}id=tail_without_close`;
    const tBannerStart = Date.now();
    expect(stripProvenanceBanners(truncatedZhBanner)).toBe(truncatedZhBanner);
    expect(Date.now() - tBannerStart).toBeLessThan(20);

    const enV2Banner = formatProvenanceBannerV2({
      dispatchId: "d_v2_en",
      matterId: "m_v2_en",
      matterRevision: 2,
      operationId: "op_v2_en",
      label: "Dispatched by Next",
    });
    expect(stripProvenanceBanners(`${enV2Banner}\nactual user prompt`)).toBe("actual user prompt");

    const r24Redactions = redactPortableHandoffSecrets([
      `const password/* note */='r24_cmt_eq_ns';`,
      `cfg['password'] /* note: a, b */= 'r24_comp_cmt';`,
      `token += 'r24_plus_eq';`,
      `process.env['API_KEY']\n = 'r24_nl_env_br';`,
      `const obj = {}; obj['password']\n = 'r24_nl_obj_br';`,
      `const x = {}, authToken =\n process.env.TOKEN || 'r24_obj_init_multi';`,
      `export const token =\n process.env.X ?? 'r24_export_nullish';`,
      `API_KEY==r24_dotenv_eq`,
      `DB_PASSWORD=>r24_dotenv_arrow`,
      `const safeObj = {}, label = 'ok_r24_safe';`,
      `if (password == 'safe_r24_eq' || token >= 'safe_r24_ge') {}`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "r24_cmt_eq_ns", "r24_comp_cmt", "r24_plus_eq", "r24_nl_env_br", "r24_nl_obj_br",
      "r24_obj_init_multi", "r24_export_nullish", "r24_dotenv_eq", "r24_dotenv_arrow",
    ]) {
      expect(r24Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "label = 'ok_r24_safe'",
      "if (password == 'safe_r24_eq' || token >= 'safe_r24_ge')",
    ]) {
      expect(r24Redactions.text).toContain(kept);
    }

    const yamlPropReDos = `foo: ${"&a ".repeat(34)}!b\nkey: |`;
    const tYamlStart = Date.now();
    const yamlPropRes = redactPortableHandoffSecrets(yamlPropReDos, "yaml_redos");
    expect(Date.now() - tYamlStart).toBeLessThan(20);
    expect(yamlPropRes.redactions).toEqual([]);

    const spacedEnv = `password=hello${" ".repeat(16_000)}world`;
    const tSpacedStart = Date.now();
    const spacedRes = redactPortableHandoffSecrets(spacedEnv, "spaced_env");
    expect(Date.now() - tSpacedStart).toBeLessThan(30);
    expect(spacedRes.text).not.toContain("hello");
    expect(spacedRes.text).not.toContain("world");

    const spacedEnvBoundary = `password=hello${" ".repeat(16_000)}NEXT_PUBLIC_FLAG=safe_r24_ws`;
    const tSpacedBStart = Date.now();
    const spacedBRes = redactPortableHandoffSecrets(spacedEnvBoundary, "spaced_env_boundary");
    expect(Date.now() - tSpacedBStart).toBeLessThan(30);
    expect(spacedBRes.text).toContain("NEXT_PUBLIC_FLAG=safe_r24_ws");
    expect(spacedBRes.text).not.toContain("hello");

    const yamlSeqReDos = `${"- ".repeat(22)}&a !b: |\n  keep_safe_after_seq`;
    const tSeqStart = Date.now();
    const yamlSeqRes = redactPortableHandoffSecrets(yamlSeqReDos, "yaml_seq_redos");
    expect(Date.now() - tSeqStart).toBeLessThan(20);
    expect(yamlSeqRes.text).toContain("keep_safe_after_seq");

    const r25DotenvAndHeaders = redactPortableHandoffSecrets([
      `export API_KEY==r25_exp_eq`,
      `export API_KEY ==r25_exp_sp_eq`,
      `API_KEY ==r25_sp_eq`,
      `API_KEY===r25_triple_eq`,
      `export API_KEY ===r25_exp_triple_eq`,
      `export DB_PASSWORD = r25_exp_sp`,
      `export DB_PASSWORD =>r25_exp_arrow`,
      `if (password === 'ok_r25_cmp' || token == 'ok_r25_cmp2') {}`,
      `Authorization: Basic YTpi`,
      `Proxy-Authorization: Basic dTpw`,
      `Authorization: Token r25_tok12`,
      `Authorization: Digest username="m", response="r25_digest"`,
      `curl -H "Authorization: ApiKey r25_k1" https://safe.example/ok`,
      `{"Authorization": "Basic YTpi", "keep": "ok_r25_hdr"}`,
      `{"Authorization":\n  "Basic r26_nl_hdr"}`,
      `{"Authorization": ["Basic r26_arr_1", "Token r26_arr_2"], "keep": "ok_r26_arr"}`,
      `{ Authorization: "Basic r26_unq_hdr", keep: "ok_r26_obj" }`,
      `export API_KEY==r26_exp_semi; echo safe_r26_echo`,
      `export API_KEY==r26_exp_cmt # note; see docs`,
      `DB_PASSWORD==r26_plain_cmt # note; see docs`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "r25_exp_eq", "r25_exp_sp_eq", "r25_sp_eq", "r25_triple_eq", "r25_exp_triple_eq",
      "r25_exp_sp", "r25_exp_arrow", "YTpi", "dTpw", "r25_tok12", "r25_digest", "r25_k1",
      "r26_nl_hdr", "r26_arr_1", "r26_arr_2", "r26_unq_hdr",
      "r26_exp_semi", "r26_exp_cmt", "r26_plain_cmt",
    ]) {
      expect(r25DotenvAndHeaders.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "if (password === 'ok_r25_cmp' || token == 'ok_r25_cmp2') {}",
      "https://safe.example/ok",
      '"keep": "ok_r25_hdr"',
      '"keep": "ok_r26_arr"',
      'keep: "ok_r26_obj"',
      "echo safe_r26_echo",
      "# note; see docs",
    ]) {
      expect(r25DotenvAndHeaders.text).toContain(kept);
    }
    expect(redactPortableHandoffSecrets(r25DotenvAndHeaders.text, "idemp").redactions).toEqual([]);

    const r23Redactions = redactPortableHandoffSecrets([
      `example: |2-`,
      `  const cfg = { ok: 1, ['password']: 'r23_blk_comp' };`,
      `config: {password: 'abc\\'', name: r23_out_blk', keep: ok_r23_1}`,
      `steps:`,
      `  - name: deploy`,
      `    run: |`,
      `      const password /* note */ = 'r23_blk_cmt';`,
      `      const token = 'r23_blk_a' + 'r23_blk_b';`,
      `let passwd; passwd`,
      `= 'r23_nl_var'; const keepNlVar = 'ok_r23_2';`,
      `let token; token /* note */`,
      `= 'r23_cmt_nl_var'; const keepCmtNl = 'ok_r23_3';`,
      `settings.password`,
      `= 'r23_prop_nl'; const keepPropNl = 'ok_r23_4';`,
      `process.env['API_KEY'] = 'r23_env_br'; const keepEnvBr = 'ok_r23_5';`,
      `cfg['pass' + 'word'] = 'r23_cfg_br'; const keepCfgBr = 'ok_r23_6';`,
      `secret ||= 'r23_or_eq'; authKey ??= 'r23_null_eq'; const keepLogAssign = 'ok_r23_7';`,
      `if (token === 'safe_eq_cmp' || token !== 'safe_neq_cmp') {}`,
      `const x = 1, authToken =`,
      `  process.env.TOKEN || 'r23_multi_decl'; const keepMultiDecl = 'ok_r23_8';`,
      `const apiKey = /dev,local//* note */.test('prod') ? 'r23_rx_cmt_a' : 'r23_rx_cmt_b'; const keepRxCmt = 'ok_r23_9';`,
      `DB_PASSWORD="prefix"r23_attached_dq NEXT_PUBLIC_FLAG=ok_r23_10`,
      `DB_TOKEN='prefix'r23_attached_sq NEXT_PUBLIC_FLAG=ok_r23_11`,
      `API_KEY="with space"r23_attached_sp NEXT_PUBLIC_FLAG=ok_r23_12`,
      `const signingKey = process.env.SIGNING ?? 'r23_nullish_val'`,
      `const keepAfterNullish = 'ok_r23_13';`,
    ].join("\n"), "goal");
    for (const secretLeak of [
      "r23_blk_comp", "r23_out_blk", "r23_blk_cmt", "r23_blk_a", "r23_blk_b",
      "r23_nl_var", "r23_cmt_nl_var", "r23_prop_nl", "r23_env_br", "r23_cfg_br",
      "r23_or_eq", "r23_null_eq", "r23_multi_decl", "r23_rx_cmt_a", "r23_rx_cmt_b",
      "r23_attached_dq", "r23_attached_sq", "r23_attached_sp", "r23_nullish_val",
    ]) {
      expect(r23Redactions.text).not.toContain(secretLeak);
    }
    for (const kept of [
      "keep: ok_r23_1}", "const keepNlVar = 'ok_r23_2';", "const keepCmtNl = 'ok_r23_3';",
      "const keepPropNl = 'ok_r23_4';", "const keepEnvBr = 'ok_r23_5';", "const keepCfgBr = 'ok_r23_6';",
      "const keepLogAssign = 'ok_r23_7';", "if (token === 'safe_eq_cmp' || token !== 'safe_neq_cmp')",
      "const keepMultiDecl = 'ok_r23_8';", "const keepRxCmt = 'ok_r23_9';",
      "NEXT_PUBLIC_FLAG=ok_r23_10", "NEXT_PUBLIC_FLAG=ok_r23_11", "NEXT_PUBLIC_FLAG=ok_r23_12",
      "const keepAfterNullish = 'ok_r23_13';",
    ]) {
      expect(r23Redactions.text).toContain(kept);
    }

    const unclosedPyRaw = redactPortableHandoffSecrets("password = r\"\"\"\nunclosed_py_raw_1\n\nunclosed_py_raw_2", "goal");
    expect(unclosedPyRaw.text).not.toContain("unclosed_py_raw_1");
    expect(unclosedPyRaw.text).not.toContain("unclosed_py_raw_2");
    const unclosedYamlBlock = redactPortableHandoffSecrets("secret: |\n  unclosed_yml_1\n\n  unclosed_yml_2", "goal");
    expect(unclosedYamlBlock.text).not.toContain("unclosed_yml_1");
    expect(unclosedYamlBlock.text).not.toContain("unclosed_yml_2");
    expect(redacted.text).not.toContain("$abc123");
    expect(redacted.text).not.toContain("quoted$val");
    expect(redacted.text).not.toContain("blank_q_1");
    expect(redacted.text).not.toContain("blank_q_2");
    expect(redacted.text).not.toContain("bt_line1");
    expect(redacted.text).not.toContain("bt_line2");
    expect(redacted.text).not.toContain("$single_raw");
    expect(redacted.text).toContain("${SAFE_ENV_PLACEHOLDER}");
    expect(redacted.text).not.toContain("at_nl_99");
    expect(redacted.text).not.toContain('"true"');
    expect(redacted.text).not.toContain('"none"');
    expect(redacted.text).not.toContain("line1_sec");
    expect(redacted.text).not.toContain("line2_sec");
    expect(redacted.text).not.toContain("unclosed_trunc");
    expect(redacted.text).toContain("NEXT_PUBLIC_FLAG=true");
    expect(redacted.text).toContain("token_budget=120000");
    expect(redacted.text).not.toContain("urlpass123");
    // Linear time performance bound on both long alphanumeric text AND repeated unclosed PEM headers (no ReDoS)
    const tStart = Date.now();
    const longRes = redactPortableHandoffSecrets("a".repeat(8192), "long");
    expect(longRes.redactions).toEqual([]);
    expect(Date.now() - tStart).toBeLessThan(100);
    const pemHeaderSpam = ("-----BEGIN RSA " + "PRIVATE KEY-----\nnot-ended\n").repeat(2500);
    const tPemStart = Date.now();
    const pemSpamRes = redactPortableHandoffSecrets(pemHeaderSpam, "pem_spam");
    expect(Date.now() - tPemStart).toBeLessThan(100);
    expect(pemSpamRes.text).not.toContain("not-ended");
    expect(new Set(redacted.redactions.map(r => r.kind))).toEqual(new Set([
      "pem_private_key",
      "bearer_token",
      "api_secret_key",
      "github_token",
      "aws_access_key",
      "slack_token",
      "google_api_key",
      "jwt_token",
      "proxy_key",
      "webhook_secret",
      "url_credential",
      "env_secret",
    ]));

    const v2: PortableHandoffPacketV2 = {
      schemaVersion: "portable-handoff-v2",
      handoffId: "ho-1",
      matterId: "m-1",
      matterRevision: 2,
      operationId: "op-2",
      createdAtMs: NOW,
      from: {
        ref: { accountScope: "acct_scope_a", computerId: "mac-1", engine: "codex", sessionId: "s-1" },
        workspaceDir: "/repo/app",
        role: "owner",
      },
      to: {
        accountScope: "acct_scope_a",
        computerId: "mac-1",
        engine: "cc",
        sessionId: null,
        role: "worker",
      },
      reason: "context_bloat",
      sections: {
        goal: "finish pagination",
        hardConstraints: ["never expose tokens"],
        verifiedFacts: [],
        openQuestions: [],
        touchedFiles: [],
        failedAttempts: [],
        verificationCommands: [],
        remainingSteps: [],
        evidenceRefs: [],
      },
      tokenBudget: 12_000,
      estimatedTokens: 300,
      redactions: redacted.redactions,
      fidelity: { truncated: false, omittedItems: [], confidenceBoundary: "full", preservesNegations: true },
    };
    const v1 = toPortableHandoffV1(v2);
    expect(v1.to.sessionId).toBeUndefined();
    const roundtrip = fromPortableHandoffV1(v1, {
      accountScope: "acct_scope_a",
      operationId: "op-2",
      fromWorkspaceDir: "/repo/app",
    });
    expect(roundtrip).toEqual(v2);
  });
});
