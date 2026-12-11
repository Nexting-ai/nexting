import { resolve } from "node:path";
import { expect, test } from "vitest";
import { Ledger } from "../../src/scheduler/index.js";
import { DispatchQuotaAccounts } from "../../src/scheduler-runners/dispatch-quota.js";

test("tracks concurrent dispatches and retains the newest launch after reordering and replay", () => {
  const ledger = new Ledger(null);
  const accounts = new DispatchQuotaAccounts(ledger, () => {});
  const one = resolve("workspace-one");
  const two = resolve("workspace-two");
  const first = accounts.begin("opencode", one);
  const second = accounts.begin("opencode", two);
  const observed = [{ provider: "proof", model: "picked", openCodeDatabase: "opencode-preview.db" }];
  second.observe(observed);
  expect(accounts.contexts("opencode")).toEqual([{ cwd: one }, { cwd: two, models: observed }]);
  second.finish();
  expect(accounts.contexts("opencode")).toEqual([{ cwd: one }]);
  first.finish();
  expect(accounts.contexts("opencode")).toEqual([{ cwd: two, models: observed }]);
  expect(new DispatchQuotaAccounts(ledger, () => {}).contexts("opencode")).toEqual([{ cwd: two, models: observed }]);
});
