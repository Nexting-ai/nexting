import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codexProjectionIndexDir, countCodexTranscriptEntries, parseCodexTranscript, readCodexTranscriptWindow,
} from "../src/codex-transcript.js";
import { projectCodexItem } from "../src/engine/codex-item-projection.js";
import { buildTranscriptIndex } from "../src/transcript-window-core.js";

afterEach(() => { vi.unstubAllEnvs(); });

const line = (payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "response_item", payload });

describe("Codex item projection", () => {
  it.each([
    ["the script given to a shell", ["/bin/zsh", "-lc", "git status && ls"], "git status && ls"],
    ["the script after separate shell flags", ["bash", "-l", "-c", "ls"], "ls"],
    ["the script given to PowerShell", ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-Command", "Get-ChildItem"], "Get-ChildItem"],
    ["the script given to cmd", ["cmd.exe", "/c", "dir"], "dir"],
    ["another program's own -c", ["git", "-c", "core.hooksPath=/dev/null", "push", "--force"], "git -c core.hooksPath=/dev/null push --force"],
    ["a count flag", ["rg", "-c", "TODO", "src"], "rg -c TODO src"],
    ["a check flag before the last word", ["sort", "-c", "names.txt"], "sort -c names.txt"],
    ["a script file with its own -c", ["bash", "run.sh", "-c", "config.yml"], "bash run.sh -c config.yml"],
    ["values passed after the script", ["bash", "-c", "rm \"$1\"", "_", "/srv/data"], "bash -c 'rm \"$1\"' _ /srv/data"],
    ["an empty command", [], ""],
    ["quoted argv without a shell", ["rg", "-n", "two words"], "rg -n 'two words'"],
    ["an embedded quote", ["echo", "it's"], "echo 'it'\\''s'"],
    ["plain text", "pwd", "pwd"],
    ["nothing for an unknown shape", { secret: true }, ""],
  ])("shows %s", (_name, command, expected) => {
    const [entry] = projectCodexItem({
      type: "CommandExecution", id: "exec-1", command, status: "completed", aggregated_output: "", exit_code: 0,
    });
    expect(JSON.parse(entry!.inputJson!).command).toBe(expected);
  });

  const between = (content: object[]) => line({ type: "agent_message", author: "/root/child", recipient: "/root", content });
  const encrypted = between([
    { type: "input_text", text: "Message Type: NEW_TASK" },
    { type: "encrypted_content", encrypted_content: "synthetic" },
  ]);

  it("hides messages between agents only when they are encrypted", () => {
    expect(parseCodexTranscript([encrypted])).toEqual([]);
    const [report, ...rest] = parseCodexTranscript([between([{ type: "output_text", text: "Two tests fail." }])]);
    expect(rest).toEqual([]);
    expect(JSON.parse(report!.inputJson!)).toMatchObject({ text: "Two tests fail." });
  });

  it("rebuilds an index saved before these rows changed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-index-"));
    vi.stubEnv("NEXTING_TRANSCRIPT_INDEX_DIR", path.join(root, "index"));
    try {
      const sessionId = "10000000-0000-4000-8000-000000000002";
      const file = path.join(root, `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`);
      fs.writeFileSync(file, [
        line({ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }),
        encrypted,
      ].join("\n") + "\n");
      // The previous version counted the hidden line as a row.
      const previous = codexProjectionIndexDir().replace("-command-argv-1", "");
      expect(previous).not.toBe(codexProjectionIndexDir());
      const saved = await buildTranscriptIndex(file, new Map(), () => [{ kind: "user" }], previous);
      expect(saved.entries).toHaveLength(2);
      expect(fs.readdirSync(previous)).toHaveLength(1);

      const page = await readCodexTranscriptWindow(sessionId, {}, root);
      expect({ rows: page.entries.map(entry => entry.text), total: page.total }).toEqual({ rows: ["hello"], total: 1 });
      expect((await countCodexTranscriptEntries(file)).entryCount).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
