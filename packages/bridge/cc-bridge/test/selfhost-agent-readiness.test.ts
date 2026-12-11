import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_ENGINES, resolveCli } from "../src/cli-paths.js";
import { probeEngineEgress, resolveEngineEgress, type EngineEgress } from "../src/engine-egress.js";
import {
  COMPUTER_AGENTS, agentReadiness, checkSignIn, egressPolicyFor, phoneReadiness, probeSelfHostedEgress, writeEgressChoice,
  type ReadinessContext,
} from "../src/selfhost/agent-readiness.js";
import { ACP_PROGRAMS } from "../src/selfhost/acp-sessions.js";
import { SELF_HOSTED_ENGINES } from "../src/selfhost/config.js";

let root: string;
let home: string;
let savedStateDirEnv: string | undefined;
beforeEach(() => {
  savedStateDirEnv = process.env.NEXTING_SELF_HOSTED_STATE_DIR;
  delete process.env.NEXTING_SELF_HOSTED_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-readiness-"));
  home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => {
  if (savedStateDirEnv === undefined) delete process.env.NEXTING_SELF_HOSTED_STATE_DIR;
  else process.env.NEXTING_SELF_HOSTED_STATE_DIR = savedStateDirEnv;
  fs.rmSync(root, { recursive: true, force: true });
});

function program(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return file;
}
const noKeychain = { keychainHas: () => false } satisfies ReadinessContext;

test("every engine the computer offers has one resolver entry and one launch program", () => {
  expect(COMPUTER_AGENTS.map(agent => agent.id)).toEqual([...SELF_HOSTED_ENGINES]);
  for (const agent of COMPUTER_AGENTS) expect(CLI_ENGINES).toContain(agent.cli);
  // ACP bridges launch exactly what the launcher resolved.
  for (const [engine, cli] of Object.entries(ACP_PROGRAMS)) expect(COMPUTER_AGENTS.find(agent => agent.id === engine)?.cli).toBe(cli);
});

test("discovery order is custom path, NEXTING_*_BIN, installer directories, then PATH", () => {
  const onPath = program(path.join(root, "path-bin"), "agy");
  const env = { PATH: path.dirname(onPath) };
  expect(resolveCli("antigravity", { home, env, platform: "darwin", systemBinDirs: [] })).toMatchObject({ source: "automatic", path: onPath });
  const systemBin = program(path.join(root, "system-bin"), "agy");
  expect(resolveCli("antigravity", { home, env, platform: "darwin", systemBinDirs: [path.dirname(systemBin)] }).path).toBe(systemBin);
  const installed = program(path.join(home, ".paradev", "bin"), "agy");
  expect(resolveCli("antigravity", { home, env, platform: "darwin", systemBinDirs: [path.dirname(systemBin)] }).path).toBe(installed);
  const pinned = program(path.join(root, "pinned"), "my-agy");
  expect(resolveCli("antigravity", { home, env: { ...env, NEXTING_ANTIGRAVITY_BIN: pinned }, platform: "darwin", systemBinDirs: [] }))
    .toMatchObject({ source: "environment", path: pinned });
  // Explicit ctx.env isolates state-dir lookups from process.env.NEXTING_SELF_HOSTED_STATE_DIR.
  const hostState = path.join(root, "host-state");
  const hostCli = program(path.join(root, "host-bin"), "host-agy");
  fs.mkdirSync(hostState, { recursive: true });
  fs.writeFileSync(path.join(hostState, "agent-cli-paths.json"), JSON.stringify({
    schemaVersion: 1, revision: "1", engines: { antigravity: { mode: "custom", path: hostCli } },
  }));
  process.env.NEXTING_SELF_HOSTED_STATE_DIR = hostState;
  expect(resolveCli("antigravity", { home, env, platform: "darwin", systemBinDirs: [] }).path).toBe(installed);
  delete process.env.NEXTING_SELF_HOSTED_STATE_DIR;
  // The existing overrides keep their names.
  const claude = program(path.join(root, "pinned"), "claude-wrapper");
  expect(resolveCli("claude", { home, env: { NEXTING_CC_CLAUDE_BIN: claude }, platform: "darwin", systemBinDirs: [] }).path).toBe(claude);
});

test("a dead npm shim is skipped and discovery continues", () => {
  const npm = path.join(home, ".npm-global", "bin");
  fs.mkdirSync(npm, { recursive: true });
  fs.symlinkSync(path.join(root, "removed", "pi-acp.js"), path.join(npm, "pi-acp"));
  const live = program(path.join(root, "path-bin"), "pi-acp");
  expect(resolveCli("pi-acp", { home, env: { PATH: path.dirname(live) }, platform: "darwin", systemBinDirs: [] }).path).toBe(live);
  expect(() => resolveCli("hermes", { home, env: { PATH: "" }, platform: "darwin", systemBinDirs: [] })).toThrow("cli_not_found");
});

test("sign-in comes only from the existence of each Agent's own credential", () => {
  const ctx = (patch: Partial<ReadinessContext> = {}): ReadinessContext => ({ home, env: {}, platform: "darwin", ...noKeychain, ...patch });
  expect(checkSignIn("cc", ctx()).state).toBe("login_required");
  expect(checkSignIn("cc", ctx({ keychainHas: service => service === "Claude Code-credentials" })).state).toBe("signed_in");
  // An unanswerable Keychain (locked, privacy refusal, no tool) is not a missing login.
  expect(checkSignIn("cc", ctx({ keychainHas: () => null })).state).toBe("unknown");
  expect(checkSignIn("cc", ctx({ keychainHas: service => service === "Claude Code" ? null : false })).state).toBe("unknown");
  expect(checkSignIn("cc", ctx({ keychainHas: service => service === "Claude Code" ? true : null })).state).toBe("signed_in");
  expect(checkSignIn("cc", ctx({ env: { ANTHROPIC_API_KEY: "synthetic" } })).state).toBe("signed_in");
  expect(checkSignIn("cc", ctx({ jsonKeys: () => ({ keys: ["env"], envKeys: ["ANTHROPIC_AUTH_TOKEN"] }) })).state).toBe("signed_in");
  expect(checkSignIn("cursor", ctx()).state).toBe("login_required");
  expect(checkSignIn("cursor", ctx({ keychainHas: () => null })).state).toBe("unknown");
  expect(checkSignIn("cursor", ctx({ platform: "linux" })).state).toBe("unknown");
  expect(checkSignIn("codex", ctx()).state).toBe("login_required");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  expect(checkSignIn("codex", ctx()).state).toBe("unknown");
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
  expect(checkSignIn("codex", ctx()).state).toBe("signed_in");
  expect(checkSignIn("grok", ctx()).state).toBe("login_required");
  // No reliable local signal: unknown, never a guess.
  for (const id of ["opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const) expect(checkSignIn(id, ctx()).state).toBe("unknown");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "auth.json"), "{}");
  expect(checkSignIn("pi", ctx()).state).toBe("signed_in");
});

test("readiness puts not-installed first, then a blocked network exit, then sign-in", () => {
  const env = { PATH: path.join(root, "path-bin") };
  expect(agentReadiness("cursor", { home, env, platform: "darwin", systemBinDirs: [], ...noKeychain })).toMatchObject({ state: "not_installed", reason: "cli_not_found" });
  program(path.join(root, "path-bin"), "cursor-agent");
  const blocked = resolveEngineEgress("cursor", {}, { liveAgentEnv: null, shellExport: { kind: "unresolved", reason: "dynamic" } });
  const readiness = agentReadiness("cursor", { home, env, platform: "darwin", systemBinDirs: [], ...noKeychain, egress: () => blocked });
  expect(readiness).toMatchObject({ state: "blocked", reason: "egress_shell_export_dynamic" });
  expect(readiness.detail).toMatch(/^Network exit unknown: /);
  expect(readiness.fix?.join("\n")).toContain("npm run computer -- egress cursor --proxy <proxy URL>");
  expect(readiness.fix?.join("\n")).toContain("npm run computer -- egress cursor --direct");
  const open: EngineEgress = { ok: true, engine: "cursor", category: "direct", source: "direct-default", env: {} };
  expect(agentReadiness("cursor", { home, env, platform: "darwin", systemBinDirs: [], ...noKeychain, egress: () => open }))
    .toMatchObject({ state: "login_required", detail: "Sign in once in Cursor on this computer." });
  expect(agentReadiness("cursor", { home, env, platform: "darwin", systemBinDirs: [], keychainHas: () => true, egress: () => open }))
    .toMatchObject({ state: "ready", signIn: "signed_in" });
  // The phone receives codes only: no program path or sentence.
  expect(phoneReadiness(readiness)).toEqual({ state: "blocked", signIn: "login_required", reason: "egress_shell_export_dynamic" });
});

test("the refusal message names the computer command, never the managed product command", () => {
  const blocked = resolveEngineEgress("cursor", {}, { liveAgentEnv: null, shellExport: { kind: "unresolved", reason: "dynamic" } });
  expect(blocked.ok).toBe(false);
  if (blocked.ok) return;
  expect(blocked.message).not.toMatch(/nexting-cc-bridge/);
  expect(blocked.message).toContain("npm run computer -- egress cursor --proxy <proxy URL>");
  const claude = resolveEngineEgress("claude", {}, { liveAgentEnv: null, agentWrapper: { kind: "unresolved", reason: "dynamic" } });
  expect(!claude.ok && claude.message).toContain("npm run computer -- egress cc --direct");
});

test("an explicit exit is written to that engine's own policy file and read back by the bridge probe", () => {
  const state = path.join(root, "state", "cursor");
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  expect(() => egressPolicyFor({ proxy: "ftp://proxy.invalid" })).toThrow("egress_proxy_protocol_unsupported");
  expect(() => egressPolicyFor({ proxy: "not a url" })).toThrow("egress_proxy_url_invalid");
  const file = writeEgressChoice(state, "cursor", { proxy: "http://127.0.0.1:7890" });
  expect((fs.statSync(file).mode & 0o777)).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ engineEnv: { https_proxy: "http://127.0.0.1:7890", http_proxy: "http://127.0.0.1:7890", all_proxy: "http://127.0.0.1:7890" } });
  const inert = { listProcesses: () => "", readEnvDump: () => "", shellRc: { readFile: () => null, listDir: () => [], loginShell: null }, home } as never;
  const probed = probeSelfHostedEgress("cursor", state, engine => probeEngineEgress(engine, {}, inert));
  expect(probed).toMatchObject({ ok: true, source: "engine-env", category: "proxied" });
  // The managed product's ~/.nexting policy is never consulted.
  expect(process.env.NEXTING_SELF_HOSTED_STATE_DIR).toBeUndefined();
  writeEgressChoice(state, "cursor", { direct: true });
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ engineEgress: "direct" });
  expect(probeSelfHostedEgress("cursor", state, engine => probeEngineEgress(engine, {}, inert))).toMatchObject({ ok: true, source: "direct-confirmed" });
  writeEgressChoice(state, "cursor", { clear: true });
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({});
});
