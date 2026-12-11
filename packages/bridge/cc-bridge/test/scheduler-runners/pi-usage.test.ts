import { afterEach, beforeEach, expect, test } from "vitest";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { piSessionDirectory, readPiJournalUsage } from "../../src/scheduler-runners/pi-usage.js";

let root: string;
let cwd: string;
let sessions: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "nac-pi-usage-"));
  cwd = path.join(root, "work");
  sessions = path.join(root, "sessions");
  fs.mkdirSync(cwd);
  fs.mkdirSync(sessions);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const sessionId = "pi-session-a";
const replyUsage = { input: 100, cacheRead: 10, cacheWrite: 0, output: 10, totalTokens: 120 };
const reply = (id: string, usage: object | undefined = replyUsage, responseId = "reply-one") => ({
  type: "message", id, message: { role: "assistant", provider: "fixture", responseId, usage },
});
const compaction = (id: string, usage?: object) => ({ type: "compaction", id, firstKeptEntryId: "same-boundary", usage });
const summary = { input: 20, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 25 };

function writeSession(entries: object[], fileId = sessionId, headerId = fileId, workdir = cwd): void {
  const rows = [{ type: "session", id: headerId, cwd: workdir }, ...entries];
  fs.writeFileSync(path.join(sessions, `2030-01-01T00-00-00_${fileId}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("uses Pi's configured session directory, with environment and project precedence", async () => {
  const agent = path.join(root, "agent");
  fs.mkdirSync(agent);
  const env = { PI_CODING_AGENT_DIR: agent };
  const workKey = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  await expect(piSessionDirectory(env, cwd)).resolves.toBe(path.join(agent, "sessions", `--${workKey}--`));
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ sessionDir: "global-sessions" }));
  await expect(piSessionDirectory(env, cwd)).resolves.toBe(path.join(cwd, "global-sessions"));
  fs.mkdirSync(path.join(cwd, ".pi"));
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: sessions }));
  await expect(piSessionDirectory(env, cwd)).resolves.toBe(sessions);
  await expect(piSessionDirectory({ ...env, PI_CODING_AGENT_SESSION_DIR: "env-sessions" }, cwd))
    .resolves.toBe(path.join(cwd, "env-sessions"));
});

test("counts the assistant response once and adds the native compaction receipt", async () => {
  writeSession([reply("a"), reply("copy"), compaction("b", summary)]);
  writeSession([reply("other-a")], "unrelated-session");
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual({
    usage: { input: 120, cacheRead: 10, cacheWrite: 0, output: 15 }, incomplete: false,
  });
});

test("a complete duplicate replaces the same response's empty placeholder", async () => {
  const placeholder = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 };
  writeSession([reply("initial", placeholder), reply("final"), reply("duplicate")]);
  const { totalTokens: _total, ...usage } = replyUsage;
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual({ usage, incomplete: false });
});

test("sums different replies and compactions even when they keep the same boundary", async () => {
  writeSession([reply("a"), compaction("b", summary), reply("c", replyUsage, "reply-two"), compaction("d", summary)]);
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual({
    usage: { input: 240, cacheRead: 20, cacheWrite: 0, output: 30 }, incomplete: false,
  });
});

test("preserves known replies when a compaction receipt is absent", async () => {
  writeSession([reply("a"), compaction("b")]);
  const { totalTokens: _total, ...usage } = replyUsage;
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual({ usage, incomplete: true });
});

test("requires the session id and working directory to match the journal header", async () => {
  const missing = { usage: null, incomplete: true };
  writeSession([reply("a")], sessionId, "wrong-session");
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual(missing);
  writeSession([reply("a")], sessionId, sessionId, path.join(root, "unrelated-work"));
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual(missing);
  await expect(readPiJournalUsage(sessions, cwd, "../pi-session-a")).resolves.toEqual(missing);
  writeSession([reply("a")]);
  fs.copyFileSync(path.join(sessions, `2030-01-01T00-00-00_${sessionId}.jsonl`), path.join(sessions, `ambiguous_${sessionId}.jsonl`));
  await expect(readPiJournalUsage(sessions, cwd, sessionId)).resolves.toEqual(missing);
});
