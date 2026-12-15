// The card is worked out once for every interface: which lines, which actions, and what each action sends.
import { expect, test } from "vitest";
import { taskCard, type Prefs, type SchedulerEngineId, type Work } from "../../src/index.js";

const OFF = ["antigravity", "dsh", "grok", "hermes", "kimi", "openclaw", "opencode", "pi"] as SchedulerEngineId[];
const prefs: Prefs = { order: ["codex", "cc", "cursor", ...OFF], off: OFF };
const step = (o: Partial<Work["steps"][number]>) => ({ id: "s1", i: 0, act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a", status: "wait", ...o }) as Work["steps"][number];
const work = (o: Partial<Work>): Work => ({ id: "w1", text: "汇总报表", cwd: "", workdir: "/w", title: "汇总", status: "running", createdAt: 1, prefer: [], go: true, steps: [], changes: [], ...o });
const on = { prefs, mode: "auto" as const, canAct: true };

test("a running piece of work: owner and reason, its steps, cancel and hand-over; nothing to rate yet", () => {
  const c = taskCard(work({ owner: "codex", ownerWhy: "额度够", steps: [step({ status: "run", live: "在看文件" }), step({ id: "g", kind: "gate" }), step({ id: "s2", act: "检查", kind: "review" })] }), on);
  expect(c.owner).toEqual({ id: "codex", name: "Codex", why: "额度够" });
  expect(c.steps).toEqual([{ act: "改码", state: "working", live: "在看文件" }, { act: "检查", state: "waiting" }]);
  expect([c.cancel, c.go, c.followUp, c.rating, c.result]).toEqual([{ type: "cancel", workId: "w1" }, undefined, undefined, undefined, undefined]);
  expect(c.giveTo.map((g) => [g.id, g.name, g.command])).toEqual([["cc", "Claude Code", { type: "give", workId: "w1", to: "cc" }], ["cursor", "Cursor", { type: "give", workId: "w1", to: "cursor" }]]);
});

test("a plan waiting for the user's go offers go; a rehearsal offers nothing that would run", () => {
  const planned = work({ status: "planned", go: false, owner: "codex" });
  expect(taskCard(planned, { ...on, mode: "confirm" }).go).toEqual({ type: "go", workId: "w1" });
  const dry = taskCard(planned, { ...on, mode: "dryrun" });
  expect([dry.go, dry.giveTo, dry.cancel]).toEqual([undefined, [], { type: "cancel", workId: "w1" }]);
});

test("finished work: the result, follow-up, and the rating with what each tap sends", () => {
  const base = work({ status: "done", owner: "codex", steps: [step({ status: "done", out: "写好了", changed: ["a.ts", "b.ts"] }), step({ id: "s2", kind: "review", status: "done", out: "通过", changed: ["a.ts"] })] });
  const c = taskCard(base, on);
  expect([c.result, c.steps, c.cancel, c.followUp]).toEqual([{ text: "写好了", changed: ["a.ts", "b.ts"] }, [], undefined, { type: "follow_up", workId: "w1" }]);
  expect([c.rating!.value, c.rating!.up, c.rating!.down, c.rating!.wantChoices]).toEqual([undefined, { type: "rate", workId: "w1", rating: "up" }, { type: "rate", workId: "w1", rating: "down" }, []]);

  const up = taskCard({ ...base, routeRating: "up" }, on).rating!;
  expect([up.value, up.up, up.wantChoices]).toEqual(["up", { type: "rate", workId: "w1", rating: null }, []]);

  const down = taskCard({ ...base, routeRating: "down", routeWant: "cc" }, on).rating!;
  expect([down.value, down.down, down.want]).toEqual(["down", { type: "rate", workId: "w1", rating: null }, { id: "cc", name: "Claude Code" }]);
  expect(down.wantChoices.map((w) => [w.id, w.chosen, w.command])).toEqual([
    ["cc", true, { type: "rate", workId: "w1", rating: "down" }],
    ["cursor", false, { type: "rate", workId: "w1", rating: "down", want: "cursor" }],
  ]);
});

test("looking only: no action is offered; cancelled or failed work cannot be handed on", () => {
  const c = taskCard(work({ status: "done", owner: "codex", steps: [step({ status: "done", out: "好" })] }), { ...on, canAct: false });
  expect([c.go, c.cancel, c.followUp, c.giveTo, c.rating]).toEqual([undefined, undefined, undefined, [], undefined]);
  for (const status of ["cancelled", "failed"] as const) expect(taskCard(work({ status, owner: "codex" }), on).giveTo).toEqual([]);
  expect(taskCard(work({ status: "planning" }), on).owner).toBeUndefined();
});

test.each(["running", "waiting_you", "planned", "queued"] as const)("V2 %s can revise only the displayed matter", status => {
  const current = { ...work({ status }), matterId: "matter", matterRevision: 2 };
  expect(taskCard(current, on).followUp).toEqual({ type: "follow_up", workId: "w1", matterId: "matter", matterRevision: 2 });
  expect(taskCard(current, { ...on, mode: "dryrun" }).followUp).toBeUndefined();
});
