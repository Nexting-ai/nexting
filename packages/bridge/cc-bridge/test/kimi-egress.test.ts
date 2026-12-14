import { expect, test } from "vitest";
import { prepareEngineLaunch } from "../src/scheduler-runners/cli-runner.js";
import { dispatchEgress, findLiveAgentEgress, resolveEngineEgress, type EngineEgressEvidence } from "../src/engine-egress.js";

const proxy = "http://localhost:8123";
const other = "http://localhost:8124";

function probe(rows: string[], dumps: Record<number, string>) {
  return findLiveAgentEgress("kimi", {
    platform: "darwin",
    listProcesses: () => rows.join("\n"),
    readEnvDump: pid => dumps[pid] ?? "",
  });
}

test.each(["kimi-code", "/opt/tools/kimi-code --acp", "/opt/tools/kimi", "python3 /opt/tools/kimi", "node /opt/node_modules/@moonshot-ai/kimi-code/cli.js"])(
  "recognizes the native Kimi executable or interpreter entry point: %s", command => {
    expect(probe([`811201 1 ${command}`], { 811201: `${command} HTTPS_PROXY=${proxy}` }))
      .toEqual({ kind: "resolved", env: { HTTPS_PROXY: proxy } });
  },
);

test("an unrelated argument, command prefix, bridge child or marked process is never live Kimi evidence", () => {
  const rows = [
    "811201 1 cat /tmp/kimi-code",
    "811202 1 /bin/kimi-code-worker",
    "811203 1 /opt/desktop-bridge/dist/main.js",
    "811204 811203 /bin/kimi-code --acp",
    "811205 1 kimi-code",
    "811206 1 cat /tmp/kimi",
    "811207 1 cat /tmp/@moonshot-ai/kimi-code/index.js",
  ];
  const dumps = Object.fromEntries(rows.map((row, i) => [811201 + i, `${row} HTTPS_PROXY=${proxy}`]));
  dumps[811205] += " NEXTING_ENGINE_EGRESS=proxied";
  expect(probe(rows, dumps)).toEqual({ kind: "none" });
});

test("disagreeing Kimi generations fail closed instead of following a shell default", () => {
  const evidence = probe(["811201 1 kimi", "811202 1 kimi-code --acp"], {
    811201: `kimi HTTPS_PROXY=${proxy}`,
    811202: `kimi-code --acp HTTPS_PROXY=${other}`,
  });
  expect(evidence).toEqual({ kind: "conflict" });
  expect(resolveEngineEgress("kimi", {}, {
    liveAgentConflict: evidence.kind === "conflict", liveAgentEnv: null,
    shellExport: { kind: "resolved", env: { HTTPS_PROXY: proxy } },
  })).toMatchObject({ ok: false, evidence: "live-agent", reason: "conflict" });
});

test("a native process title without a readable environment does not authorize a direct exit", () => {
  const command = "kimi-code --message HTTPS_PROXY=untrusted";
  const evidence = probe([`811201 1 ${command}`], { 811201: command });
  expect(evidence).toEqual({ kind: "unreadable" });
  expect(probe(["811201 1 kimi-code"], { 811201: `some-other-process HTTPS_PROXY=${proxy}` }))
    .toEqual({ kind: "unreadable" });
  expect(resolveEngineEgress("kimi", {}, {
    liveAgentUnreadable: evidence.kind === "unreadable", liveAgentEnv: null,
  })).toMatchObject({ ok: false, evidence: "live-agent", reason: "unreadable" });
  expect(probe([`811201 1 ${command}`], { 811201: `${command} HOME=/home/user` }))
    .toEqual({ kind: "resolved", env: {} });
});

test("unreadable Kimi instances never hide a second exit from an explicit pin", () => {
  const rows = ["811201 1 kimi", "811202 1 kimi-code"];
  const dumps = { 811201: "kimi", 811202: "kimi-code HTTPS_PROXY=" + proxy };
  for (const order of [rows, [...rows].reverse()]) expect(probe(order, dumps)).toEqual({ kind: "conflict" });
});

const pin = "http://127.0.0.1:8123";
const unreadable = resolveEngineEgress("kimi", {}, { liveAgentEnv: null, liveAgentUnreadable: true });

test("a Kimi usage pin cannot launch a step, and an independent dispatch pin stays scoped to Kimi", () => {
  const launch = (env: NodeJS.ProcessEnv) => prepareEngineLaunch("kimi", {
    env, probeEgressImpl: () => unreadable,
    resolveCliImpl: engine => ({ engine, selection: { mode: "auto" }, source: "automatic", path: "/opt/fake/kimi" }),
  });
  expect(launch({ NEXTING_KIMI_USAGE_PROXY: pin }).ok).toBe(false);
  const env = { NEXTING_KIMI_DISPATCH_PROXY: pin, NEXTING_KIMI_USAGE_PROXY: pin, NO_PROXY: "*" };
  const result = launch(env);
  expect(result).toMatchObject({ ok: true, env: {
    HTTPS_PROXY: pin, HTTP_PROXY: pin, ALL_PROXY: pin, https_proxy: pin, http_proxy: pin, all_proxy: pin,
    NEXTING_ENGINE_EGRESS: "proxied", NODE_USE_ENV_PROXY: "1",
  } });
  if (result.ok) {
    expect(result.env.NO_PROXY).toBeUndefined();
    expect(result.env.NEXTING_KIMI_DISPATCH_PROXY).toBeUndefined();
  }
  const pi = resolveEngineEgress("pi", {}, { liveAgentEnv: null, liveAgentUnreadable: true });
  expect(dispatchEgress(pi, env)).toBe(pi);
  expect(launch({ ...env, NEXTING_KIMI_USAGE_PROXY: other }).ok).toBe(false);
});

test.each(["", "localhost:81", "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:8011/", "http://proxy.test:80", "http://user@127.0.0.1:80"])(
  "invalid Kimi dispatch origin %s blocks the launch", value => {
    expect(dispatchEgress(unreadable, { NEXTING_KIMI_DISPATCH_PROXY: value }).ok).toBe(false);
  },
);

test("pinned Kimi dispatch refuses observed disagreement, direct runs and unresolved shell exports", () => {
  const env = { NEXTING_KIMI_DISPATCH_PROXY: pin };
  const check = (evidence: EngineEgressEvidence) => dispatchEgress(resolveEngineEgress("kimi", {}, evidence), env);
  expect(check({ liveAgentEnv: {} }).ok).toBe(false);
  expect(check({ liveAgentEnv: { HTTPS_PROXY: pin, http_proxy: other } }).ok).toBe(false);
  expect(check({ liveAgentEnv: null, liveAgentConflict: true }).ok).toBe(false);
  expect(check({ liveAgentEnv: null, shellExport: { kind: "unresolved", reason: "dynamic" } }).ok).toBe(false);
  const match = check({ liveAgentEnv: { HTTPS_PROXY: pin, NO_PROXY: "*" } });
  expect(match.ok).toBe(true);
  if (match.ok) expect(match.env.NO_PROXY).toBeUndefined();
});
