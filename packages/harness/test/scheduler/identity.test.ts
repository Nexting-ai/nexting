import { expect, it } from "vitest";
import { Ledger, Tide, type QuotaSnapshot } from "../../src/scheduler/index.js";
import { accountEvidence } from "../../src/scheduler/evidence.js";

const scope = "a".repeat(64);
const now = 1800000000000;
const sample = (): QuotaSnapshot => ({
  engine: "antigravity", sourceAt: now, observedAt: now, accountScope: scope,
  identitySource: "cli", plan: "Google AI Ultra", planSource: "cli",
  windows: [{ id: "group", label: "A", lengthMinutes: 10080, usedPercent: 5, resetsAt: now + 30000 }],
});

it("shows a bound native identity in this host only, clearing on switch or denial", async () => {
  const ledger = new Ledger(null);
  let snap = sample();
  const sources = { antigravity: Object.assign(async () => snap, {
    sessionOnly: true as const, displayOnly: true as const, identifyAccount: async () => snap.accountScope ?? null,
  }) };
  const tide = new Tide(ledger, sources, () => now);
  expect(tide.view()[0].accountState).toBe("not_checked");
  await tide.refresh("antigravity", true, true);
  const first = tide.view()[0];
  expect(first).toMatchObject({ accountState: "identified", identitySource: "cli", planSource: "cli",
    plan: "Google AI Ultra", subscriptionState: "plan_known", accountRef: expect.stringMatching(/^acct-[0-9a-f]{8}$/) });
  expect(tide.view()[0].accountRef).toBe(first.accountRef);
  expect(JSON.stringify(first)).not.toContain(scope);
  expect(tide.view(true)[0]).not.toHaveProperty("accountRef");
  snap = { ...sample(), accountScope: "b".repeat(64) };
  await tide.verifyAccounts();
  expect(tide.view()[0].accountRef).toBeUndefined();
  expect(tide.view()[0].plan).toBeUndefined();
  await tide.refresh("antigravity", true);
  expect(tide.view()[0].accountRef).not.toBe(first.accountRef);
  snap = { ...snap, windows: [], error: "http_401" };
  await tide.refresh("antigravity", true);
  expect(tide.view()[0]).toMatchObject({ accountState: "login_expired", subscriptionState: "unknown", windows: [] });
  expect(tide.view()[0].accountRef).toBeUndefined();
  expect(JSON.stringify(ledger.all())).not.toMatch(/Google AI Ultra|acct-|[ab]{64}/);
  tide.stop();
});

it("rejects anonymous session metadata and malformed provider fields", async () => {
  const tide = new Tide(new Ledger(null), { antigravity: Object.assign(async () => sample(), { sessionOnly: true as const }) });
  await tide.refresh("antigravity");
  expect(tide.view()[0]).not.toHaveProperty("plan");
  expect(tide.view()[0]).not.toHaveProperty("accountRef");
  expect(accountEvidence({ identitySource: "email", billingModel: "secret", planTier: -1 } as any)).toEqual({});
  tide.stop();
});

it.each([
  ["local_model_no_quota", "local", "not_applicable"],
  ["account_ambiguous", "ambiguous", "unknown"],
  ["no_credentials", "signed_out", "unknown"],
  ["token_expired", "login_expired", "unknown"],
  ["provider_quota_unknown", "unverified", "unknown"],
] as const)("keeps %s distinct from an unqueried subscription", async (error, accountState, subscriptionState) => {
  const tide = new Tide(new Ledger(null), { pi: async () => ({
    engine: "pi", windows: [], accountScope: null, error, observedAt: now, sourceAt: null,
  }) });
  await tide.refresh("pi");
  expect(tide.view()[0]).toMatchObject({ accountState, subscriptionState, error });
  tide.stop();
});

it("keeps API credit separate from identity and a numeric tier separate from a name", async () => {
  const tide = new Tide(new Ledger(null), {
    dsh: async () => ({ engine: "dsh", accountScope: scope, windows: [], balances: [{ currency: "USD", amount: "1" }], sourceAt: now, observedAt: now }),
    grok: async () => ({ ...sample(), engine: "grok", identitySource: "cache", plan: undefined, planSource: undefined, planTier: 0 }),
  });
  await tide.refreshAll();
  const api = tide.view().find(row => row.engine === "dsh")!;
  expect(api).toMatchObject({ accountState: "credential_only", subscriptionState: "billing_only" });
  expect(api.accountRef).toBeUndefined();
  const tier = tide.view().find(row => row.engine === "grok")!;
  expect(tier).toMatchObject({ accountState: "identified", planTier: 0, subscriptionState: "tier_only" });
  expect(tier.plan).toBeUndefined();
  tide.stop();
});

it("drops anonymous native usage when a login becomes identifiable", async () => {
  let current: string | null = null;
  const tide = new Tide(new Ledger(null), { antigravity: Object.assign(async () => ({
    ...sample(), accountScope: null, identitySource: undefined,
  }), { sessionOnly: true as const, displayOnly: true as const, identifyAccount: async () => current }) });
  await tide.refresh("antigravity");
  await tide.verifyAccounts();
  expect(tide.view()[0].windows).toHaveLength(1);
  current = scope;
  await tide.verifyAccounts();
  expect(tide.view()[0].windows).toEqual([]);
  expect(tide.view()[0].accountRef).toBeUndefined();
  tide.stop();
});

it("retains good credits and a separate profile retry deadline across a restart", async () => {
  const ledger = new Ledger(null);
  let calls = 0, clock = now;
  const sources = { grok: Object.assign(async (): Promise<QuotaSnapshot> => {
    calls++;
    return { ...sample(), engine: "grok", plan: undefined, planSource: undefined, identitySource: "cache",
      planTier: 1, retryAfterMs: 90000 };
  }, { identifyAccount: async () => scope }) };
  const first = new Tide(ledger, sources, () => clock);
  await first.refresh("grok", true, true);
  expect(first.view()[0]).toMatchObject({ freshness: "fresh", retryAt: now + 90000, subscriptionState: "tier_only" });
  first.stop();
  clock += 1000;
  const second = new Tide(ledger, sources, () => clock);
  await second.verifyAccounts();
  second.clearBackoff();
  await second.refresh("grok", true, true);
  expect(calls).toBe(1);
  expect(second.view()[0].windows).toHaveLength(1);
  clock += 90000;
  await second.refresh("grok", true, true);
  expect(calls).toBe(2);
  second.stop();
});
