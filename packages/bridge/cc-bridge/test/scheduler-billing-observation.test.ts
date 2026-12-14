import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Response } from "undici";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ByokStore, type QuotaSource } from "../src/scheduler/index.js";
import * as localPi from "../src/scheduler-runners/local-pi.js";
import { connectRunningScheduler, serveSchedulerLocal } from "../src/selfhost/scheduler-local.js";
import { createLocalQuotaSources } from "../src/scheduler-runners/quota-readers.js";
import { createSchedulerRuntime, type SchedulerRuntime } from "../src/selfhost/scheduler-runtime.js";

let root: string;
let store: ByokStore;
let runtime: SchedulerRuntime;
const now = 1_760_000_200_000;
const hooks = { canAskForTools: () => false };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-billing-"));
  const vault = new Map<string, string>();
  store = new ByokStore({
    directory: path.join(root, "vault"),
    vault: {
      available: true, read: key => vault.get(key) ?? null,
      write: (key, value) => { vault.set(key, value); }, remove: key => { vault.delete(key); },
    },
  });
  // Exercise the projection before any asynchronous watcher can clear old data.
  vi.spyOn(store, "watch").mockImplementation(() => () => {});
});

afterEach(async () => {
  try { await runtime?.stop(); }
  finally {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const state = () => path.join(root, "state");
const dsh = () => runtime.buildSnapshot().tide.find(row => row.engine === "dsh");

test("native API balances survive projection; switching routes hides readings in both directions", async () => {
  fs.mkdirSync(path.join(root, ".dsh"));
  fs.writeFileSync(path.join(root, ".dsh", "settings.yaml"), "acp:\n  provider: deepseek-official\n");
  let amount = "0.00";
  const sources = createLocalQuotaSources({
    home: root, cwd: root, env: { DEEPSEEK_API_KEY: "fixture" }, now: () => now, byok: store,
    fetchImpl: async () => Response.json({ balance_infos: [{ currency: "USD", total_balance: amount }] }),
  });
  runtime = createSchedulerRuntime(state(), { now: () => now, byok: store, quotaSources: { dsh: sources.dsh } }, hooks);
  await runtime.tide.refresh("dsh", true);
  expect(dsh()).toMatchObject({ sourceMode: "byok", balances: [{ amount, currency: "USD" }] });
  expect(dsh()).not.toHaveProperty("nativeAccount");
  expect(dsh()).not.toHaveProperty("accountScope");

  store.set("deepseek/alternate", "managed-fixture");
  store.bind("dsh", "deepseek/alternate", "model");
  expect(dsh()).toMatchObject({ error: "account_changed", balances: undefined });
  amount = "2.50";
  await runtime.tide.refresh("dsh", true);
  expect(dsh()).toMatchObject({ balances: [{ amount, currency: "USD" }] });
  store.unbind("dsh");
  expect(dsh()).toMatchObject({ error: "account_changed", balances: undefined, provider: undefined });
});

test.each([
  { label: "legacy", accountScope: "a".repeat(64) },
  { label: "unscoped", accountScope: null, nativeAccount: true as const },
])("a $label API balance cannot be unmasked on a native route", async row => {
  const source: QuotaSource = async () => ({
    engine: "pi", sourceMode: "byok", accountScope: row.accountScope,
    ...("nativeAccount" in row ? { nativeAccount: row.nativeAccount } : {}),
    observedAt: now, sourceAt: now, windows: [], balances: [{ amount: "5", currency: "USD" }],
  });
  runtime = createSchedulerRuntime(state(), { byok: store, now: () => now, quotaSources: { pi: source } }, hooks);
  await runtime.tide.refresh("pi", true);
  expect(runtime.buildSnapshot().tide.find(r => r.engine === "pi")).toMatchObject({
    error: "account_changed", balances: undefined, sourceMode: undefined,
  });
});

test("a targeted manual refresh preserves an unrelated provider's retry window", async () => {
  const blocked = vi.fn<QuotaSource>(async () => ({
    engine: "cursor", windows: [], observedAt: now, sourceAt: null, error: "http_429", retryAfterMs: 300_000,
  }));
  const other: QuotaSource = async () => ({ engine: "kimi", windows: [], observedAt: now, sourceAt: null, error: "no_credentials" });
  runtime = createSchedulerRuntime(state(), { now: () => now, quotaSources: { cursor: blocked, kimi: other } }, hooks);
  await runtime.tide.refresh("cursor");
  await runtime.executeCommand({ type: "scheduler_tide_refresh", requestId: "manual", engines: ["kimi"] }, () => false);
  await runtime.tide.refresh("cursor");
  expect(blocked).toHaveBeenCalledTimes(1);
  expect(runtime.buildSnapshot().tide.find(row => row.engine === "cursor")?.retryAt).toBe(now + 300_000);
});

test("replaying a native balance requires confirmation of the same local account", async () => {
  let scope = "a".repeat(64);
  const source: QuotaSource = Object.assign(async () => ({
    engine: "dsh" as const, sourceMode: "byok" as const, nativeAccount: true as const,
    accountScope: scope, observedAt: now, sourceAt: now, windows: [], balances: [{ amount: "3", currency: "USD" }],
  }), { identifyAccount: async () => scope });
  const start = () => createSchedulerRuntime(state(), { now: () => now, byok: store, quotaSources: { dsh: source } }, hooks);
  runtime = start();
  await runtime.tide.refresh("dsh", true);
  await runtime.stop();

  runtime = start();
  expect(dsh()?.balances).toBeUndefined();
  await runtime.tide.confirmCachedAccounts();
  expect(dsh()?.balances).toEqual([{ amount: "3", currency: "USD" }]);
  await runtime.stop();

  scope = "b".repeat(64);
  runtime = start();
  await runtime.tide.confirmCachedAccounts();
  expect(dsh()?.balances).toBeUndefined();
});

test("a pinned native Pi profile advertises only a conditional route, without extra network probes", async () => {
  const local = vi.spyOn(localPi, "localPiAvailable").mockReturnValue(true);
  runtime = createSchedulerRuntime(state(), { byok: store, quotaSources: {} }, hooks);
  const probe = vi.spyOn(runtime, "routeReady").mockReturnValue(false);
  const agents = [{ id: "pi" as const, name: "Pi", installed: true }];
  const endpointFile = path.join(root, "home", "endpoint.json");
  const door = serveSchedulerLocal(runtime, { endpointFile, owner: "local", agents: () => agents });
  await door.listening;
  const client = (await connectRunningScheduler(endpointFile, "test"))!;
  try {
    expect((await client.request("agents")).agents).toEqual(agents);
    expect(local).not.toHaveBeenCalled();
    const read = async () => (await client.request("agents", { readiness: true })).agents;
    expect(await read()).toEqual([{ ...agents[0], routeReady: false, directRoute: "pi_loopback" }]);
    expect(probe).toHaveBeenCalledOnce();
    expect(local).toHaveBeenCalledOnce();
    agents[0]!.installed = false;
    expect(await read()).toEqual([{ ...agents[0], directRoute: "pi_loopback" }]);
    expect(probe).toHaveBeenCalledOnce();
    agents[0]!.installed = true;
    local.mockReturnValueOnce(false);
    expect(await read()).toEqual([{ ...agents[0], routeReady: false }]);
    store.set("deepseek/alternate", "managed-fixture");
    store.bind("pi", "deepseek/alternate", "model");
    expect(await read()).toEqual([{ ...agents[0], routeReady: false }]);
    vi.spyOn(store, "selection").mockImplementation(() => { throw new Error("private"); });
    expect(await read()).toEqual([{ ...agents[0], routeReady: false }]);
  } finally {
    client.close();
    await door.close();
  }
});
