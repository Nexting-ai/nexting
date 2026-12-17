import { describe, expect, it } from "vitest";
import { workDetail } from "../src/views.js";

const NOW = 1_780_000_000_000;

describe("workDetail view formatting", () => {
  it("keeps single-step owner result concise and unchanged", () => {
    const detail = workDetail({
      id: "w1",
      title: "Fix bug",
      text: "Fix bug",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Fix bug", kind: "code", status: "done", engine: "codex", out: "Fixed null check in foo.ts", changed: ["src/foo.ts"] },
        { id: "s2", act: "Independent review", kind: "review", status: "done", engine: "cc", out: "Looks good", check: { pass: true, problems: [] } },
      ],
      card: { result: { text: "Fixed null check in foo.ts", changed: ["src/foo.ts"] } },
    }, NOW);
    expect(detail.result).toEqual({ text: "Fixed null check in foo.ts", changed_files: ["src/foo.ts"] });
  });

  it("preserves distinct conclusions across multiple completed owner steps even when card.result only echoes the last step", () => {
    const detail = workDetail({
      id: "w2",
      title: "Implement and test feature",
      text: "Implement and test feature",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Implement parser", kind: "code", status: "done", engine: "codex", out: "Added strict header parser in src/parser.ts", changed: ["src/parser.ts"] },
        { id: "s2", act: "Run test suite", kind: "test", status: "done", engine: "codex", out: "12/12 tests passed" },
        { id: "s3", act: "Independent review", kind: "review", status: "done", engine: "cc", out: "Verified", check: { pass: true, problems: [] } },
      ],
      card: { result: { text: "12/12 tests passed", changed: ["src/parser.ts"] } },
    }, NOW);
    expect(detail.result).toEqual({
      text: "Implement parser: Added strict header parser in src/parser.ts\nRun test suite: 12/12 tests passed",
      changed_files: ["src/parser.ts"],
    });
  });

  it("preserves a custom card.result.text when it differs from the bare last-step output", () => {
    const detail = workDetail({
      id: "w3",
      title: "Custom summary",
      text: "Custom summary",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Step 1", kind: "code", status: "done", engine: "codex", out: "Part A" },
        { id: "s2", act: "Step 2", kind: "test", status: "done", engine: "codex", out: "Part B" },
      ],
      card: { result: { text: "Holistic custom summary", changed: ["src/a.ts"] } },
    }, NOW);
    expect(detail.result).toEqual({ text: "Holistic custom summary", changed_files: ["src/a.ts"] });
  });

  it("filters out stale pre-redo attempts while preserving distinct multi-step outputs and markdown formatting", () => {
    const detail = workDetail({
      id: "w3b",
      title: "Fix with redo",
      text: "Fix with redo",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Write parser", kind: "code", status: "done", engine: "codex", out: "Initial broken attempt" },
        { id: "s2", act: "Independent review", kind: "review", status: "done", engine: "cc", inputs: [0], check: { pass: false, problems: ["Missed empty input"] } },
        {
          id: "s3",
          act: "按检查意见改（第 1 轮）",
          kind: "code",
          status: "done",
          origin: "redo",
          engine: "codex",
          brief: "原来这一步：Write parser\n上一次交回：Initial broken attempt",
          out: "- Handled empty input\n- Added guard",
          changed: ["src/parser.ts"],
        },
        { id: "s4", act: "Run tests", kind: "test", status: "done", engine: "codex", out: "## Summary\n14/14 tests passed" },
        { id: "s5", act: "Independent review", kind: "review", status: "done", engine: "cc", inputs: [2, 3], check: { pass: true, problems: [] } },
      ],
      card: { result: { text: "## Summary\n14/14 tests passed", changed: ["src/parser.ts"] } },
    }, NOW);
    expect(detail.result).toEqual({
      text: "按检查意见改（第 1 轮）:\n- Handled empty input\n- Added guard\nRun tests:\n## Summary\n14/14 tests passed",
      changed_files: ["src/parser.ts"],
    });
  });

  it("drops a failed-verification attempt replaced by a redo step", () => {
    const detail = workDetail({
      id: "w3c",
      title: "Verify redo",
      text: "Verify redo",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Draft doc", kind: "write", status: "done", engine: "codex", out: "No file written", verify: { ok: false, facts: ["改动为空"] } },
        { id: "s2", act: "按核验意见改（第 1 轮）", kind: "write", status: "done", origin: "redo", engine: "codex", out: "Wrote docs/guide.md", changed: ["docs/guide.md"] },
      ],
      card: { result: { text: "Wrote docs/guide.md", changed: ["docs/guide.md"] } },
    }, NOW);
    expect(detail.result).toEqual({ text: "Wrote docs/guide.md", changed_files: ["docs/guide.md"] });
  });

  it("places positive review bullets under notes instead of problems when a review passes, and keeps problems when it fails", () => {
    const detail = workDetail({
      id: "w4",
      title: "Review checks",
      text: "Review checks",
      status: "done",
      go: true,
      owner: "codex",
      steps: [
        { id: "s1", act: "Edit", kind: "code", status: "done", engine: "codex", out: "Done" },
        {
          id: "s2",
          act: "First review",
          kind: "review",
          status: "done",
          engine: "cc",
          out: "Found bug",
          check: { pass: false, problems: ["Missing null check on line 12"] },
        },
        {
          id: "s3",
          act: "Final review",
          kind: "review",
          status: "done",
          engine: "cc",
          out: "All clear",
          check: { pass: true, problems: ["All edge cases covered", "Tests pass"] },
        },
      ],
    }, NOW);
    const steps = detail.steps as Array<Record<string, any>>;
    expect(steps[1]!.review).toEqual({ passed: false, problems: ["Missing null check on line 12"] });
    expect(steps[1]!.review.notes).toBeUndefined();
    expect(steps[2]!.review).toEqual({ passed: true, notes: ["All edge cases covered", "Tests pass"] });
    expect(steps[2]!.review.problems).toBeUndefined();
  });
});
