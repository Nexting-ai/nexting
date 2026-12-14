import { expect, test } from "vitest";
import { findLiveAgentEgress, resolveEngineEgress } from "../src/engine-egress.js";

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
