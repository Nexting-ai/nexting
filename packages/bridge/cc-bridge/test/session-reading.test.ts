import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanCursorUserText, discoverCursorDesktopTranscripts } from "../src/cursor/cursor-desktop-transcript.js";
import { harnessesToAdopt, harnessRecordsForSession, loadLiveHarnessSessions, pidIsGone } from "../src/harness-sessions.js";
import { createTranscriptProjector, parseTranscript, summarize } from "../src/transcript.js";

const roots: string[] = [];
function folder(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "session-reading-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("Claude Code compaction", () => {
  const summary = "This session is being continued from a previous conversation that ran out of context.";
  const row = (content: unknown) => JSON.stringify({ type: "user", isCompactSummary: true,
    timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content } });

  it("never shows, counts or titles the summary as the person's message", () => {
    const rows = [row(summary), row([{ type: "text", text: summary }])];
    expect(parseTranscript(rows).filter(entry => entry.kind === "user_text")).toEqual([]);
    expect(summarize(rows)).toMatchObject({ title: null, totalMessages: 0, recentMessages: [] });
  });

  it("caps long text for a page and keeps all of it for a full local history", () => {
    const text = "x".repeat(200_000);
    const line = JSON.stringify({ type: "user", message: { role: "user", content: text } });
    const length = (full: boolean) => createTranscriptProjector(full).projectLine(line)
      .map(entry => "text" in entry ? entry.text?.length ?? 0 : 0).reduce((a, b) => a + b, 0);
    expect(length(false)).toBeLessThan(text.length);
    expect(length(true)).toBe(text.length);
  });
});

describe("Claude Code session records", () => {
  const write = (dir: string, pid: number, extra: object) => fs.writeFileSync(path.join(dir, `${pid}.json`),
    JSON.stringify({ pid, sessionId: `synthetic-${pid}`, cwd: "/synthetic/project", kind: "interactive", ...extra }));

  it("leaves program-driven runs out of the terminals it adopts", () => {
    const dir = folder();
    write(dir, 101, { entrypoint: "cli", status: "busy", statusUpdatedAt: 5 });
    write(dir, 102, { entrypoint: "sdk-cli" });
    write(dir, 103, {});
    const live = loadLiveHarnessSessions(dir, () => true);
    expect(live.find(record => record.pid === 101)).toMatchObject({ entrypoint: "cli", status: "busy", statusUpdatedAt: 5 });
    expect(harnessesToAdopt(live, new Set()).map(record => record.pid).sort()).toEqual([101, 103]);
  });

  it("finds the record of a process that was killed", () => {
    const dir = folder();
    write(dir, 2_147_483_646, {});
    expect(loadLiveHarnessSessions(dir, pid => !pidIsGone(pid))).toEqual([]);
    expect(harnessRecordsForSession(dir, "synthetic-2147483646")).toHaveLength(1);
    expect(pidIsGone(2_147_483_646)).toBe(true);
    expect(pidIsGone(process.pid)).toBe(false);
  });
});

describe("Cursor Desktop transcripts", () => {
  it("keeps the prompt layout only when a local reader asks for it", () => {
    const input = "<timestamp>hidden</timestamp>\n<user_query>first\r\n  second\tline\u0007\nthird</user_query>";
    expect(cleanCursorUserText(input)).toBe("first second line third");
    expect(cleanCursorUserText(input, true)).toBe("first\n  second\tline \nthird");
    expect(cleanCursorUserText("<git_status>\nprivate\n</git_status>", true)).toBe("");
  });

  it("skips other conversations by folder name before it opens a file", async () => {
    const root = folder();
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    for (const id of ids) {
      const dir = path.join(root, "synthetic-project", "agent-transcripts", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.jsonl`),
        JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "synthetic" }] } }) + "\n", { mode: 0o600 });
    }
    const all = await discoverCursorDesktopTranscripts({ projectsRoot: root });
    expect(all.map(entry => entry.nativeThreadId).sort()).toEqual(ids);
    const one = await discoverCursorDesktopTranscripts({ projectsRoot: root, matchesThread: id => id === ids[1] });
    expect(one.map(entry => entry.nativeThreadId)).toEqual([ids[1]]);
  });
});
