import path from "node:path";
import { describe, expect, it } from "vitest";
import { codexProjectionIndexDir, parseCodexTranscript } from "../src/codex-transcript.js";
import { projectCodexItem } from "../src/engine/codex-item-projection.js";

const line = (payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "response_item", payload });

describe("Codex item projection", () => {
  it.each([
    ["the script given to a shell", ["/bin/zsh", "-lc", "git status && ls"], "git status && ls"],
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

  it("keeps encrypted traffic between agents out of the transcript", () => {
    expect(parseCodexTranscript([line({
      type: "agent_message", author: "/root", recipient: "/root/child",
      content: [
        { type: "input_text", text: "Message Type: NEW_TASK" },
        { type: "encrypted_content", encrypted_content: "synthetic" },
      ],
    })])).toEqual([]);
  });

  it("rebuilds cached transcripts written before these rows changed", () => {
    expect(path.basename(codexProjectionIndexDir())).toMatch(/-command-argv-1$/);
  });
});
