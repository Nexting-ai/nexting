import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureClaudeWorkspaceTrusted } from "../src/claude-trust.js";
import { createClaudeAdapter } from "../src/engine/claude-adapter.js";
import { claudeSessionsActiveElsewhere, liveClaudeSessionPids, refuseSelfhostClaudeMutation } from "../src/claude-execution-policy.js";

// The adapter resolves the installed CLI; CI machines have none.
vi.mock("../src/cli-paths.js", async original => ({
  ...await original<typeof import("../src/cli-paths.js")>(),
  resolveCliForLaunch: () => "/synthetic/claude",
}));

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.each([false, true])("selfhost never writes native Claude trust, including a config override: %s", override => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-trust-")); roots.push(home);
  const configDir = override ? path.join(home, "provider-config") : home;
  fs.mkdirSync(configDir, { recursive: true });
  const config = path.join(configDir, ".claude.json");
  const before = '{"projects":{},"mcpServers":{"unrelated":{"type":"http","url":"https://fixture.invalid"}}}';
  fs.writeFileSync(config, before, { mode: 0o600 });
  const env = { NEXTING_SELF_HOSTED_STATE_DIR: path.join(home, "state"), ...(override ? { CLAUDE_CONFIG_DIR: configDir } : {}) };
  expect(ensureClaudeWorkspaceTrusted(path.join(home, "project"), { home, env })).toBe(false);
  expect(fs.readFileSync(config, "utf8")).toBe(before);
});

it("an injected empty environment cannot erase the active selfhost trust boundary", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-overlay-")); roots.push(home);
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(home, "state"));
  expect(ensureClaudeWorkspaceTrusted(path.join(home, "project"), { home, env: {} })).toBe(false);
  expect(fs.existsSync(path.join(home, ".claude.json"))).toBe(false);
});

it.each([undefined, "native-existing-session"])("selfhost runs the user's own Claude with its own provider launch: %s", resume => {
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(os.tmpdir(), "selfhost-claude-execution-fixture"));
  const providerLaunch = vi.fn(() => ({ extraEnv: {}, settingsArgs: [] as string[], source: "none" }));
  const adapter = createClaudeAdapter({ providerLaunch });
  const command = adapter.command(resume);
  expect(command.bin).toBe("/synthetic/claude");
  expect(providerLaunch).toHaveBeenCalledWith(resume);
  expect(command.args).toContain("--print");
  if (resume) expect(command.args).toEqual(expect.arrayContaining(["--resume", resume]));
});

const selfhostEnv = { NEXTING_SELF_HOSTED_STATE_DIR: path.join(os.tmpdir(), "synthetic-private-state") };
const frame = (type: string, extra: Record<string, unknown> = {}) => ({ type, sessionId: "session", requestId: "request",
  termId: "term", controlRequestId: "control", responseId: "response", expectedTurnId: "turn", ...extra });

it.each(["cc_attach", "cc_send", "cc_answer", "cc_deny", "cc_set_model", "cc_interrupt", "cc_term_start"])(
  "refuses %s on a session another local process is running, before dispatch", type => {
  const send = vi.fn();
  expect(refuseSelfhostClaudeMutation(frame(type), send, { env: selfhostEnv, activeElsewhere: () => new Set(["session"]) })).toBe(true);
  expect(send.mock.calls.some(([sent]) => sent.kind === "result_error" && sent.payload.errors[0].includes("其他地方运行"))).toBe(true);
  const receipt = send.mock.calls.map(([sent]) => sent).find(sent => sent.kind !== "result_error");
  if (type === "cc_send") expect(receipt.payload).toMatchObject({ requestId: "request", ok: false, error: "cc_session_active_elsewhere", safeToRetry: false });
  if (type === "cc_answer" || type === "cc_deny") expect(receipt.payload).toMatchObject({ controlRequestId: "control", ok: false, status: "rejected" });
  if (type === "cc_interrupt") expect(receipt.payload).toMatchObject({ requestId: "request", ok: false, state: "unknown" });
  if (type === "cc_term_start") expect(receipt).toEqual({ type: "cc_term_bye", termId: "term" });
});

it("lets selfhost control sessions no other process runs, and new conversations", () => {
  const send = vi.fn();
  const busy = () => new Set(["session"]);
  expect(refuseSelfhostClaudeMutation(frame("cc_send"), send, { env: selfhostEnv, activeElsewhere: () => new Set() })).toBe(false);
  expect(refuseSelfhostClaudeMutation(frame("cc_send", { sessionId: "other" }), send, { env: selfhostEnv, activeElsewhere: busy })).toBe(false);
  // New conversations never collide with an existing native owner.
  expect(refuseSelfhostClaudeMutation(frame("cc_term_start", { announceAsNew: true }), send, { env: selfhostEnv, activeElsewhere: busy })).toBe(false);
  expect(refuseSelfhostClaudeMutation(frame("cc_create_turn", { provisionalSessionId: "new" }), send, { env: selfhostEnv, activeElsewhere: busy })).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it.each(["cc_get_transcript", "cc_get_subagent_transcript", "cc_get_file_preview", "cc_term_refresh", "cc_refresh", "cc_term_input", "cc_term_resize"])("keeps %s on its own route", type => {
  const send = vi.fn();
  expect(refuseSelfhostClaudeMutation(frame(type), send, { env: selfhostEnv, activeElsewhere: () => new Set(["session"]) })).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("does not change the official profile's mutation route", () => {
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
  const send = vi.fn();
  const activeElsewhere = vi.fn(() => new Set(["session"]));
  expect(refuseSelfhostClaudeMutation(frame("cc_term_start"), send, { env: {}, activeElsewhere })).toBe(false);
  expect(activeElsewhere).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("counts every live holder kind, including --print runners", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-live-")); roots.push(dir);
  fs.writeFileSync(path.join(dir, "1.json"), JSON.stringify({ pid: 101, sessionId: "target", kind: "print" }));
  fs.writeFileSync(path.join(dir, "2.json"), JSON.stringify({ pid: 102, sessionId: "other", kind: "interactive" }));
  fs.writeFileSync(path.join(dir, "3.json"), JSON.stringify({ pid: 103, sessionId: "target" }));
  fs.writeFileSync(path.join(dir, "4.json"), "{partial");
  expect(liveClaudeSessionPids("target", { sessionsDir: dir, isPidAlive: pid => pid !== 103 })).toEqual([101]);
  expect(liveClaudeSessionPids("missing", { sessionsDir: dir, isPidAlive: () => true })).toEqual([]);
});

it("a session is elsewhere unless every holder descends from this bridge", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-owner-")); roots.push(dir);
  // 500 = this bridge; 501 = its pty shell; 502 = its claude; 900 = a user terminal claude.
  const parents = new Map([[501, 500], [502, 501], [900, 899], [899, 1]]);
  const parentOf = (pid: number) => parents.get(pid) ?? null;
  fs.writeFileSync(path.join(dir, "ours.json"), JSON.stringify({ pid: 502, sessionId: "ours" }));
  fs.writeFileSync(path.join(dir, "shared-ours.json"), JSON.stringify({ pid: 502, sessionId: "shared" }));
  fs.writeFileSync(path.join(dir, "shared-user.json"), JSON.stringify({ pid: 900, sessionId: "shared", kind: "interactive" }));
  fs.writeFileSync(path.join(dir, "official.json"), JSON.stringify({ pid: 900, sessionId: "official-print", kind: "print" }));
  const elsewhere = claudeSessionsActiveElsewhere({ sessionsDir: dir, isPidAlive: () => true, parentOf, selfPid: 500 });
  expect([...elsewhere].sort()).toEqual(["official-print", "shared"]);
  // Nothing live: the process table is never read.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-empty-")); roots.push(empty);
  const untouched = vi.fn(() => null);
  expect(claudeSessionsActiveElsewhere({ sessionsDir: empty, parentOf: untouched, selfPid: 500 }).size).toBe(0);
  expect(untouched).not.toHaveBeenCalled();
});

it("checks both the native Claude config directory and the default directory for external holders", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-claude-profiles-")); roots.push(home);
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(home, "bridge"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, "provider"));
  const defaultDir = path.join(home, ".claude", "sessions");
  const providerDir = path.join(home, "provider", "sessions");
  for (const [dir, id] of [[defaultDir, "default-session"], [providerDir, "provider-session"]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ sessionId: id, pid: 900 }));
  }
  const probe = { isPidAlive: () => true, parentOf: () => null, selfPid: 500 };
  expect(claudeSessionsActiveElsewhere(probe)).toEqual(new Set(["default-session", "provider-session"]));
  expect(claudeSessionsActiveElsewhere({ ...probe, sessionsDir: defaultDir })).toEqual(new Set(["default-session"]));
});
