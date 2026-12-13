import { describe, it, expect, vi } from "vitest";
import { Tide, Ledger, type QuotaSnapshot } from "../../src/scheduler/index.js";

const t = 1800000000000;
const a = "a".repeat(64), b = "b".repeat(64);
const reading = (scope = a, at = t): QuotaSnapshot => ({
  engine: "codex", accountScope: scope, observedAt: at, sourceAt: at,
  plan: "Pro", planSource: "account", subscriptionStatus: "active",
  purchaseChannel: "apple", autoRenew: false, usageSource: "provider",
  windows: [{ id: "seven_day", label: "Week", lengthMinutes: 10080, usedPercent: 40, resetsAt: t + 86400000 }],
});

describe("allowance identity and evidence", () => {
  it("rechecks the selected account without billing calls, hiding previous membership on ambiguity or switch", async () => {
    let scope: string | null = a;
    const read = vi.fn(async () => reading(scope!));
    const tide = new Tide(new Ledger(null), { codex: Object.assign(read, { identifyAccount: async () => scope }) }, () => t);
    await tide.refresh("codex");
    expect(tide.view()[0]).toMatchObject({ planSource: "account", autoRenew: false, purchaseChannel: "apple", lastAttemptAt: t });
    expect(tide.view()[0].renewsAt).toBeUndefined();
    scope = null;
    await tide.verifyAccounts();
    expect(tide.view()[0].plan).toBeUndefined();
    expect(tide.view()[0].windows).toEqual([]);
    scope = b;
    await tide.verifyAccounts();
    expect(tide.view()[0].autoRenew).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    tide.stop();
  });

  it("does not let repeated manual reads or a restart ignore a wait for the same user", async () => {
    const ledger = new Ledger(null);
    let now = t, scope: string | null = a;
    const read = vi.fn(async () => ({ ...reading(scope!), error: "http_429", retryAfterMs: 180000, windows: [] }));
    const sources = { codex: Object.assign(read, { identifyAccount: async () => scope }) };
    const first = new Tide(ledger, sources, () => now);
    await first.refresh("codex");
    first.stop();
    now += 500;
    const second = new Tide(ledger, sources, () => now);
    await second.verifyAccounts();
    expect(second.view()[0].retryAt).toBe(t + 180000);
    for (const user of [a, null, a]) {
      scope = user;
      second.clearBackoff();
      await second.refresh("codex", true, true);
    }
    expect(read).toHaveBeenCalledTimes(1);
    scope = b;
    await second.verifyAccounts();
    await second.refresh("codex", true, true);
    expect(read).toHaveBeenCalledTimes(2);
    second.stop();
  });

  it("labels an old reading after failure and keeps account details out of an unbound source", async () => {
    let now = t;
    let snap = reading();
    const ledger = new Ledger(null);
    const tide = new Tide(ledger, { codex: async () => snap }, () => now);
    await tide.refresh("codex");
    now += 60000;
    snap = { ...reading(), error: "network_error", windows: [], sourceAt: null };
    await tide.refresh("codex");
    expect(tide.view()[0]).toMatchObject({ freshness: "stale", sourceAt: t, lastAttemptAt: now, error: "network_error" });
    tide.stop();
    const local = new Ledger(null);
    const volatile = new Tide(local, { codex: Object.assign(async () => snap, { sessionOnly: true as const, displayOnly: true as const }) }, () => now);
    snap = { ...reading(), accountScope: null };
    await volatile.refresh("codex");
    expect(volatile.view()[0].windows).toHaveLength(1);
    expect(volatile.view()[0].plan).toBeUndefined();
    expect(volatile.view(true)[0].windows).toEqual([]);
    snap = { ...snap, error: "fetch_timeout", windows: [] };
    await volatile.refresh("codex", true);
    expect(volatile.view()[0].windows).toEqual([]);
    expect(JSON.stringify(local.all())).not.toContain("seven_day");
    volatile.stop();
  });

  it("joins two direct requests behind an older automatic sample and masks reader errors", async () => {
    let release!: (snap: QuotaSnapshot) => void;
    const read = vi.fn(async (req?: { fresh?: boolean }) => {
      if (!req?.fresh) return new Promise<QuotaSnapshot>(resolve => { release = resolve; });
      throw new Error("private-url");
    });
    const ledger = new Ledger(null);
    const tide = new Tide(ledger, { codex: read }, () => t);
    const work = [tide.refresh("codex"), tide.refresh("codex", true, true), tide.refresh("codex", true, true)];
    release(reading());
    await Promise.all(work);
    expect(read).toHaveBeenCalledTimes(2);
    expect(tide.view()[0].error).toBe("quota_refresh_failed");
    expect(JSON.stringify(ledger.all())).not.toContain("private-url");
    tide.stop();
  });

  it("keeps a supplemental pack out of allocation and never promotes an incomplete live event", async () => {
    let now = t;
    const snap = reading();
    snap.windows.push({ id: "extra", displayOnly: true, label: "Extra", lengthMinutes: 0, resetsAt: null, usedPercent: 10 });
    const tide = new Tide(new Ledger(null), { codex: async () => snap }, () => now);
    await tide.refresh("codex");
    expect(tide.view()[0].windows[1].effective).toBeNull();
    expect(tide.view(true)[0].windows).toHaveLength(1);
    now += 700000;
    tide.observeFromEngine("codex", [{ id: "five_hour", rejected: false, usedPercent: 8, resetsAt: now + 600000 }]);
    expect(tide.view()[0].freshness).toBe("stale");
    tide.observeFromEngine("codex", [{ id: "seven_day", rejected: true, usedPercent: null, resetsAt: now + 600000 }]);
    expect(tide.view()[0].windows[0].remaining).toBeNull();
    snap.windows.shift();
    await tide.refresh("codex", true);
    expect(tide.view()[0].error).toBe("main_quota_unavailable");
    expect(tide.view()[0].exhaustedUntil).toBe(now + 600000);
    tide.stop();
  });
});

it.each(["http_401", "http_403", "token_expired", "account_changed"])(
  "withdraws all previous usage and billing evidence on %s including after restart", async error => {
    let current = reading();
    const source = Object.assign(async () => current, { identifyAccount: async () => a });
    const ledger = new Ledger(null);
    const tide = new Tide(ledger, { codex: source }, () => t);
    await tide.refresh("codex");
    current = { ...current, windows: [], sourceAt: null, error };
    await tide.refresh("codex", true);
    const restarted = new Tide(ledger, { codex: source }, () => t);
    await restarted.confirmCachedAccounts();
    for (const board of [tide, restarted]) {
      const row = board.view()[0];
      expect(row).toMatchObject({ windows: [], freshness: "unknown", error });
      expect(row.plan).toBeUndefined();
      expect(row.purchaseChannel).toBeUndefined();
      expect(board.view(true)[0].windows).toEqual([]);
      board.stop();
    }
  },
);

it.each([false, true])("keeps a provider wait across A → B → A (restart %s)", async restart => {
  const ledger = new Ledger(null);
  let now = t, scope = a;
  const reader = vi.fn(async () => scope === a && now < t + 180_000
    ? { ...reading(a), error: "http_429", retryAfterMs: 180_000, windows: [] } : reading(scope, now));
  const sources = { codex: Object.assign(reader, { identifyAccount: async () => scope }) };
  let tide = new Tide(ledger, sources, () => now);
  await tide.refresh("codex");
  now += 1_000;
  scope = b;
  await tide.verifyAccounts();
  await tide.refresh("codex", true, true);
  expect(reader).toHaveBeenCalledTimes(2);
  expect(tide.view()[0]).toMatchObject({ freshness: "fresh", retryAt: null });
  if (restart) {
    tide.stop();
    tide = new Tide(ledger, sources, () => now);
  }
  scope = a;
  if (restart) await tide.confirmCachedAccounts();
  tide.clearBackoff();
  await tide.refresh("codex", true, true);
  expect(reader).toHaveBeenCalledTimes(2);
  expect(tide.view()[0]).toMatchObject({ error: "http_429", retryAt: t + 180_000, windows: [] });
  await tide.verifyAccounts();
  expect(tide.view()[0].plan).toBeUndefined();
  now += 180_000;
  await tide.refresh("codex", true, true);
  expect(reader).toHaveBeenCalledTimes(3);
  expect(tide.view()[0]).toMatchObject({ freshness: "fresh", retryAt: null });
  tide.stop();
});

it("never blocks other models after a per-model rejection, even after ledger replay", async () => {
  const ledger = new Ledger(null);
  const sources = { cc: async () => ({ ...reading(), engine: "cc" as const }) };
  const tide = new Tide(ledger, sources, () => t);
  await tide.refresh("cc");
  tide.observeFromEngine("cc", [
    { id: "seven_day_opus", rejected: true, usedPercent: 100, resetsAt: t + 180_000 },
    { id: "five_hour_sonnet", rejected: true, usedPercent: null, resetsAt: t + 90_000 },
  ]);
  const reopened = new Tide(ledger, sources, () => t);
  for (const board of [tide, reopened]) {
    expect(board.view()[0].windows.slice(1).every(win => win.displayOnly)).toBe(true);
    expect(board.view(true)[0].windows.map(win => win.id)).toEqual(["seven_day"]);
    expect(board.view()[0].exhaustedUntil).toBeNull();
    board.stop();
  }
});
