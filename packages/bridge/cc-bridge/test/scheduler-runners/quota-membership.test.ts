import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Response } from "undici";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ByokStore } from "../../src/scheduler/index.js";
import { createLocalQuotaSources, type QuotaReadersDeps } from "../../src/scheduler-runners/quota-readers.js";

const now = 1760000200000;
let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "subscription-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function save(relative: string, value: unknown) {
  const file = path.join(home, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

function sources(options: QuotaReadersDeps = {}) {
  return createLocalQuotaSources({
    home, cwd: home, env: {}, now: () => now,
    probeEgressImpl: engine => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} }),
    fetchImpl: async () => { throw new Error("unexpected request"); },
    ...options,
  });
}

test("Claude uses one Keychain entry for both plan and request, never a stale file", async () => {
  save(".claude/.credentials.json", { claudeAiOauth: { accessToken: "disk", subscriptionType: "pro" } });
  const readKeychain = vi.fn(async () => JSON.stringify({ claudeAiOauth: {
    accessToken: "selected", subscriptionType: "max", rateLimitTier: "default_claude_max_5x", expiresAt: now + 20000,
  } }));
  const fetchImpl = vi.fn(async (_url: unknown, _init: unknown) => Response.json({
    five_hour: { utilization: 0 }, seven_day: { utilization: 50 }, seven_day_fable: { utilization: 71 }, seven_day_private: { utilization: 50 },
  }));
  const file = save(".local/share/claude/versions/2.1.42", "fixture");
  chmodSync(file, 0o700);
  const result = await sources({ platform: "darwin", readKeychain, fetchImpl, env: { NEXTING_CC_CLAUDE_BIN: file } }).cc();
  expect(readKeychain).toHaveBeenCalledWith("Claude Code-credentials");
  expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ headers: { Authorization: "Bearer selected", "User-Agent": "claude-code/2.1.42 (Nexting)" } });
  expect(result).toMatchObject({ plan: "Max 5x", planSource: "cache", usageSource: "provider",
    windows: [{ usedPercent: 0 }, { usedPercent: 50 }, { usedPercent: 71, displayOnly: true }] });
  expect(result.renewsAt).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/selected|disk|private/);
});

test("Claude does not use the default Keychain in an alternate profile or after a Keychain refusal", async () => {
  const readKeychain = vi.fn(async (): Promise<string> => { throw new Error("private value"); });
  const fetchImpl = vi.fn(async () => Response.json({}));
  save(".claude/.credentials.json", { claudeAiOauth: { accessToken: "old" } });
  expect(await sources({ env: { CLAUDE_CONFIG_DIR: path.join(home, "other") }, readKeychain, fetchImpl }).cc())
    .toMatchObject({ error: "no_credentials" });
  expect(readKeychain).not.toHaveBeenCalled();
  expect(await sources({ readKeychain, fetchImpl }).cc()).toMatchObject({ error: "quota_config_unreadable" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("a changed Claude login cannot publish the old account's plan", async () => {
  const claudeToken = vi.fn(async () => "old");
  const result = await sources({ claudeToken, fetchImpl: async () => {
    claudeToken.mockResolvedValue("new");
    return Response.json({ five_hour: { utilization: 4 }, plan: "pro" });
  } }).cc();
  expect(result).toMatchObject({ error: "account_changed", windows: [] });
  expect(result.plan).toBeUndefined();
});

function desktop(user: string, account = "team", expires = now + 60000) {
  const claims = { exp: expires / 1000, "https://api.openai.com/auth": {
    chatgpt_account_id: "team", chatgpt_user_id: user, chatgpt_plan_type: "business",
  } };
  const access_token = "header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".sig";
  const file = save(".codex/auth.json", { auth_mode: "chatgpt", tokens: { account_id: account, access_token } });
  utimesSync(file, now / 1000 - 60, now / 1000 - 60);
}

test("Codex desktop uses the logged-in user and workspace, overriding an unrelated CODEX_HOME", async () => {
  desktop("first");
  const alternate = save("elsewhere/auth.json", { tokens: { access_token: "unrelated" } });
  const result = sources({ codexDesktopLogin: true, env: { CODEX_HOME: path.dirname(alternate) }, fetchImpl: async () =>
    Response.json({ account_id: "team", user_id: "first", plan_type: "promax", rate_limit: { primary_window: { used_percent: 2 } } }) });
  const first = await result.codex();
  expect(first).toMatchObject({ plan: "Pro Max", planSource: "account", usageSource: "provider", windows: [{ usedPercent: 2 }] });
  desktop("second");
  const second = await result.codex();
  expect(second).toMatchObject({ windows: [], error: "account_changed" });
  expect(second.accountScope).not.toBe(first.accountScope);
  expect(second.plan).toBeUndefined();
  expect(JSON.stringify([first, second])).not.toMatch(/first|second|team|unrelated/);
});

test("Codex rejects conflicting, expired and unverified desktop credentials before the request", async () => {
  const fetchImpl = vi.fn(async () => Response.json({}));
  const local = sources({ codexDesktopLogin: true, fetchImpl });
  desktop("user", "another");
  expect(await local.codex()).toMatchObject({ error: "account_changed" });
  desktop("user", "team", now - 1);
  expect(await local.codex()).toMatchObject({ error: "token_expired" });
  desktop("user");
  save(".codex/config.toml", "cli_auth_credentials_store='keyring'");
  expect(await local.codex()).toMatchObject({ error: "codex_account_unverified" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("Codex manual refresh skips session readings, including through the BYOK wrapper", async () => {
  desktop("user");
  const first = { type: "session_meta", timestamp: new Date(now - 50000), payload: { account_id: "team" } };
  const last = { timestamp: new Date(now - 1000), payload: { rate_limits: {
    plan_type: "team", primary: { used_percent: 99, window_minutes: 300 },
  } } };
  save(".codex/sessions/rollout-test.jsonl", JSON.stringify(first) + "\n" + JSON.stringify(last));
  const fetchImpl = vi.fn(async () => Response.json({ rate_limit: { primary_window: { used_percent: 3 } } }));
  const unexpected = () => { throw new Error("An empty store must not touch the vault"); };
  const byok = new ByokStore({
    directory: path.join(home, "byok"),
    vault: { available: true, read: unexpected, write: unexpected, remove: unexpected },
  });
  const local = sources({ codexDesktopLogin: true, fetchImpl, byok });
  expect(await local.codex()).toMatchObject({ plan: "Team", planSource: "session", usageSource: "session", windows: [{ usedPercent: 99 }] });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await local.codex({ fresh: true })).toMatchObject({ plan: "Business", planSource: "cache", usageSource: "provider", windows: [{ usedPercent: 3 }] });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test("Cursor matches a read-only desktop snapshot to the selected token and leaves no sidecars", async () => {
  const dir = path.join(home, "Library/Application Support/Cursor/User/globalStorage");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state.vscdb"));
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    const put = db.prepare("INSERT INTO ItemTable VALUES (?, ?)");
    put.run("cursorAuth/accessToken", "desktop");
    put.run("cursorAuth/stripeMembershipType", "unified_ultra");
    put.run("cursorAuth/stripeSubscriptionStatus", "active");
  } finally { db.close(); }
  const fetchImpl = vi.fn(async () => Response.json({ planUsage: { totalPercentUsed: 45 }, billingCycleEnd: now + 1000 }));
  const local = sources({ platform: "darwin", fetchImpl });
  const cached = await local.cursor();
  expect(cached).toMatchObject({ plan: "Ultra", planSource: "cache", subscriptionStatus: "active", windows: [{ usedPercent: 45 }] });
  expect(cached.renewsAt).toBeUndefined();
  save(".cursor/auth.json", { accessToken: "cli" });
  const other = await local.cursor();
  expect(other.plan).toBeUndefined();
  expect(other.subscriptionStatus).toBeUndefined();
  expect(other.accountScope).not.toBe(cached.accountScope);
  expect(readdirSync(dir)).toEqual(["state.vscdb"]);
});

test("Cursor ties a cached membership to the selected profile across token rotation", async () => {
  const dir = path.join(home, "Library/Application Support/Cursor/User/globalStorage");
  mkdirSync(dir, { recursive: true });
  const token = (sub: string) => "header." + Buffer.from(JSON.stringify({ sub })).toString("base64url") + ".signature";
  const desktop = token("auth0|other");
  const db = new DatabaseSync(path.join(dir, "state.vscdb"));
  try {
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    const put = db.prepare("INSERT INTO ItemTable VALUES (?, ?)");
    put.run("cursorAuth/accessToken", desktop);
    put.run("cursorAuth/stripeMembershipAuthId", "issuer|selected");
    put.run("cursorAuth/stripeMembershipType", "unified_ultra");
    put.run("cursorAuth/stripeSubscriptionStatus", "active");
  } finally { db.close(); }
  const read = (value: string) => sources({ platform: "darwin", cursorToken: async () => value,
    fetchImpl: async () => Response.json({ planUsage: { totalPercentUsed: 16 } }) }).cursor();
  const result = await read(token("issuer|selected"));
  expect(result).toMatchObject({ plan: "Ultra", planSource: "cache", subscriptionStatus: "active" });
  expect(JSON.stringify(result)).not.toMatch(/selected|signature/);
  for (const value of [desktop, token("untrusted|selected"), "broken", token("issuer|selected-x"), token("selected")]) {
    const other = await read(value);
    expect(other.plan).toBeUndefined();
    expect(other.subscriptionStatus).toBeUndefined();
  }
});

test("Grok keeps billing evidence separate from the period end and refuses multiple logins", async () => {
  save(".grok/auth.json", { prod: { key: "one" } });
  const fetchImpl = vi.fn(async () => Response.json({ config: {
    subscriptionType: "supergrok", subscriptionStatus: "active", purchaseChannel: "apple", autoRenew: true,
    renewsAt: "2027-02-01T12:00:00Z", currentPeriod: { type: "MONTHLY", end: "2027-01-01T00:00:00Z" }, creditUsagePercent: 5,
  } }));
  const local = sources({ fetchImpl });
  expect(await local.grok()).toMatchObject({ plan: "SuperGrok", planSource: "account", subscriptionStatus: "active",
    purchaseChannel: "apple", autoRenew: true, renewsAt: Date.parse("2027-02-01T12:00:00Z"),
    windows: [{ resetsAt: Date.parse("2027-01-01T00:00:00Z") }] });
  save(".grok/auth.json", { prod: { key: "one" }, other: { key: "two" } });
  expect(await local.grok()).toMatchObject({ error: "account_ambiguous", accountScope: null });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test("arbitrary plan text, dates without times, unknown channels and invalid percentages are dropped", async () => {
  const result = await sources({ cursorToken: async () => "fixture", fetchImpl: async () => Response.json({
    membershipType: "private@example.org", subscriptionStatus: "private", purchaseChannel: "private",
    renewsAt: "2027-02-01", autoRenew: "true", planUsage: { totalPercentUsed: -2 },
  }) }).cursor();
  expect(result).toMatchObject({ error: "parse_failed", windows: [] });
  expect(JSON.stringify(result)).not.toMatch(/private|renewsAt|autoRenew|subscriptionStatus|purchaseChannel/);
});

test("Hermes and OpenClaw use a single explicit provider and reject overrides or ambiguous defaults", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ balance_infos: [{ currency: "CNY", total_balance: "0" }] }));
  const local = sources({ env: { DEEPSEEK_API_KEY: "fixture" }, fetchImpl });
  save(".hermes/config.yaml", { model: { provider: "deepseek", base_url: "https://custom.example.org" } });
  expect(await local.hermes()).toMatchObject({ error: "provider_quota_unknown" });
  save(".openclaw/openclaw.json", { agents: { list: [{ id: "a" }, { id: "b" }] } });
  expect(await local.openclaw()).toMatchObject({ error: "account_ambiguous" });
  save(".openclaw/openclaw.json", { agents: { defaults: { model: { primary: "deepseek/model", fallbacks: ["other/model"] } } } });
  expect(await local.openclaw()).toMatchObject({ error: "account_ambiguous" });
  expect(fetchImpl).not.toHaveBeenCalled();
  save(".hermes/config.yaml", { model: { provider: "deepseek" } });
  save(".openclaw/openclaw.json", { agents: { defaults: { model: "deepseek/model" } } });
  for (const source of [local.hermes, local.openclaw]) {
    expect(source.displayOnly).toBe(true);
    expect(await source()).toMatchObject({ provider: "DeepSeek API", usageSource: "provider", balances: [{ currency: "CNY", amount: "0" }] });
  }
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test.each([
  ["ETIMEDOUT", "fetch_timeout"], ["CERT_HAS_EXPIRED", "tls_error"], ["ECONNRESET", "network_error"], ["PROXY_FAILED", "proxy_error"],
])("classifies %s without exposing transport errors", async (code, reason) => {
  const result = await sources({ cursorToken: async () => "fixture", fetchImpl: async () => {
    throw new Error("private connection details", { cause: { code } });
  } }).cursor();
  expect(result.error).toBe(reason);
  expect(JSON.stringify(result)).not.toContain("private");
});

test("a date Retry-After defers the next poll without an immediate retry or leaking the error body", async () => {
  const fetchImpl = vi.fn(async () => new Response("private body", {
    status: 429, headers: { "retry-after": new Date(now + 120000).toUTCString() },
  }));
  const result = await sources({ cursorToken: async () => "fixture", fetchImpl }).cursor();
  expect(result).toMatchObject({ error: "http_429", retryAfterMs: 120000 });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test("model-only limits never determine admission for the entire engine", async () => {
  desktop("user");
  const local = sources({ claudeToken: async () => "fixture", fetchImpl: async url => String(url).includes("chatgpt")
    ? Response.json({ additional_rate_limits: [{ limit_name: "Codex Spark", rate_limit: {
      primary_window: { used_percent: 100, limit_window_seconds: 604800 },
    } }] }) : Response.json({ seven_day_opus: { utilization: 100 } }) });
  expect((await local.cc()).windows).toMatchObject([{ id: "seven_day_opus", displayOnly: true }]);
  expect((await local.codex()).windows).toMatchObject([{ id: "seven_day_spark", displayOnly: true }]);
});

test("custom Claude settings and uncertain login directories do not probe a default account", async () => {
  save(".claude/settings.json", { env: { ANTHROPIC_BASE_URL: "https://unknown.example.test" } });
  save(".grok/auth.json", { prod: { key: "old" } });
  desktop("user");
  const fetchImpl = vi.fn(async () => Response.json({}));
  const local = sources({ env: { GROK_HOME: "relative", CODEX_HOME: "relative" }, claudeToken: async () => "old", fetchImpl });
  expect(await local.cc()).toMatchObject({ error: "provider_quota_unknown" });
  expect(await local.grok()).toMatchObject({ error: "quota_config_unreadable" });
  expect(await local.codex()).toMatchObject({ error: "quota_config_unreadable" });
  expect(fetchImpl).not.toHaveBeenCalled();
});
