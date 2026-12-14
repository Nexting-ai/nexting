import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAntigravityQuotaSource } from "../../src/scheduler-runners/native-cli-quota.js";

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "agy-identity-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const cli = test.skipIf(process.platform === "win32");
const tty = test.skipIf(!["darwin", "linux"].includes(process.platform) || !existsSync("/usr/bin/script"));
function source(mode = "ok", now = Date.now) {
  const bin = path.join(home, "test'cli");
  writeFileSync(bin, "#!" + process.execPath + "\n" + `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const mode = ${JSON.stringify(mode)};
    const owner = "user@example.test", other = "other@example.test";
    const checked = require("node:path").join(process.env.HOME, "checked");
    if (args.join(" ") === "--version") console.log(mode === "old" ? "1.5.27" : "1.5.30");
    else if (args.join(" ") === "login --status") {
      fs.writeFileSync(checked + ".login", "1");
      const later = fs.existsSync(checked);
      if (mode === "signed_in" && !later) process.exit(1);
      if (mode === "unsupported" || (later && mode === "revoked")) process.exit(2);
      console.log("Signed in as " + (later && mode === "changed" ? other : owner) + " (Google OAuth).");
    } else if (args.join(" ") === "usage --json") {
      fs.writeFileSync(checked, "1");
      if (mode === "outage") process.exit(2);
      console.log(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: {
        ...(mode === "wrong_user" ? { email: other } : {}),
        ...(mode === "sparse" ? { plan_tier: null } : {}),
        ...(mode === "unrecognized" ? { email: owner, plan_tier: "unknown" } : {}),
        ...(mode === "embedded" ? { plan_tier: "Google AI Pro", email: owner } : {}),
        groups: [{ name: "Gemini Models", buckets: [{ id: "weekly", window: "weekly", remaining_fraction: 0.5 }] }],
      } } }));
    } else if (args.length === 2 && args[0] === "--settings") {
      if (process.cwd() === process.env.HOME) process.exit(4);
      fs.writeFileSync(checked + ".tty", process.cwd());
      const { statusLine } = JSON.parse(args[1]);
      const report = (email, plan_tier) => require("node:child_process").execSync(statusLine.command, {
        input: JSON.stringify({ product: "antigravity", email, plan_tier, session_id: "private" }),
        stdio: ["pipe", "ignore", "ignore"],
      });
      report(owner, undefined);
      report(mode === "conflict" ? other : owner, mode === "untrusted" ? "private-account" : "Google AI Ultra");
    } else process.exit(3);
  `, { mode: 0o700 });
  return createAntigravityQuotaSource({ home, cwd: home, env: { NEXTING_ANTIGRAVITY_BIN: bin },
    requestVendor: vi.fn(async () => { throw new Error("unexpected"); }), now });
}

tty("matches the official status line to a stable CLI account without exposing identity", async () => {
  let now = 42;
  const read = source("ok", () => now);
  const snap = await read({ fresh: true });
  expect(snap).toMatchObject({ plan: "Google AI Ultra", planSource: "cli", identitySource: "cli",
    windows: [{ displayOnly: true, usedPercent: 50 }] });
  expect(read.sessionOnly).toBe(true);
  expect(existsSync(readFileSync(path.join(home, "checked.tty"), "utf8"))).toBe(false);
  expect(snap.accountScope).toMatch(/^[a-f0-9]{64}$/);
  expect(snap.accountScope).toBe(await read.identifyAccount?.());
  expect(JSON.stringify(snap)).not.toMatch(/example|private|token/i);
  expect(snap.subscriptionStatus).toBeUndefined();
  expect(snap.renewsAt).toBeUndefined();
  expect(await read()).toMatchObject({ planSource: "cache", plan: snap.plan, accountScope: snap.accountScope });
  now += 301_000;
  expect((await read()).plan).toBeUndefined();
});

tty("discards a conflicting status line and never publishes a free-form tier", async () => {
  expect(await source("conflict")({ fresh: true })).toMatchObject({ error: "account_changed", windows: [] });
  const read = source();
  expect((await read({ fresh: true })).plan).toBe("Google AI Ultra");
  source("untrusted"); // Same binary path and account, but a new, unknown tier.
  const result = await read({ fresh: true });
  expect(result.identitySource).toBe("cli");
  expect(result.plan).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await read()).plan).toBeUndefined();
});

cli.each(["wrong_user", "changed", "revoked", "signed_in"])("withholds stale usage after %s", async mode => {
  const snap = await source(mode)();
  expect(snap).toMatchObject({ error: "account_changed", windows: [], accountScope: null });
  expect(snap.plan).toBeUndefined();
});

cli("does not require a terminal when usage includes an account-bound tier", async () => {
  expect(await source("embedded")()).toMatchObject({ plan: "Google AI Pro", planSource: "cli", identitySource: "cli" });
});

cli("keeps older CLI quota support isolated from account and plan claims", async () => {
  const old = await source("old")({ fresh: true });
  expect(old.identitySource).toBeUndefined();
  expect(existsSync(path.join(home, "checked.login"))).toBe(false);
  const snap = await source("unsupported")({ fresh: true });
  expect(snap.accountScope).toBeNull();
  expect(snap.plan).toBeUndefined();
  expect(snap.identitySource).toBeUndefined();
  expect(snap.windows).toHaveLength(1);
});

tty("preserves matching identity and membership if usage is unavailable", async () => {
  const snap = await source("outage")({ fresh: true });
  expect(snap).toMatchObject({ identitySource: "cli", plan: "Google AI Ultra", planSource: "cli",
    error: "quota_refresh_failed", windows: [], sourceAt: null });
});

cli("regular reads never create an interactive session", async () => {
  const snap = await source()();
  expect(snap.identitySource).toBe("cli");
  expect(snap.plan).toBeUndefined();
  expect(existsSync(path.join(home, "checked.tty"))).toBe(false);
});

tty("keeps the verified plan on an open board, bounded by identity and a hard lifetime", async () => {
  let now = 42;
  const read = source("ok", () => now);
  expect(await read({ fresh: true })).toMatchObject({ plan: "Google AI Ultra", planSource: "cli" });
  rmSync(path.join(home, "checked.tty"));
  for (const minutes of [4, 8, 12, 14]) {
    now = 42 + minutes * 60_000;
    expect(await read()).toMatchObject({ planSource: "cache", plan: "Google AI Ultra" });
  }
  now = 42 + 15 * 60_000;
  expect((await read()).plan).toBeUndefined();
  expect(existsSync(path.join(home, "checked.tty"))).toBe(false);
});

tty("a changed login or reversed clock invalidates the cached Antigravity plan", async () => {
  let now = 500_000;
  const read = source("ok", () => now);
  expect((await read({ fresh: true })).plan).toBeDefined();
  now -= 100;
  expect((await read()).plan).toBeUndefined();
  now += 200;
  expect((await read()).plan).toBeUndefined();
  expect((await read({ fresh: true })).plan).toBeDefined();
  source("changed");
  expect((await read()).plan).toBeUndefined();
  source("ok");
  expect((await read()).plan).toBeUndefined();
});

tty("a missing tier can reuse the same login, but an unknown tier or lost login evicts it", async () => {
  const read = source();
  const login = (await read({ fresh: true })).accountScope;
  source("sparse");
  expect(await read()).toMatchObject({ planSource: "cache", accountScope: login });
  source("unrecognized");
  expect((await read()).plan).toBeUndefined();
  source();
  expect((await read()).plan).toBeUndefined();
  expect((await read({ fresh: true })).plan).toBeDefined();
  source("revoked");
  expect(await read.identifyAccount?.()).toBeNull();
  source();
  expect((await read()).plan).toBeUndefined();
});
