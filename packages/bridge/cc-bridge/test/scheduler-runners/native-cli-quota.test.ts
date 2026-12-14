import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAntigravityQuotaSource, createKimiQuotaSource } from "../../src/scheduler-runners/native-cli-quota.js";
import { prepareEngineLaunch } from "../../src/scheduler-runners/cli-runner.js";
import { createLocalQuotaSources } from "../../src/scheduler-runners/quota-readers.js";

let home: string;
const requestVendor = vi.fn(async () => { throw new Error("unexpected vendor call"); });
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "quota-native-"));
  requestVendor.mockClear();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function fixture(program: string) {
  const bin = path.join(home, "local-cli");
  writeFileSync(bin, "#!" + process.execPath + "\n" + program, { mode: 0o700 });
  return bin;
}

function options(env: NodeJS.ProcessEnv = {}) {
  return { home, cwd: home, env, requestVendor, now: () => 1797120000000,
    probeEgressImpl: () => ({ engine: "kimi" as const, ok: false as const, category: "unknown" as const,
      code: "engine_egress_unknown" as const, evidence: "live-agent" as const, reason: "unreadable" as const, message: "" }) };
}

const proxy = "http://127.0.0.1:18181";

function kimi(mode = "ok") {
  const profile = path.join(home, "profile");
  mkdirSync(path.join(profile, "credentials"), { recursive: true });
  const file = path.join(profile, "credentials", "kimi-code.json");
  writeFileSync(file, JSON.stringify({ access_token: "before" }));
  const bin = fixture(`
    const fs = require("node:fs"), http = require("node:http");
    const mode = ${JSON.stringify(mode)};
    if (process.argv.slice(2).join(" ") !== "web --port 0 --json") process.exit(2);
    if (mode !== "direct" && (process.env.HTTPS_PROXY !== "${proxy}" || process.env.https_proxy !== "${proxy}" ||
        process.env.NO_PROXY || process.env.NEXTING_KIMI_USAGE_PROXY || process.env.OPENAI_API_KEY)) process.exit(3);
    if (mode === "direct" && (process.env.HTTPS_PROXY || process.env.NO_PROXY)) process.exit(4);
    fs.writeFileSync("pid", String(process.pid));
    let seen = 0;
    const server = http.createServer((req, res) => {
      if (req.method !== "GET" || req.headers.authorization !== "Bearer local-only") process.exit(4);
      const route = req.url;
      fs.appendFileSync("routes", route + "\\n");
      let data;
      if (route === "/api/v1/oauth/userinfo") {
        seen++;
        const file = require("node:path").join(process.env.KIMI_CODE_HOME, "credentials", "kimi-code.json");
        if (seen === 1 || mode === "switched") fs.writeFileSync(file, JSON.stringify({access_token: "after-" + seen}));
        data = {kind: "ok", userInfo: {
          userId: mode === "anonymous" ? "" : mode === "different" && seen === 2 ? "B" : "A",
          userLevelName: mode === "unknown" ? "private@example.test" : "Moderato", email: "private@example.test"
        }};
      } else if (route === "/api/v1/oauth/usage") {
        if (mode === "throttled") {
          res.end(JSON.stringify({code:0, data:{kind:"error", status:429, message:"private"}})); return;
        }
        if (mode === "redirect") {
          res.writeHead(302, { Location: "/untrusted" }); res.end(); return;
        }
        data = {kind: "ok", userId: mode === "mismatch" ? "B" : undefined, quota: {usages: {
          limit5h: {usedRatio: 0.35, resetAt: "2030-01-01T00:00:00Z"}, limit7d: {usedRatio: 1.2},
          monthTotal: {usedRatio: 0.5}, monthCode: {usedRatio: 0}
        }}};
      } else process.exit(5);
      res.end(JSON.stringify({code:0, data}));
    });
    server.listen(0, "127.0.0.1", () => {
      const origin = "http://127.0.0.1:" + server.address().port;
      console.log(JSON.stringify({origin: mode === "remote" ? origin + "@example.test" : origin, token: "local-only"}));
    });
  `);
  return options({ NEXTING_KIMI_BIN: bin, KIMI_CODE_HOME: "profile", OPENAI_API_KEY: "private",
    NEXTING_KIMI_USAGE_PROXY: proxy, NO_PROXY: "*", HTTPS_PROXY: "http://old.invalid" });
}

function expectReaped() {
  const pid = Number(readFileSync(path.join(home, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
}

// Executable fixtures use a POSIX shebang. They never resolve an installed CLI.
const cli = test.skipIf(process.platform === "win32");

cli("Kimi lets the CLI renew its login, reads the selected profile and reaps the local server", async () => {
  const deps = kimi();
  const source = createKimiQuotaSource(deps);
  expect(source.displayOnly).toBe(true);
  const old = await source.identifyAccount!();
  const snap = await source();
  expect(snap).toMatchObject({
    plan: "Moderato", planSource: "account", identitySource: "provider", usageSource: "cli", sourceMode: "subscription",
    windows: [
      { id: "five_hour", usedPercent: 35, resetsAt: Date.parse("2030-01-01T00:00:00Z") },
      { id: "month_total", usedPercent: 50 },
    ],
  });
  expect(snap.accountScope).not.toBe(old);
  expect(snap.windows.every(window => window.displayOnly)).toBe(true);
  expect(prepareEngineLaunch("kimi", { ...deps, cliContext: deps })).toMatchObject({ ok: false });
  expect(snap.accountScope).toBe(await source.identifyAccount!());
  expect(JSON.stringify(snap)).not.toMatch(/local-only|after-|private/);
  expect(deps.env.HTTPS_PROXY).toBe("http://old.invalid");
  expect(readFileSync(path.join(home, "routes"), "utf8").trim().split("\n")).toEqual([
    "/api/v1/oauth/userinfo", "/api/v1/oauth/usage", "/api/v1/oauth/userinfo",
  ]);
  expect(requestVendor).not.toHaveBeenCalled();
  expectReaped();
});

cli("a normal Kimi login uses the resolved route and remains eligible for scheduling", async () => {
  const deps = kimi("direct");
  delete deps.env.NEXTING_KIMI_USAGE_PROXY;
  const sources = createLocalQuotaSources({ ...deps, probeEgressImpl: engine => ({
    ok: true, engine, category: "direct", source: "direct-confirmed", env: {},
  }) });
  expect(sources.kimi.displayOnly).toBeUndefined();
  const snap = await sources.kimi();
  expect(snap.plan).toBe("Moderato");
  expect(snap.windows).toHaveLength(2);
  expect(snap.windows.some(window => window.displayOnly)).toBe(false);
  expectReaped();
});

cli.each(["different", "switched", "mismatch", "anonymous", "remote", "redirect", "throttled"])("Kimi refuses %s without exposing a plan or a token", async mode => {
  const source = createKimiQuotaSource(kimi(mode));
  const snapshot = await source();
  expect(snapshot.error).toBeTruthy();
  expect(snapshot.windows).toEqual([]);
  expect(snapshot.plan).toBeUndefined();
  expect(JSON.stringify(snapshot)).not.toMatch(/local-only|after-|private/);
  expect(requestVendor).not.toHaveBeenCalled();
  if (mode === "throttled") {
    expect(snapshot.identitySource).toBeUndefined();
    expect(snapshot.error).toBe("http_429");
    expect(snapshot.accountScope).toBe(await source.identifyAccount!());
  }
  if (mode === "remote") expect(existsSync(path.join(home, "routes"))).toBe(false);
  if (mode === "redirect") expect(readFileSync(path.join(home, "routes"), "utf8")).not.toContain("untrusted");
  expectReaped();
});

cli("does not pass arbitrary profile text through as a plan", async () => {
  const snapshot = await createKimiQuotaSource(kimi("unknown"))();
  expect(snapshot.windows.length).toBe(2);
  expect(snapshot.plan).toBeUndefined();
  expectReaped();
});

cli("an unreadable live process requires a literal local proxy, and a conflict stays blocked", async () => {
  const deps = kimi();
  for (const address of [undefined, "http://localhost:8080", "http://127.0.0.1:65536", proxy + "/path",
    "http://user@127.0.0.1:3128", "https://127.0.0.1:3128", "http://127.0.0.1:0"]) {
    const source = createKimiQuotaSource({ ...deps, env: { ...deps.env, NEXTING_KIMI_USAGE_PROXY: address } });
    expect(await source()).toMatchObject({ windows: [], error: "egress_unresolved" });
  }
  const conflict = createKimiQuotaSource({ ...deps, probeEgressImpl: () => ({ ...deps.probeEgressImpl(), reason: "conflict" }) });
  expect(await conflict()).toMatchObject({ windows: [], error: "egress_unresolved" });
  const resolved = createKimiQuotaSource({ ...deps, probeEgressImpl: () => ({
    ok: true, engine: "kimi", source: "live-agent", category: "proxied", env: { HTTPS_PROXY: proxy + "0" },
  }) });
  expect(await resolved()).toMatchObject({ windows: [], error: "egress_unresolved" });
  expect(existsSync(path.join(home, "pid"))).toBe(false);
  expect(requestVendor).not.toHaveBeenCalled();
});

test("a query-only proxy cannot authorize the API key path", async () => {
  const reader = createKimiQuotaSource(options({ KIMI_CODE_API_KEY: "saved", NEXTING_KIMI_USAGE_PROXY: proxy }));
  expect(await reader()).toMatchObject({ windows: [], error: "egress_unresolved" });
  expect(requestVendor).not.toHaveBeenCalled();
});

cli("Antigravity shows each group's remaining allowance only in the current session", async () => {
  const payload = { status: "SUCCESS", command: { name: "usage", data: { plan: "Pro", groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.625, reset_time: "2030-02-01T00:00:00Z" },
      { id: "unexpected", window: "weekly", remaining_fraction: -1 },
      { id: "disabled", window: "5h", remaining_fraction: 1, disabled: true },
    ] },
    { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0 }] },
  ] } } };
  const bin = fixture(`
    if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(2);
    console.log(JSON.stringify(${JSON.stringify(payload)}));
  `);
  const source = createAntigravityQuotaSource(options({ NEXTING_ANTIGRAVITY_BIN: bin }));
  expect(source.sessionOnly).toBe(true);
  expect(source.displayOnly).toBe(true);
  const snap = await source();
  expect(snap.plan).toBeUndefined();
  expect(snap).toMatchObject({ engine: "antigravity", accountScope: null, usageSource: "cli", windows: [
    { id: "gemini-5h", lengthMinutes: 300, usedPercent: 0, resetsAt: null, displayOnly: true },
    { id: "gemini-weekly", lengthMinutes: 10080, usedPercent: 37.5, resetsAt: Date.parse("2030-02-01T00:00:00Z") },
    { id: "3p-weekly", lengthMinutes: 10080, usedPercent: 100 },
  ] });
});

cli.each(["process.exit(1)", "console.log('private')", "console.log('x'.repeat(300000))"])(
  "Antigravity rejects failed or invalid output", async program => {
    const source = createAntigravityQuotaSource(options({ NEXTING_ANTIGRAVITY_BIN: fixture(program) }));
    expect(await source()).toMatchObject({ windows: [], sourceAt: null, error: "quota_refresh_failed" });
  },
);
