import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Response } from "undici";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { grokMembership } from "../../src/scheduler-runners/grok-account.js";
import { grokLogin } from "../../src/scheduler-runners/quota-login.js";
import { createLocalQuotaSources } from "../../src/scheduler-runners/quota-readers.js";
import type { QuotaVendorRequest } from "../../src/scheduler-runners/types.js";

const now = 1760000200000;
const identity = { userId: "fixture-user", principalId: "fixture-principal", principalType: "User", teamId: null };
const credits = { config: { isUnifiedBillingUser: true, topUpMethod: "web",
  currentPeriod: { end: "2027-01-01T00:00:00Z" }, productUsage: [{ product: "GrokBuild", usagePercent: 13 }] } };
let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "grok-account-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function login(overrides: Record<string, unknown> = {}, claims: Record<string, unknown> = {}) {
  const entry = {
    auth_mode: "oidc", user_id: identity.userId, principal_id: identity.principalId, principal_type: identity.principalType,
    team_id: "fixture-team", oidc_issuer: "https://auth.x.ai", oidc_client_id: "fixture-client",
    expires_at: new Date(now + 60000).toISOString(),
  };
  const payload = { sub: entry.user_id, principal_id: entry.principal_id, principal_type: entry.principal_type,
    team_id: entry.team_id, iss: entry.oidc_issuer, client_id: entry.oidc_client_id, tier: 5, exp: now / 1000 + 60, ...claims };
  const key = "header." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".sig";
  writeFileSync(path.join(root, "auth.json"), JSON.stringify({ prod: { ...entry, key, ...overrides } }));
  return grokLogin(root, now);
}

function profile(body: unknown) {
  return vi.fn<QuotaVendorRequest>(async () => ({ ok: true, body, headers: new Headers() }));
}

test("reads the current subscription with the authenticated CLI subject, even when its default team is omitted", async () => {
  const auth = await login();
  const request = profile({ ...identity, subscriptionTier: "SuperGrokPro", email: "private@example.org" });
  const result = await grokMembership(auth, credits, request);
  expect(request).toHaveBeenCalledExactlyOnceWith("grok", "https://cli-chat-proxy.grok.com/v1/user?include=subscription", {
    headers: { Authorization: "Bearer " + auth.token, Accept: "application/json", "User-Agent": "grok-cli", "X-XAI-Token-Auth": "xai-grok-cli" },
  });
  expect(result).toEqual({ identitySource: "provider", billingModel: "unified", plan: "SuperGrokPro",
    planSource: "account", planTier: 5, subscriptionStatus: "active" });
});

test.each([{ userId: "other" }, { principalId: "other" }, { principalType: "Team" }, { teamId: "other" }])(
  "refuses another account's identity and subscription %#", async override => {
    const request = profile({ ...identity, subscriptionTier: "SuperGrok", ...override });
    expect(await grokMembership(await login(), credits, request)).toEqual({ error: "account_changed" });
  });

test("does not mistake a mismatched team principal for a personal login", async () => {
  const team = { principal_type: "Team" };
  const auth = await login(team, team);
  const request = profile({ ...identity, principalType: "Team", subscriptionTier: "SuperGrok" });
  expect(await grokMembership(auth, credits, request)).toEqual({ error: "account_changed" });
});

test.each(["user_id", "principal_id", "principal_type", "team_id", "oidc_issuer", "oidc_client_id"])(
  "does not send a token after %s changed", async key => {
    expect(await login({ [key]: "other" })).toEqual({ error: "account_changed" });
  });

test("rejects expired or malformed OIDC tokens and foreign issuers before a request", async () => {
  expect(await login({}, { exp: now / 1000 })).toEqual({ error: "token_expired" });
  expect(await login({ expires_at: new Date(now).toISOString() })).toEqual({ error: "token_expired" });
  expect((await login({ key: "opaque" })).token).toBeUndefined();
  const issuer = "https://untrusted.example.org";
  expect((await login({ oidc_issuer: issuer }, { iss: issuer })).token).toBeUndefined();
});

test("a legacy bearer can supply explicit billing data but never an identity or an inferred plan", async () => {
  writeFileSync(path.join(root, "auth.json"), JSON.stringify({ prod: { key: "opaque" } }));
  const auth = await grokLogin(root, now);
  const request = profile(identity);
  expect(await grokMembership(auth, credits, request)).toEqual({ billingModel: "unified" });
  expect(await grokMembership(auth, { isUnifiedBillingUser: false, subscriptionType: "SuperGrok" }, request))
    .toEqual({ billingModel: "legacy", plan: "SuperGrok", planSource: "account" });
  expect(request).not.toHaveBeenCalled();
});

test.each([null, undefined, "unknown@example.org", "constructor", "toString", 5])(
  "never converts an absent or unrecognized tier to a paid plan %#", async subscriptionTier => {
    const result = await grokMembership(await login(), credits, profile({ ...identity, subscriptionTier }));
    expect(result).toEqual({ identitySource: "provider", billingModel: "unified", planTier: 5, subscriptionIssue: "not_reported" });
  });

test("a free profile is not a paid subscription, even with a cached tier", async () => {
  expect(await grokMembership(await login(), credits, profile({ ...identity, subscriptionTier: "Free" })))
    .toEqual({ identitySource: "provider", billingModel: "unified", plan: "Free", planSource: "account", planTier: 5 });
});

test("a temporary failure keeps independent credits evidence, without turning a tier into a plan", async () => {
  const unavailable: QuotaVendorRequest = async () => ({ ok: false, error: "fetch_timeout" });
  const result = await grokMembership(await login(), credits, unavailable);
  expect(result).toEqual({ identitySource: "cache", billingModel: "unified", planTier: 5, subscriptionIssue: "unavailable" });
});

test.each(["http_401", "http_403"])("never falls back to a rejected login on %s", async error => {
  const request: QuotaVendorRequest = async () => ({ ok: false, error });
  expect(await grokMembership(await login(), credits, request)).toEqual({ error });
});

test("preserves account endpoint backoff without immediate retries", async () => {
  const request = vi.fn<QuotaVendorRequest>(async () => ({ ok: false, error: "http_429", retryAfterMs: 16000 }));
  expect(await grokMembership(await login(), credits, request)).toMatchObject({ subscriptionIssue: "rate_limited", retryAfterMs: 16000 });
  expect(request).toHaveBeenCalledOnce();
});

test.each([false, true])("checks the selected login again after both requests (switch: %s)", async change => {
  const auth = await login();
  const fetchImpl = vi.fn(async (url: unknown) => {
    if (String(url) === "https://cli-chat-proxy.grok.com/v1/billing?format=credits") return Response.json(credits);
    if (change) await login({ user_id: "next-user" }, { sub: "next-user" });
    return Response.json({ ...identity, subscriptionTier: "SuperGrokPro", email: "private@example.org" });
  });
  const sources = createLocalQuotaSources({
    home: root, cwd: root, env: { GROK_HOME: root }, now: () => now, fetchImpl,
    probeEgressImpl: engine => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} }),
  });
  const result = await sources.grok();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  if (change) {
    expect(result).toMatchObject({ error: "account_changed", windows: [] });
    expect(JSON.stringify(result)).not.toMatch(/plan|identitySource|subscriptionStatus|billingModel/);
  } else {
    expect(result).toMatchObject({ identitySource: "provider", plan: "SuperGrokPro", planTier: 5, subscriptionStatus: "active",
      billingModel: "unified", usageSource: "provider", windows: [{ usedPercent: 13 }] });
  }
  expect(JSON.stringify(result)).not.toMatch(/private|fixture|next-user/);
  expect(JSON.stringify(result)).not.toContain(auth.token!);
});

test.each(["GROK_AUTH", "GROK_AUTH_PATH", "GROK_AUTH_PROVIDER_COMMAND", "GROK_CODE_XAI_API_KEY"])(
  "does not query an unrelated disk login with a %s override", async key => {
    await login();
    const fetchImpl = vi.fn(async () => Response.json(credits));
    const source = createLocalQuotaSources({
      home: root, cwd: root, env: { GROK_HOME: root, [key]: "override" }, now: () => now, fetchImpl,
    }).grok;
    expect(await source()).toMatchObject({ error: "account_ambiguous", windows: [], accountScope: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

test.each(['[auth]\nauth_provider_command="provider"', '[grok_com_config]\nauth_provider_command="provider"',
  '[auth]\npreferred_method="api_key"'])("does not fall back to a disk login for a configured alternate provider %#", async config => {
  await login();
  writeFileSync(path.join(root, "config.toml"), config);
  expect(await grokLogin(root, now)).toEqual({ error: "account_ambiguous" });
});

test("an API key saved by the CLI is not a subscription credential", async () => {
  writeFileSync(path.join(root, "auth.json"), JSON.stringify({ "xai::api_key": { key: "opaque" } }));
  expect(await grokLogin(root, now)).toEqual({ error: "account_ambiguous" });
});

test("a profile without a subject cannot confirm a plan or invalidate the separate credits response", async () => {
  const result = await grokMembership(await login(), credits, profile({ subscriptionTier: "SuperGrokPro" }));
  expect(result).toEqual({ identitySource: "cache", billingModel: "unified", planTier: 5, subscriptionIssue: "not_reported" });
});

test("keeps credits and respects a temporary provider outage with Retry-After", async () => {
  const request: QuotaVendorRequest = async () => ({ ok: false, error: "http_503", retryAfterMs: 12000 });
  expect(await grokMembership(await login(), credits, request)).toEqual({
    identitySource: "cache", billingModel: "unified", planTier: 5, subscriptionIssue: "unavailable", retryAfterMs: 12000,
  });
});

test.each([null, -1, 2.1, "5", 123456789])("drops malformed and unrecognized numeric codes %#", async tier => {
  const auth = await login({}, { tier });
  expect(await grokMembership(auth, credits, profile({ ...identity, subscriptionTier: "SuperGrok" }))).toEqual({
    identitySource: "provider", billingModel: "unified", plan: "SuperGrok", planSource: "account", subscriptionStatus: "active",
  });
});
