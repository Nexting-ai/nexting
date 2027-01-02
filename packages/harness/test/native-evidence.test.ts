import { expect, test } from "vitest";
import { groupTurns, newSpan, parseTime, spanWindows, turnEvidence } from "../src/native/turns.js";
import { blocksOf, collectPatchPaths, jsonArgs } from "../src/native/records.js";

test("background work extends one user turn and never borrows evidence from the next", () => {
  const lead = newSpan(false, 10);
  const first = newSpan(true, 20, "one");
  const tool = newSpan(false, 25);
  const second = newSpan(true, 34, "two");
  first.shellFiles.add("shared.ts").add("generated.ts");
  first.pullRequests.add("a");
  first.contextTokens = 42;
  tool.contextTokens = 0;
  tool.editedFiles.add("shared.ts");
  tool.pullRequests.add("b").add("a");
  tool.lastModelAt = 50;
  second.editedFiles.add("unrelated.ts");
  const groups = groupTurns([lead, first, tool, second]);
  expect(groups).toEqual([[lead], [first, tool], [second]]);
  const prior = new Set(["linked", "a"]);
  expect(turnEvidence(groups[1]!, second.startedAt, prior)).toEqual({
    at: 34, contextTokens: 0, toolEditedFiles: ["shared.ts"], shellTouchedFiles: ["generated.ts"],
    linkedPullRequests: ["linked", "a", "b"],
  });
  expect([...prior]).toEqual(["linked", "a"]);
  expect([...first.shellFiles]).toEqual(["shared.ts", "generated.ts"]);
  expect(turnEvidence(groups[2]!, Infinity).linkedPullRequests).toEqual([]);
  expect(groupTurns([])).toEqual([]);
});

test("time parsing and observed activity preserve open windows", () => {
  expect(parseTime(null)).toBeNull();
  expect(parseTime("invalid")).toBeNull();
  expect(parseTime(NaN)).toBeNull();
  expect(parseTime(Infinity)).toBeNull();
  expect(parseTime("1970-01-01T00:00:00.000Z")).toBe(0);
  expect(parseTime(12)).toBe(12);
  const closed = newSpan(true, 1, "a");
  closed.endedAt = 2;
  closed.lastModelAt = 6;
  const open = newSpan(false, 9);
  open.lastModelAt = 11;
  expect(spanWindows([closed, open])).toStrictEqual([
    { human: true, startedAt: 1, endedAt: 6, turnId: "a" },
    { human: false, startedAt: 9, endedAt: null },
  ]);
});

test("native record helpers keep structured blocks and ignore malformed arguments", () => {
  expect(blocksOf("question")).toEqual([{ type: "text", text: "question" }]);
  const tool = { type: "tool_result", content: "ok" };
  expect(blocksOf([false, null, 8, "plain", tool])).toEqual([tool]);
  expect(blocksOf(null)).toEqual([]);
  expect(jsonArgs('{"key":42}')).toEqual({ key: 42 });
  expect(jsonArgs(tool)).toBe(tool);
  for (const bad of [null, false, 4, "{", "true", "null"]) expect(jsonArgs(bad)).toEqual({});
});

test("patch headers use caller path validation and keep the first accepted occurrence", () => {
  const patch = [
    "*** Update File: a.ts", "*** Move to: b.ts", "*** Add File: b.ts",
    "+*** Delete File: ignored", "*** Delete File: removed", "*** Delete File: denied",
  ].join("\n");
  expect(collectPatchPaths(patch, "tree", (file, cwd) => file === "denied" ? null : cwd + "/" + file))
    .toEqual(["tree/a.ts", "tree/b.ts", "tree/removed"]);
});
