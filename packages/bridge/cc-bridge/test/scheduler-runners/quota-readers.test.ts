import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Response } from "undici";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLocalQuotaSources, type QuotaReadersDeps } from "../../src/scheduler-runners/quota-readers.js";

const now = 1760000200000;
let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "quota-readers-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function save(relative: string, value: unknown) {
  const file = path.join(home, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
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

describe("Codex quota", () => {
  beforeEach(() => {
    const file = save(".codex/auth.json", { tokens: { access_token: "fixture", account_id: "first" } });
    utimesSync(file, now / 1000 - 120, now / 1000 - 120);
  });

  test("accepts large metadata records but rejects newer events from sessions predating the login", async () => {
    for (const [name, age, used] of [["current", 110, 42], ["old", 3600, 99]] as const) {
      const first = { timestamp: new Date(now - age * 1000), type: "session_meta", payload: { instructions: "x".repeat(32_768) } };
      const last = { timestamp: new Date(now - (used === 99 ? 1 : 2) * 1000),
        payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 300 } } } };
      const file = save(".codex/sessions/2025/10/09/rollout-" + name + ".jsonl", first);
      writeFileSync(file, JSON.stringify(first) + "\n" + JSON.stringify(last) + "\n");
    }
    const fetchImpl = vi.fn(async () => Response.json({}));
    const reading = await sources({ fetchImpl }).codex();
    expect(reading).toMatchObject({ windows: [{ id: "five_hour", usedPercent: 42 }], sourceAt: now - 2000 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([
    ["missing metadata", "event_msg", 5, 1800],
    ["stale activity", "session_meta", 720, 1800],
    ["already reset", "session_meta", 5, -1],
    ["future timestamp", "session_meta", -600, 1800],
  ] as const)("refreshes rather than treating %s as current", async (_, type, age, reset) => {
    utimesSync(path.join(home, ".codex/auth.json"), now / 1000 - 3600, now / 1000 - 3600);
    const first = { timestamp: new Date(now - 1800000), type, payload: { id: "fixture" } };
    const last = { timestamp: new Date(now - age * 1000),
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 99, window_minutes: 300, resets_at: now / 1000 + reset } } } };
    const file = save(".codex/sessions/2025/10/09/rollout-test.jsonl", first);
    writeFileSync(file, JSON.stringify(first) + "\n" + JSON.stringify(last) + "\n");
    const fetchImpl = vi.fn(async () => Response.json({ rate_limit: { primary_window: { used_percent: 7 } } }));
    expect(await sources({ fetchImpl }).codex()).toMatchObject({ windows: [{ usedPercent: 7 }] });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test("reads a body-only response, retaining zero and normalizing relative and absolute reset times", async () => {
    const fetchImpl = async () => Response.json({ rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 0, reset_after_seconds: 75 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 91.5, reset_at: now / 1000 + 600 },
    } });
    expect(await sources({ fetchImpl }).codex()).toMatchObject({ sourceMode: "subscription", windows: [
      { id: "five_hour", usedPercent: 0, resetsAt: now + 75000 },
      { id: "seven_day", usedPercent: 91.5, resetsAt: now + 600000 },
    ] });
  });

  test("uses actual window duration on weekly-only plans and never invents a second allowance", async () => {
    const fetchImpl = async () => Response.json({ rate_limit: {
      primary_window: { limit_window_seconds: 604800, used_percent: 53 },
    } }, { headers: { "x-codex-primary-used-percent": "53" } });
    expect((await sources({ fetchImpl }).codex()).windows).toMatchObject([
      { id: "seven_day", lengthMinutes: 10080, usedPercent: 53, resetsAt: null },
    ]);
  });

  test("does not turn blank, invalid or out-of-range readings into available capacity", async () => {
    const fetchImpl = async () => Response.json({ rate_limit: {
      primary_window: { used_percent: -2 }, secondary_window: { used_percent: 101 },
    } }, { headers: { "x-codex-primary-used-percent": " ", "x-codex-secondary-used-percent": "invalid" } });
    expect(await sources({ fetchImpl }).codex()).toMatchObject({ windows: [], error: "empty_payload" });
  });

  test("does not accept a response that explicitly names a different account", async () => {
    const fetchImpl = async () => Response.json({ account_id: "second", rate_limit: { primary_window: { used_percent: 3 } } });
    expect(await sources({ fetchImpl }).codex()).toMatchObject({ windows: [], error: "account_changed" });
  });

  test("discards a reply after an in-flight account change", async () => {
    const fetchImpl = async () => {
      save(".codex/auth.json", { tokens: { access_token: "new-fixture", account_id: "second" } });
      return Response.json({ rate_limit: { primary_window: { used_percent: 5 } } });
    };
    expect(await sources({ fetchImpl }).codex()).toMatchObject({ windows: [], error: "account_changed" });
  });
});

test("unsupported readers report a reason even when provider configuration exists", async () => {
  const local = sources({ env: { OPENAI_API_KEY: "fixture", GOOGLE_API_KEY: "fixture" } });
  for (const engine of ["hermes", "openclaw", "antigravity"] as const) {
    expect(await local[engine]()).toMatchObject({ engine, sourceAt: null, windows: [], error: "quota_unsupported" });
  }
});

test("Kimi reads only the selected profile and refuses an unresolved network exit", async () => {
  save(".kimi-code/credentials/kimi-code.json", { access_token: "wrong-profile" });
  const fetchImpl = vi.fn(async () => Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } }));
  const env = { KIMI_CODE_HOME: path.join(home, "alternate") };
  expect(await sources({ env, fetchImpl }).kimi()).toMatchObject({ error: "no_credentials" });
  save("alternate/credentials/kimi-code.json", { access_token: "selected" });
  const blocked = sources({ env, fetchImpl, probeEgressImpl: engine => ({
    ok: false, engine, category: "unknown", code: "engine_egress_unknown",
    evidence: "shell-export", reason: "mention", message: "unresolved",
  }) });
  expect(await blocked.kimi()).toMatchObject({ windows: [], error: "egress_unresolved" });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await sources({ env, fetchImpl }).kimi()).toMatchObject({ windows: [{ id: "five_hour", usedPercent: 25 }] });
});

test("Cursor preserves auth rejection without probing another login and drops late account data", async () => {
  const cursorToken = vi.fn(async () => "first");
  const rejected = vi.fn(async () => new Response("private response", { status: 401 }));
  const error = await sources({ cursorToken, fetchImpl: rejected }).cursor();
  expect(error).toMatchObject({ windows: [], error: "http_401" });
  expect(JSON.stringify(error)).not.toContain("private response");
  expect(rejected).toHaveBeenCalledOnce();
  const rotated = sources({ cursorToken, fetchImpl: async () => {
    cursorToken.mockResolvedValue("second");
    return Response.json({ planUsage: { totalPercentUsed: 50 } });
  } });
  expect(await rotated.cursor()).toMatchObject({ windows: [], error: "account_changed" });
});

test("DSH observes its ACP provider override rather than attributing quota from an unrelated default", async () => {
  const settings = save(".dsh/settings.yaml", { "agent-default-model": { provider: "deepseek-official" } });
  const patches = save(".dsh/cordis.patch.yml", [{ id: "acp", config: { provider: "custom" } }]);
  const fetchImpl = vi.fn(async () => Response.json({ balance_infos: [{ currency: "USD", total_balance: "3.50" }] }));
  const local = sources({ env: { DEEPSEEK_API_KEY: "fixture" }, fetchImpl });
  expect(await local.dsh()).toMatchObject({ windows: [], error: "provider_quota_unknown" });
  expect(fetchImpl).not.toHaveBeenCalled();
  writeFileSync(settings, "{}");
  writeFileSync(patches, JSON.stringify([{ id: "acp", config: { provider: "deepseek-official" } }]));
  expect(await local.dsh()).toMatchObject({ nativeAccount: true, sourceMode: "byok", balances: [{ amount: "3.50", currency: "USD" }] });
});

test("OpenCode checks its active database account without creating WAL files or ignoring uncheckpointed changes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const root = path.join(home, ".local", "share", "opencode");
  mkdirSync(root, { recursive: true });
  const file = path.join(root, "opencode.db");
  save(".config/opencode/opencode.json", { model: "deepseek/fixture" });
  const setup = new DatabaseSync(file);
  try {
    setup.exec("PRAGMA journal_mode=WAL; CREATE TABLE credential (integration_id TEXT, active INTEGER, value TEXT)");
    setup.prepare("INSERT INTO credential VALUES ('deepseek', 1, ?)").run(JSON.stringify({ key: "fixture" }));
  } finally { setup.close(); }
  const fetchImpl = vi.fn(async () => Response.json({ balance_infos: [{ currency: "USD", total_balance: "1.00" }] }));
  const local = sources({ fetchImpl });
  expect(await local.opencode()).toMatchObject({ balances: [{ currency: "USD", amount: "1.00" }] });
  expect(readdirSync(root)).toEqual(["opencode.db"]);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("UPDATE credential SET active=0");
    expect(await local.opencode()).toMatchObject({ windows: [], error: "no_credentials" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  } finally { writer.close(); }
  writeFileSync(file + "-journal", "incomplete rollback");
  expect(await local.opencode()).toMatchObject({ windows: [], error: "quota_config_unreadable" });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test("Cursor does not turn a remaining balance without a limit into 0% usage", async () => {
  const cursorToken = async () => "fixture";
  const read = (planUsage: object) => sources({ cursorToken, fetchImpl: async () => Response.json({ planUsage }) }).cursor();
  expect(await read({ remaining: 100 })).toMatchObject({ windows: [], error: "parse_failed" });
  expect(await read({ remaining: 0, limit: 0 })).toMatchObject({ windows: [], error: "parse_failed" });
  expect(await read({ remaining: 25, limit: 100 })).toMatchObject({ windows: [{ usedPercent: 75 }] });
  expect(await read({ totalPercentUsed: 0 })).toMatchObject({ windows: [{ usedPercent: 0 }] });
});

test("Kimi supports mixed response shapes without reporting duplicate windows", async () => {
  const fetchImpl = async () => Response.json({
    usages: { limit_5h: { used_ratio: 0.25 } },
    limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { used: 25, limit: 100 } }],
    usage: { used: 1, limit: 10 },
  });
  expect(await sources({ env: { KIMI_CODE_API_KEY: "fixture" }, fetchImpl }).kimi()).toMatchObject({
    windows: [{ id: "five_hour", usedPercent: 25 }, { id: "seven_day", usedPercent: 10 }],
  });
});
