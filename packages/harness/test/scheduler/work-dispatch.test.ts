import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  budgetProposal, isWorkBudget, Ledger, MAX_TOKEN_COUNT, SchedulerKernel, SCHEDULER_ENGINES, TaskBudgetController, Tide, taskCard, workDispatch,
  type ExecutionBlocker, type StepRunEvent, type StepRunOptions,
} from "../../src/index.js";

const dirs: string[] = [], kernels: SchedulerKernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(
  reply: (options: StepRunOptions) => StepRunEvent | Promise<StepRunEvent>,
  ledger = new Ledger(null),
  stop = () => {},
  executionBlocker?: ExecutionBlocker,
) {
  const root = mkdtempSync(join(tmpdir(), "work-dispatch-"));
  dirs.push(root);
  const run = vi.fn((options: StepRunOptions) => ({ done: Promise.resolve(reply(options)), stop }));
  const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}), { root, run, executionBlocker });
  kernels.push(kernel);
  return { kernel, run, ledger };
}
const done = (text: string, input = 0): StepRunEvent => ({
  kind: "done", text, usage: input ? { input, cacheRead: 0, cacheWrite: 0, output: 0 } : null, costUsd: null,
});
const plan = JSON.stringify({ title: "Report", steps: [{ act: "Write", kind: "write", size: "S", brief: "Write", inputs: [], acceptance: "Ready" }] });
const reply = (o: StepRunOptions) => done(!o.readOnly ? "交回：已写" : /写一张工单/.test(o.prompt) ? plan : "结论：通过");
const waitFor = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true), { interval: 5, timeout: 3000 });

test.each(SCHEDULER_ENGINES)("%s gets execution credit only after a matching completion", async engine => {
  const { kernel, ledger, run } = setup(reply);
  const work = await kernel.create("Write", undefined, [engine]);
  await waitFor(() => work.status === "planned");
  expect(workDispatch(work)).toMatchObject({ preferred: [engine], owner: engine, running: null, attempts: [], completedBy: [] });
  expect(kernel.go(work.id)).toBe(true);
  await waitFor(() => work.status === "done");
  const executions = run.mock.calls.filter(([o]) => !o.readOnly).map(([o]) => o.engine);
  const reviews = run.mock.calls.filter(([o]) => o.execution && o.readOnly).map(([o]) => o.engine);
  expect(executions).toEqual([engine]);
  expect(reviews).toHaveLength(1);
  expect(reviews).not.toContain(engine);
  const dispatch = workDispatch(work);
  expect(dispatch).toMatchObject({
    completedBy: executions, reviewedBy: reviews, running: null, fallback: false, attemptsTruncated: false,
    attempts: [{ engine, role: "execution", status: "done" }, { engine: reviews[0], role: "review", status: "done" }],
  });
  await kernel.shutdown();
  const replay = setup(reply, ledger);
  expect(workDispatch(replay.kernel.works.get(work.id)!)).toEqual(dispatch);
  expect(replay.run).not.toHaveBeenCalled();
});

test("budget pauses a failed attempt before a substitute, then resumes exactly once after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "work-dispatch-ledger-"));
  dirs.push(dir);
  const file = join(dir, "ledger.jsonl");
  const { kernel, ledger } = setup(o => !o.readOnly && o.engine === "pi"
    ? { kind: "down", text: "offline", usage: { input: 120, output: 0, cacheRead: 0, cacheWrite: 0 } }
    : reply(o), new Ledger(file));
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, ["pi"], { budget: 100 });
  await waitFor(() => work.status === "waiting_you");
  const gate = work.steps.find(s => s.status === "you")!;
  expect(workDispatch(work)).toMatchObject({
    completedBy: [], running: null, fallback: false, attempts: [{ engine: "pi", status: "retry" }],
  });
  expect(budgetProposal(work, gate.id)).toEqual({ used: 120, current: 100, proposed: 170 });
  expect(budgetProposal(work, "stale")).toBeUndefined();
  expect(new TaskBudgetController({ ledger }).taskView(work.id)).toMatchObject({
    totalTokens: 120, maxTokens: 100, halted: true, remainingTokens: 0,
  });
  await kernel.shutdown();
  const { kernel: restarted, run } = setup(reply, new Ledger(file));
  const restored = restarted.works.get(work.id)!;
  expect(restarted.approve(work.id, gate.id)).toBe(true);
  expect(restarted.approve(work.id, gate.id)).toBe(false);
  expect(budgetProposal(restored, gate.id)).toBeUndefined();
  await waitFor(() => restored.status === "done");
  const actual = run.mock.calls.filter(([o]) => !o.readOnly).map(([o]) => o.engine);
  expect(actual).toHaveLength(1);
  expect(actual).not.toContain("pi");
  expect(workDispatch(restored)).toMatchObject({
    completedBy: actual, fallback: true, attempts: [
      { engine: "pi", status: "retry" }, { engine: actual[0], status: "done" }, { role: "review", status: "done" },
    ],
  });
  expect(restored).toMatchObject({ used: 120, budget: 170 });
  await restarted.shutdown();
  const committed = new Ledger(file);
  expect(new TaskBudgetController({ ledger: committed }).taskView(work.id)).toMatchObject({
    totalTokens: 120, maxTokens: 170, halted: false, remainingTokens: 50,
  });
  const replay = setup(reply, committed);
  expect(workDispatch(replay.kernel.works.get(work.id)!)).toEqual(workDispatch(restored));
  expect(replay.run).not.toHaveBeenCalled();
});

test("invalid budgets fail before creating or running work", async () => {
  const { kernel, run, ledger } = setup(reply);
  for (const budget of [0, -1, 1.2, 1_000_000_001, Infinity, NaN]) {
    await expect(kernel.create("Write", undefined, [], { budget })).rejects.toThrow("invalid_budget");
    expect(isWorkBudget(budget)).toBe(false);
  }
  expect(isWorkBudget(1)).toBe(true);
  expect(isWorkBudget(1_000_000_000)).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(ledger.all()).toHaveLength(0);
});

test("the hard ceiling never produces a no-op approval or another gate", async () => {
  const { kernel, run, ledger } = setup(() => done(plan, 1_000_000_000));
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, [], { budget: MAX_TOKEN_COUNT });
  await waitFor(() => work.status === "waiting_you");
  const gate = work.steps.find(s => s.status === "you")!;
  expect(budgetProposal(work, gate.id)).toBeUndefined();
  expect(kernel.approve(work.id, gate.id)).toBe(false);
  expect(ledger.all().some(e => e.type === "gate.approved")).toBe(false);
  expect(run).toHaveBeenCalledTimes(1);
});

test("an explicit preference never re-enables a disabled engine", async () => {
  const { kernel, run } = setup(reply);
  kernel.setPrefs({ off: ["cc"] });
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, ["cc"]);
  await waitFor(() => work.status === "done");
  expect(run.mock.calls.map(([o]) => o.engine)).not.toContain("cc");
  expect(workDispatch(work)).toMatchObject({ preferred: ["cc"], fallback: true });
  expect(await kernel.changeOwner(work.id, "cc")).toBeNull();
});

test("a handoff carries only the unspent budget and cannot replace a pending budget decision", async () => {
  const { kernel, ledger } = setup(o => /写一张工单/.test(o.prompt) ? done(plan, 70) : reply(o));
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, ["cc"], { budget: 100, reviewPlanFirst: true });
  await waitFor(() => work.status === "planned");
  const replacement = (await kernel.changeOwner(work.id, "codex"))!;
  await waitFor(() => replacement.status === "planned");
  expect(replacement).toMatchObject({ budget: 30, used: 70, reviewPlanFirst: true, replaces: work.id, go: false });
  expect(kernel.go(replacement.id)).toBe(true);
  await waitFor(() => replacement.status === "waiting_you");
  const before = ledger.all().length;
  expect(await kernel.changeOwner(replacement.id, "cc")).toBeNull();
  expect(ledger.all()).toHaveLength(before);
  expect(replacement.status).toBe("waiting_you");
});

test("a planner fallback hitting the cap needs approval and still honors plan review after restart", async () => {
  const { kernel, run, ledger } = setup(() => ({ kind: "down", text: "offline",
    usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, [], { budget: 100, reviewPlanFirst: true });
  await waitFor(() => work.status === "waiting_you");
  expect(run).toHaveBeenCalledTimes(1);
  const gate = work.steps[0]!;
  expect(kernel.retry(work.id)).toBe(false);
  expect(kernel.approve(work.id, gate.id)).toBe(true);
  await kernel.shutdown();
  const replay = setup(reply, ledger);
  const restored = replay.kernel.works.get(work.id)!;
  await waitFor(() => restored.status === "planned");
  expect(restored).toMatchObject({ budget: 150, used: 100, go: false });
  expect(replay.run.mock.calls.every(([o]) => o.readOnly)).toBe(true);
  expect(replay.kernel.go(work.id)).toBe(true);
  await waitFor(() => restored.status === "done");
  expect(workDispatch(restored).completedBy).toHaveLength(1);
});

test("no execution credit for planning, stale results, cancelled attempts or a rejected verification", () => {
  const ledger = new Ledger(null);
  const step = (kind: string, i: number) => ({
    kind, i, id: "private path " + i, status: "wait", inputs: [], size: "S", act: "", brief: "", acceptance: "",
  });
  ledger.append("work.created", { id: "w", text: "", workdir: "example" });
  ledger.append("work.planning", { id: "w", engine: "cc", why: "test" });
  ledger.append("work.planned", { id: "w", steps: ["plan", "code", "code", "code"].map(step) });
  for (let i = 0; i < 4; i++) {
    const ref = { workId: "w", stepId: "private path " + i, holdId: "current" };
    ledger.append("step.started", { ...ref, engine: "codex" });
    if (i === 1) {
      ledger.append("step.done", { ...ref, holdId: "previous" });
      ledger.append("step.retry", ref);
    } else if (i === 3) ledger.append("work.cancelled", { id: "w" });
    else ledger.append("step.done", { ...ref, ...(i === 2 ? { verify: { ok: false, facts: [] } } : {}) });
  }
  const { kernel } = setup(reply, ledger);
  const dispatch = workDispatch(kernel.works.get("w")!);
  expect(dispatch).toMatchObject({ running: null, completedBy: [], reviewedBy: [], fallback: false });
  expect(dispatch.attempts.map(a => a.status)).toEqual(["retry", "done", "cancelled"]);
  expect(JSON.stringify(dispatch)).not.toContain("private path");
});

test("the attempt window is bounded independently of completion evidence", () => {
  const ledger = new Ledger(null);
  ledger.append("work.created", { id: "w", text: "", workdir: "example" });
  ledger.append("work.planned", { id: "w", steps: Array.from({ length: 35 }, (_, i) =>
    ({ i, id: "s" + i, status: "wait", kind: "code", size: "S", act: "", brief: "", acceptance: "", inputs: [] })) });
  for (let i = 0; i < 35; i++) {
    const ref = { workId: "w", stepId: "s" + i };
    ledger.append("step.started", { ...ref, engine: i ? "pi" : "cc" });
    ledger.append("step.done", ref);
  }
  ledger.append("work.done", { id: "w" });
  const { kernel } = setup(reply, ledger);
  const work = kernel.works.get("w")!;
  const dispatch = workDispatch(work);
  expect(dispatch).toMatchObject({ completedBy: ["cc", "pi"], attemptsTruncated: true, fallback: true });
  expect(dispatch.attempts).toHaveLength(32);
  dispatch.attempts[0]!.engine = "cc";
  expect(workDispatch(work).attempts[0]!.engine).toBe("pi");
});

test.each([
  ["plan", 30], ["pledge", 35], ["execution", 40], ["review", 45], ["followup", 50],
  ["execution", 100], ["execution", 140],
] as const)("a handoff during %s waits for the stopped runner's final %i tokens", async (phase, spent) => {
  const stop = vi.fn();
  let release!: (event: StepRunEvent) => void;
  let followup = false;
  const { kernel, run, ledger } = setup(o => {
    const current = !o.readOnly ? "execution" : /写一张工单/.test(o.prompt) ? "plan" :
      o.execution ? "review" : followup ? "followup" : "pledge";
    if (phase === current && !release) return new Promise<StepRunEvent>(resolve => { release = resolve; });
    return reply(o);
  }, new Ledger(null), stop);
  kernel.setMode("auto");
  const source = await kernel.create("Write", undefined, ["cc"], { budget: 100 });
  if (phase === "followup") {
    await waitFor(() => source.status === "done");
    followup = true;
    expect(kernel.followUp(source.id, "Revise")).toBe(true);
  }
  await waitFor(() => Boolean(release));
  const runs = run.mock.calls.length;
  const switching = kernel.changeOwner(source.id, "codex");
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(runs);
    expect(kernel.works.size).toBe(1);
    expect(await kernel.changeOwner(source.id, "cursor")).toBeNull();
  } finally {
    release({ kind: "error", text: "cancelled", usage: { input: spent, output: 0, cacheRead: 0, cacheWrite: 0 } });
  }
  const replacement = await switching;
  expect(source).toMatchObject({ status: "cancelled", used: spent });
  const charges = ledger.all().filter(entry => entry.type === "budget.receipt" && entry.taskId === source.id);
  expect(charges).toHaveLength(1);
  if (spent >= 100) {
    expect(replacement).toBeNull();
    expect(run).toHaveBeenCalledTimes(runs);
    expect(ledger.all().some(e => e.type === "work.override")).toBe(false);
  } else {
    expect(replacement).toMatchObject({ budget: 100 - spent, replaces: source.id });
    expect(ledger.all().find(e => e.type === "work.created" && e.replaces === source.id)!.seq).toBeGreaterThan(charges[0]!.seq);
    await waitFor(() => replacement!.status === "done");
  }
});

test("uninstalled and unconfirmed engines cannot plan, own, substitute or review work", async () => {
  const { kernel, run } = setup(reply, undefined, undefined, engine =>
    engine === "cc" ? "not_installed" : engine === "codex" ? "network_exit_required" : undefined);
  const work = await kernel.create("Write", undefined, ["cc", "codex"]);
  await waitFor(() => work.status === "planned");
  expect(work.owner).toBe("cursor");
  expect(work.steps.map(s => s.proposed)).toEqual(["cursor", "grok"]);
  expect(await kernel.changeOwner(work.id, "cc")).toBeNull();
  expect(await kernel.changeOwner(work.id, "codex")).toBeNull();
  expect(kernel.go(work.id)).toBe(true);
  await waitFor(() => work.status === "done");
  expect(run.mock.calls.map(([o]) => o.engine)).toEqual(["cursor", "cursor", "cursor", "grok"]);
  expect(workDispatch(work)).toMatchObject({ completedBy: ["cursor"], reviewedBy: ["grok"], fallback: true });
});

test.each(["network_exit_required", "disabled"] as const)("rechecks %s after dispatch before starting the runner", async reason => {
  let revoked = false;
  const { kernel, run } = setup(reply, undefined, undefined, id =>
    revoked && reason === "network_exit_required" && id === "cc" ? reason : undefined);
  const work = await kernel.create("Write", undefined, ["cc"]);
  await waitFor(() => work.status === "planned");
  kernel.onChange(() => {
    if (!revoked && work.steps.some(step => step.status === "run" && step.engine === "cc")) {
      revoked = true;
      if (reason === "disabled") kernel.setPrefs({ off: ["cc"] });
    }
  });
  expect(kernel.go(work.id)).toBe(true);
  await waitFor(() => work.status === "done");
  expect(revoked).toBe(true);
  expect(run.mock.calls.filter(([o]) => o.execution).map(([o]) => o.engine)).toEqual(["codex", "cursor"]);
  expect(workDispatch(work)).toMatchObject({ completedBy: ["codex"], reviewedBy: ["cursor"], fallback: true });
  expect(kernel.snapshot().down.cc).toBeUndefined();
});

test("a blocked review waits until an independent engine is allowed again", async () => {
  let restored = false;
  const { kernel, run } = setup(reply, undefined, undefined, id =>
    id === "cc" || (id === "codex" && restored) ? undefined : "network_exit_required");
  kernel.setMode("auto");
  const work = await kernel.create("Write");
  await waitFor(() => work.status === "queued");
  expect(run.mock.calls.every(([o]) => o.engine === "cc")).toBe(true);
  restored = true;
  expect(await kernel.recheckReview(work.id, work.steps.find(s => s.kind === "review")!.id)).toBe(true);
  await waitFor(() => work.status === "done");
  expect(workDispatch(work)).toMatchObject({ completedBy: ["cc"], reviewedBy: ["codex"] });
});

test("a retry never invokes a reviewer whose network exit disappeared on the first answer", async () => {
  let revoked = false;
  const { kernel, run } = setup(o => {
    if (o.execution && o.readOnly && o.engine === "codex") {
      revoked = true;
      return done("No verdict");
    }
    return reply(o);
  }, undefined, undefined, id => revoked && id === "codex" ? "network_exit_required" : undefined);
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, ["cc"]);
  await waitFor(() => work.status === "done");
  expect(run.mock.calls.filter(([o]) => o.readOnly).map(([o]) => o.engine)).toEqual(["cc", "cc", "codex", "cursor"]);
  expect(workDispatch(work)).toMatchObject({ completedBy: ["cc"], reviewedBy: ["cursor"] });
});

test("no available planner starts no run and retry rechecks availability", async () => {
  let restored = false;
  const { kernel, run } = setup(reply, undefined, undefined, id =>
    restored && id === "cursor" ? undefined : id === "cc" ? "not_installed" : "network_exit_required");
  const work = await kernel.create("Write", undefined, ["cc"]);
  await waitFor(() => work.status === "failed");
  expect(run).not.toHaveBeenCalled();
  expect(work.error).toContain("尚未安装");
  expect(work.error).toContain("执行网络出口");
  restored = true;
  await waitFor(() => kernel.retry(work.id));
  await waitFor(() => work.status === "planned");
  expect(run.mock.calls.map(([o]) => o.engine)).toEqual(["cursor", "cursor"]);
});

const direct = { strictOwner: true, direct: true } as const;

test.each(SCHEDULER_ENGINES)("%s direct work is one attributed read-only prompt, including after replay", async engine => {
  const response = "  49\n交回：49\n";
  const { kernel, run, ledger } = setup(() => done(response, 123));
  const task = "Answer once.";
  kernel.setMode("auto");
  const work = await kernel.create(task, undefined, [engine], { ...direct, reviewPlanFirst: true });
  await waitFor(() => work.status === "planned");
  expect(run).not.toHaveBeenCalled();
  expect(work).toMatchObject({ ...direct, owner: engine, order: { scope: [] }, pledge: { madeBy: "next" } });
  expect(kernel.go(work.id)).toBe(true);
  await waitFor(() => work.status === "done");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toMatchObject({ engine, prompt: task, direct: true, readOnly: true, scope: [], execution: { workId: work.id } });
  expect(work.steps).toMatchObject([{ out: response, verify: { ok: true }, changed: [] }]);
  expect(work.used).toBe(123);
  expect(ledger.all().filter(e => e.type === "budget.receipt")).toMatchObject([{ engine, category: "execution", tokens: 123 }]);
  expect(workDispatch(work)).toMatchObject({ ...direct, planner: null, completedBy: [engine], reviewedBy: [], fallback: false });
  expect(kernel.followUp(work.id, "write a file")).toBe(false);
  const card = taskCard(work, { prefs: kernel.prefs, mode: "auto", canAct: true });
  expect(card.followUp).toBeUndefined();
  expect(card.result?.text).toBe(response);
  await kernel.shutdown();
  const restored = setup(reply, ledger).kernel.works.get(work.id)!;
  expect(restored).toMatchObject({ ...direct, status: "done", used: 123 });
  expect(workDispatch(restored)).toEqual(workDispatch(work));
});

test("strict mode validates the single owner and never pays a planner for an unavailable target", async () => {
  const { kernel, run } = setup(reply, undefined, undefined, (id, single) => id === "pi" && !single ? "network_exit_required" : undefined);
  kernel.setPicked(["pi"]);
  await expect(kernel.create("x", undefined, undefined, direct)).rejects.toThrow("invalid_strict_owner");
  await expect(kernel.create("x", undefined, [], direct)).rejects.toThrow("invalid_strict_owner");
  await expect(kernel.create("x", undefined, ["cc", "pi"], direct)).rejects.toThrow("invalid_strict_owner");
  await expect(kernel.create("x", undefined, ["cc"], { direct: true })).rejects.toThrow("invalid_strict_owner");
  expect(kernel.works.size).toBe(0);
  const unavailable = await kernel.create("x", undefined, ["pi"], { strictOwner: true });
  await waitFor(() => unavailable.status === "failed");
  expect(unavailable.error).toContain("network_exit_required");
  expect(run).not.toHaveBeenCalled();
  const local = await kernel.create("x", undefined, ["pi"], direct);
  await waitFor(() => local.status === "planned");
  kernel.go(local.id);
  await waitFor(() => local.status === "done");
  expect(run).toHaveBeenCalledTimes(1);
});

test("strict owner cannot be replaced between plan and go, even across restart", async () => {
  const { kernel, ledger } = setup(reply);
  const work = await kernel.create("x", undefined, ["antigravity"], { strictOwner: true });
  await waitFor(() => work.status === "planned");
  await kernel.shutdown();
  const restored = setup(reply, ledger);
  restored.kernel.setPrefs({ off: ["antigravity"] });
  restored.kernel.go(work.id);
  const current = restored.kernel.works.get(work.id)!;
  await waitFor(() => current.status === "failed");
  expect(current.owner).toBe("antigravity");
  expect(restored.run).not.toHaveBeenCalled();
  expect(workDispatch(current)).toMatchObject({ fallback: false, completedBy: [], attempts: [] });
});

test.each([
  { kind: "down", text: "acp_readonly_unconfined" },
  { kind: "error", text: "provider_unavailable" },
  { kind: "flaky", text: "network" },
  { kind: "limit", text: "rate_limited", until: Date.now() + 100000 },
] as const)("strict plan stops on owner $kind and does not invite substitute or review", async failure => {
  const { kernel, run } = setup(o => o.execution ? failure : reply(o));
  kernel.setMode("auto");
  const work = await kernel.create("x", undefined, ["antigravity"], { strictOwner: true });
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain(failure.text);
  expect(run.mock.calls.filter(([o]) => o.execution)).toHaveLength(1);
  expect(workDispatch(work)).toMatchObject({
    owner: "antigravity", completedBy: [], fallback: false, attempts: [{ engine: "antigravity", status: "failed" }],
  });
  if (failure.kind === "down") expect(kernel.snapshot().down.antigravity).toBeUndefined();
});

test("an explicit refusal from the required owner stops before a replacement pledge", async () => {
  const { kernel, run } = setup((o) => /写一张工单/.test(o.prompt) ? done(plan) : done('{"cannot":"missing tools"}'));
  const work = await kernel.create("x", undefined, ["cc"], { strictOwner: true });
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain("missing tools");
  expect(run.mock.calls.map(([o]) => o.engine)).toEqual(["cc", "cc"]);
});

test("direct execution cannot widen scope or redirect after a workspace change", async () => {
  const { kernel, run } = setup(o => {
    writeFileSync(join(o.cwd, "unexpected.txt"), "bad");
    return done("ok");
  });
  kernel.setMode("auto");
  const work = await kernel.create("x", undefined, ["hermes"], direct);
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain("direct_workspace_changed");
  expect(run).toHaveBeenCalledTimes(1);
  expect(workDispatch(work).completedBy).toEqual([]);
});

test.each([true, false])("an empty owner answer is a failure without silent retry (direct=%s)", async single => {
  const { kernel, run } = setup(o => o.execution ? done(" \n", 7) : reply(o));
  kernel.setMode("auto");
  const work = await kernel.create("x", undefined, ["hermes"], { strictOwner: true, direct: single });
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain("empty_response");
  expect(work.used).toBe(7);
  expect(run.mock.calls.filter(([o]) => o.execution)).toHaveLength(1);
  expect(workDispatch(work).completedBy).toEqual([]);
});

test("usage breakdown keeps raw cache reads separate from weighted tokens across duplicate on-disk receipts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "usage-detail-"));
  dirs.push(folder);
  const file = join(folder, "events.jsonl");
  const usage = { input: 300, output: 7, cacheRead: 1000, cacheWrite: 20 };
  const { kernel, ledger } = setup(o => {
    if (o.execution && !o.readOnly) return { kind: "done", text: "ok", usage, costUsd: null };
    if (o.execution) return { kind: "done", text: "结论：通过", usage, costUsd: null, usageIncomplete: true };
    return reply(o);
  }, new Ledger(file));
  kernel.setMode("auto");
  const work = await kernel.create("Write", undefined, ["cc"], { strictOwner: true });
  await waitFor(() => work.status === "done");
  const raw = { calls: 4, missing: 3, input: 600, output: 14, cacheRead: 2000, cacheWrite: 40 };
  expect(work.usageBreakdown).toEqual(raw);
  expect(work.used).toBe(854);
  await kernel.shutdown();
  const usageEvents = ledger.all().filter(e => e.type === "budget.receipt" || e.type === "budget.usage_missing");
  expect(usageEvents).toHaveLength(4);
  for (const { seq, at, type, ...data } of usageEvents) ledger.append(type, data, at + 100);
  const replay = setup(reply, new Ledger(file));
  expect(replay.kernel.works.get(work.id)).toMatchObject({ usageBreakdown: raw, used: 854 });
  expect(replay.run).not.toHaveBeenCalled();
});

test("explicit transfer preserves direct and review-before-go, and does not attribute an unreported run as zero usage", async () => {
  const { kernel, run, ledger } = setup(() => done("ok"));
  kernel.setMode("auto");
  const initial = await kernel.create("x", undefined, ["cc"], { ...direct, reviewPlanFirst: true });
  await waitFor(() => initial.status === "planned");
  const target = (await kernel.changeOwner(initial.id, "grok"))!;
  await waitFor(() => target.status === "planned");
  expect(run).not.toHaveBeenCalled();
  expect(target).toMatchObject({ ...direct, reviewPlanFirst: true, owner: "grok", replaces: initial.id });
  kernel.go(target.id);
  await waitFor(() => target.status === "done");
  expect(run.mock.calls.map(([o]) => [o.engine, o.direct, o.readOnly])).toEqual([["grok", true, true]]);
  expect(target.usageBreakdown).toMatchObject({ calls: 1, missing: 1 });
  expect(ledger.all().some(e => e.type === "budget.receipt")).toBe(false);
});

test("a read-only refusal at pledge time stops before paying for another try or a substitute", async () => {
  const { kernel, run } = setup(o => /写一张工单/.test(o.prompt)
    ? done(JSON.stringify({ ...JSON.parse(plan), order: { goal: "Question", scope: [] } }))
    : { kind: "down", text: "acp_readonly_unconfined" });
  kernel.setMode("auto");
  const work = await kernel.create("Question", undefined, ["antigravity"], { strictOwner: true });
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain("acp_readonly_unconfined");
  expect(run).toHaveBeenCalledTimes(2);
  expect(workDispatch(work)).toMatchObject({ owner: "antigravity", attempts: [], fallback: false });
  expect(kernel.snapshot().down.antigravity).toBeUndefined();
});

test("a synchronous launch error settles a direct work once and records missing usage", async () => {
  const { kernel, run } = setup(() => { throw new Error("launch_failed"); });
  kernel.setMode("auto");
  const work = await kernel.create("Question", undefined, ["kimi"], direct);
  await waitFor(() => work.status === "failed");
  expect(work.error).toContain("launch_failed");
  expect(run).toHaveBeenCalledTimes(1);
  expect(work.usageBreakdown).toMatchObject({ calls: 1, missing: 1 });
  expect(workDispatch(work)).toMatchObject({ attempts: [{ engine: "kimi", status: "failed" }], completedBy: [] });
});

test("a direct profile refusal does not disable unrelated execution paths", async () => {
  const { kernel, run } = setup(() => ({ kind: "down", text: "account_ambiguous" }));
  kernel.setMode("auto");
  const work = await kernel.create("Question", undefined, ["openclaw"], direct);
  await waitFor(() => work.status === "failed");
  expect(run).toHaveBeenCalledTimes(1);
  expect(work.error).toContain("account_ambiguous");
  expect(kernel.snapshot().down.openclaw).toBeUndefined();
});
