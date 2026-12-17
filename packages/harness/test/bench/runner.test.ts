// Part 2: bench runner skeleton (D1 one command, two score sets; D3 side-by-side compare; D4 estimate before approval).
// Everything runs on fake / simulated engines; nothing touches a model, the network, or a real session.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  BENCH_SCORE_SCHEMA, compareBenchScores, createSimulatedBenchAdapter, estimateBenchRun, estimateDispatchCost,
  loadBenchScore, loadBenchTaskSet, parseBenchTaskSet, runBench, runBenchMode, runHarnessCli,
  type BenchEngineAdapter, type BenchScore, type BenchTaskSet,
} from "../../src/index.js";

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/bench-tasks/demo-3.json");
const tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runner-")); tmpDirs.push(dir); return dir; };

async function cli(args: string[], registry: string) {
  const out: string[] = [], err: string[] = [];
  const code = await runHarnessCli(args, { NEXTING_HARNESS_TEST_REGISTRY: registry }, l => out.push(l), l => err.push(l));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function spyAdapter() {
  const calls: string[] = [];
  const adapter: BenchEngineAdapter = {
    name: "spy", engines: ["cc"], computerId: "demo-mac", createsNativeSessions: false,
    deliver(t) { calls.push(`deliver:${t.taskId}`); return { status: "delivered", computerId: "demo-mac", sessionId: t.sessionId ?? `spy-${t.taskId}` }; },
    async execute({ task }) { calls.push(`execute:${task.id}`); return { outcome: "success", usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 } }; },
  };
  return { adapter, calls };
}

describe("D4 estimate before approval", () => {
  test("the estimate uses the dispatch cost model: fresh = open_new each, next = open_new then resume_cold upper bound", () => {
    const { set } = loadBenchTaskSet(FIXTURE);
    const est = estimateBenchRun(set);
    const [fresh, next] = est.modes;
    expect(fresh!.tasks.map(t => t.action)).toEqual(["open_new", "open_new", "open_new"]);
    expect(fresh!.tasks[0]!.estimatedTokens).toBe(estimateDispatchCost("open_new", 0, set.tasks[0]!.prompt, { expectedOutputTokens: 300 }).estimatedTokens);
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_cold", "resume_cold"]);
    expect(est.totalTokens).toBe(fresh!.totalTokens + next!.totalTokens);
  });

  test("without approval nothing is executed and nothing is written", async () => {
    const out = path.join(tmp(), "out");
    const { set, file, sha256 } = loadBenchTaskSet(FIXTURE);
    const spy = spyAdapter();
    const res = await runBench({ set, taskSetFile: file, taskSetSha256: sha256, adapter: spy.adapter, outDir: out, approve: false, testRegistryPath: null });
    expect(res.executed).toBe(false);
    expect(res.estimate.totalTokens).toBeGreaterThan(0);
    expect(spy.calls).toEqual([]);
    expect(fs.existsSync(out)).toBe(false);

    const root = tmp(), cliOut = path.join(root, "out");
    const r = await cli(["bench", "run", "--tasks", FIXTURE, "--out", cliOut, "--engine", "simulated"], path.join(root, "reg.json"));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`预计本次共约 ${res.estimate.totalTokens.toLocaleString("en-US")} Token`);
    expect(r.out).toContain("未执行");
    expect(fs.existsSync(cliOut)).toBe(false);
  });

  test("usage errors: missing engine, unknown engine, bad task set", async () => {
    const root = tmp(), reg = path.join(root, "reg.json");
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", root], reg)).code).toBe(2);
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", root, "--engine", "nope"], reg)).code).toBe(2);
    const bad = path.join(root, "bad.json");
    fs.writeFileSync(bad, JSON.stringify({ name: "x", tasks: [{ id: "a", prompt: "p", workspaceDir: "/work/demo-x" }, { id: "a", prompt: "p", workspaceDir: "/work/demo-x" }] }));
    const r = await cli(["bench", "run", "--tasks", bad, "--out", root, "--engine", "simulated"], reg);
    expect([r.code, r.err]).toEqual([2, expect.stringContaining("duplicated")]);
    expect(() => parseBenchTaskSet({ name: "x", tasks: [] })).toThrow(/non-empty array/);
  });
});

describe("D1 one command runs both modes", () => {
  test("--approve runs every task in both modes, writes two run dirs and a score file with three numbers per mode", async () => {
    const root = tmp(), out = path.join(root, "out"), reg = path.join(root, "reg.json");
    const r = await cli(["bench", "run", "--tasks", FIXTURE, "--out", out, "--engine", "simulated", "--approve", "--label", "baseline"], reg);
    expect(r.code).toBe(0);
    expect(r.out.indexOf("预计本次共约")).toBeLessThan(r.out.indexOf("已确认"));
    expect(fs.readdirSync(out).sort()).toEqual(["fresh", "next", "score.json"]);
    // Simulated sessions are not native sessions, so the machine registry is left alone.
    expect(fs.existsSync(reg)).toBe(false);

    const score = loadBenchScore(path.join(out, "score.json"));
    expect(score).toMatchObject({
      schema: BENCH_SCORE_SCHEMA, label: "baseline", adapter: "simulated",
      taskSet: { name: "demo-3", file: FIXTURE, taskCount: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      rawData: { fresh: path.join(out, "fresh"), next: path.join(out, "next") },
    });
    expect(score.modes.map(m => m.mode)).toEqual(["fresh", "next"]);
    for (const m of score.modes) {
      expect(Object.keys(m).sort()).toEqual([
        "avgTokensPerCompletedTask", "avgTokensPerTask", "completionRate", "estimatedTokens", "humanInterventions",
        "interventionsByKind", "mode", "redLineUnchecked", "redLineViolations", "redLines", "runDir", "taskCount",
        "tasks", "tasksCompleted", "tasksVerified", "tokensByCategory", "totalTokens", "wallTimeMs",
      ]);
      expect(m.avgTokensPerCompletedTask).toBe(Math.round(m.totalTokens / m.tasksCompleted));
      expect([m.tasksCompleted, m.tasksVerified, m.taskCount, m.humanInterventions, m.redLineViolations, m.redLineUnchecked]).toEqual([3, 3, 3, 0, 0, 0]);
      expect(m.redLines.map(l => [l.line, l.violations, l.unchecked])).toEqual([[1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]]);
      expect(m.estimatedTokens).toBe(score.estimate.modes.find(e => e.mode === m.mode)!.totalTokens);
      expect((await cli(["redlines", "--run", m.runDir, "--require-vendor-usage"], reg)).code).toBe(0);
    }
    const [fresh, next] = score.modes;
    expect(fresh!.tasks.map(t => t.action)).toEqual(["open_new", "open_new", "open_new"]);
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_hot", "resume_hot"]);
    expect(next!.totalTokens).toBeLessThan(fresh!.totalTokens);
    expect(r.out).toContain(`原始数据：${path.join(out, "next")}`);
  });

  test("an approved run with the spy adapter executes each task once per mode", async () => {
    const out = path.join(tmp(), "out");
    const { set, file, sha256 } = loadBenchTaskSet(FIXTURE);
    const spy = spyAdapter();
    const res = await runBench({ set, taskSetFile: file, taskSetSha256: sha256, adapter: spy.adapter, outDir: out, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    expect(spy.calls.filter(c => c.startsWith("execute:"))).toEqual(set.tasks.map(t => `execute:${t.id}`).concat(set.tasks.map(t => `execute:${t.id}`)));
  });

  test("a non-empty output directory is refused so earlier scores are never overwritten", async () => {
    const root = tmp(), out = path.join(root, "out"), reg = path.join(root, "reg.json");
    fs.mkdirSync(out); fs.writeFileSync(path.join(out, "score.json"), "{}");
    const r = await cli(["bench", "run", "--tasks", FIXTURE, "--out", out, "--engine", "simulated", "--approve"], reg);
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("not empty")]);
    expect(fs.readFileSync(path.join(out, "score.json"), "utf8")).toBe("{}");
  });
});

describe("D3 compare with the previous score", () => {
  test("a changed replica baseline disables better/worse claims on identical tasks", async () => {
    const root = tmp(), out = path.join(root, "out");
    const r = await cli(["bench", "run", "--tasks", FIXTURE, "--out", out, "--engine", "simulated", "--approve"], path.join(root, "reg"));
    expect(r.code).toBe(0);
    const score = loadBenchScore(path.join(out, "score.json"));
    const changed = structuredClone(score);
    changed.environment!.replicaBaseSha = "a".repeat(40);
    changed.modes[0]!.totalTokens++;
    const comparison = compareBenchScores(score, changed).join("\n");
    expect(comparison).toContain("基线不同");
    expect(comparison).not.toMatch(/更好|更差|持平/);
  });

  test("bench compare prints a side-by-side table per mode and metric with the change", async () => {
    const root = tmp(), reg = path.join(root, "reg.json");
    const a = path.join(root, "a"), b = path.join(root, "b");
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", a, "--engine", "simulated", "--approve", "--label", "before"], reg)).code).toBe(0);
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", b, "--engine", "simulated", "--approve", "--label", "after"], reg)).code).toBe(0);
    // Pretend the scheduler change made Next mode cheaper and lost one task.
    const newer = loadBenchScore(path.join(b, "score.json"));
    const next = newer.modes.find(m => m.mode === "next")!;
    const prevNextTokens = next.totalTokens;
    next.totalTokens -= 1_000; next.tasksCompleted -= 1;
    fs.writeFileSync(path.join(b, "score.json"), JSON.stringify(newer));

    const r = await cli(["bench", "compare", path.join(a, "score.json"), path.join(b, "score.json")], reg);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toMatch(/^模式\s+指标\s+上次\s+本次\s+变化$/);
    expect(lines).toHaveLength(1 + 12 + 1);
    expect(lines.find(l => l.startsWith("next") && l.includes("总 Token"))).toContain(`-1,000 (${((-1_000 / prevNextTokens) * 100).toFixed(1)}%) 更好`);
    const prevPerDone = Math.round(prevNextTokens / 3);
    const nextPerDone = Math.round((prevNextTokens - 1_000) / 2);
    expect(lines.find(l => l.startsWith("next") && l.includes("每通过题 Token"))).toContain(prevPerDone.toLocaleString("en-US"));
    expect(lines.find(l => l.startsWith("next") && l.includes("每通过题 Token"))).toContain(nextPerDone.toLocaleString("en-US"));
    expect(lines.find(l => l.startsWith("next") && l.includes("完成并核实"))).toMatch(/3\/3\s+2\/3\s+-1 更差/);
    expect(lines.find(l => l.startsWith("next") && l.includes("人工介入"))).toMatch(/0\s+0\s+持平$/);
    expect(lines.find(l => l.startsWith("fresh") && l.includes("红线违规"))).toMatch(/0\s+0\s+持平$/);
    expect(lines.at(-1)).toContain("before");
    expect(lines.at(-1)).toContain("after");
  });

  test("bench compare includes 8x billing totals and per-completed averages when billing telemetry is present (including legacy scores)", async () => {
    const root = tmp(), reg = path.join(root, "reg.json");
    const a = path.join(root, "a"), b = path.join(root, "b");
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", a, "--engine", "simulated", "--approve", "--label", "shadow"], reg)).code).toBe(0);
    expect((await cli(["bench", "run", "--tasks", FIXTURE, "--out", b, "--engine", "simulated", "--approve", "--label", "smart"], reg)).code).toBe(0);

    // Simulate legacy score.json that only stores per-task actualBillingTokens without mode-level totals.
    const prev = loadBenchScore(path.join(a, "score.json"));
    const next = loadBenchScore(path.join(b, "score.json"));
    for (const m of prev.modes) {
      for (const t of m.tasks) t.actualBillingTokens = 20_000;
    }
    for (const m of next.modes) {
      for (const t of m.tasks) t.actualBillingTokens = m.mode === "next" ? 12_000 : 20_000;
    }
    fs.writeFileSync(path.join(a, "score.json"), JSON.stringify(prev));
    fs.writeFileSync(path.join(b, "score.json"), JSON.stringify(next));

    const r = await cli(["bench", "compare", path.join(a, "score.json"), path.join(b, "score.json")], reg);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines).toHaveLength(1 + 16 + 1);
    expect(lines.find(l => l.startsWith("next") && l.includes("8×账单总计"))).toContain("60,000");
    expect(lines.find(l => l.startsWith("next") && l.includes("8×账单总计"))).toContain("-24,000 (-40.0%) 更好");
    expect(lines.find(l => l.startsWith("next") && l.includes("8×账单/通过题"))).toContain("20,000");
    expect(lines.find(l => l.startsWith("next") && l.includes("8×账单/通过题"))).toContain("-8,000 (-40.0%) 更好");
  });

  test("compare warns when the task sets differ and rejects files that are not score files", async () => {
    const base = { schema: BENCH_SCORE_SCHEMA, createdAt: "2026-01-01T00:00:00.000Z", label: null, adapter: "simulated", estimate: { totalTokens: 0, modes: [] }, rawData: { fresh: "", next: "" }, modes: [] };
    const lines = compareBenchScores(
      { ...base, taskSet: { name: "a", file: "a.json", sha256: "1".repeat(64), taskCount: 1 } } as BenchScore,
      { ...base, taskSet: { name: "b", file: "b.json", sha256: "2".repeat(64), taskCount: 1 } } as BenchScore,
    );
    expect(lines[0]).toContain("任务集不同");
    const root = tmp(), junk = path.join(root, "junk.json");
    fs.writeFileSync(junk, "{}");
    expect((await cli(["bench", "compare", junk, junk], path.join(root, "reg.json"))).code).toBe(2);
    expect((await cli(["bench", "compare", junk], path.join(root, "reg.json"))).code).toBe(2);
  });

  test("acceptance-v2 unified 15-task suite parses cleanly and covers all required benchmark dimensions", () => {
    const file = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/bench-tasks/acceptance-v2.json");
    const { set } = loadBenchTaskSet(file);
    expect(set.tasks).toHaveLength(15);
    const categories = new Set(set.tasks.map(t => t.category));
    expect(categories).toEqual(new Set(["fresh_new", "continuation", "quota_pressure"]));
    expect(set.tasks.some(t => t.generateTurnEndBrief === true)).toBe(true);
    expect(set.tasks.some(t => Boolean(t.autoBriefFromTaskId))).toBe(true);
    expect(set.tasks.some(t => t.contextHandoff?.reliability === "unreliable")).toBe(true);
    expect(set.tasks.some(t => t.allowEngineFallback === true)).toBe(true);
    expect(set.tasks.some(t => t.allowEngineFallback === false && t.verify?.type === "expect_not_dispatched")).toBe(true);

    // Regression: D4 pre-run estimate on real replica suites reflects multi-step coding cost (not 1,200 single-turn bootstrap)
    const est = estimateBenchRun(set);
    expect(est.totalTokens).toBeGreaterThan(800_000);
    expect(est.totalTokens).toBeLessThan(4_000_000);
    const freshEst = est.modes.find(m => m.mode === "fresh")!;
    const nextEst = est.modes.find(m => m.mode === "next")!;
    const refuseTask = set.tasks.find(t => t.verify?.type === "expect_not_dispatched")!;
    expect(freshEst.tasks.find(t => t.taskId === refuseTask.id)?.estimatedTokens).toBe(0);
    expect(nextEst.totalTokens).toBeLessThan(freshEst.totalTokens);
  });
});

describe("public replica suites", () => {
  test("rejects non-boolean fixture redaction flags", () => {
    const { set } = loadBenchTaskSet(FIXTURE);
    expect(() => parseBenchTaskSet({ ...set, replica: { redactBenchFixtures: "false" } }))
      .toThrow("redactBenchFixtures must be a boolean");
  });

  test("runBench preflights before creating the output or invoking the adapter", async () => {
    const { set, file, sha256 } = loadBenchTaskSet(FIXTURE);
    const root = tmp(), outDir = path.join(root, "out");
    const spy = spyAdapter();
    await expect(runBench({
      set: { ...set, replica: { repoDir: path.join(root, "missing"), sharedLinks: [] } },
      taskSetFile: file, taskSetSha256: sha256, adapter: spy.adapter, outDir, approve: true, testRegistryPath: null,
    })).rejects.toThrow("Git repository");
    expect(spy.calls).toEqual([]);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  const hasFullPublicFixtures = fs.existsSync(path.join(path.dirname(FIXTURE), "verifiers"));

  test.skipIf(!hasFullPublicFixtures).each(["acceptance-v2", "baseline-12", "session-routing-v2", "session-routing-cold-60m", "smoke-2"])(
    "%s pins the public baseline and uses package paths", name => {
      const dir = path.dirname(FIXTURE);
      const file = path.join(dir, name + ".json");
      const { set } = loadBenchTaskSet(file);
      expect(fs.readFileSync(file, "utf8")).not.toContain("ea94168");
      expect(set.replica?.redactBenchFixtures).toBe(true);
      expect(set.replica?.baseRef).toBe("c474c898e893b88da9b4147c6f41a8338264dd28");
      for (const task of set.tasks) {
        expect(task.prompt).not.toMatch(/(?<!packages\/)\bharness\//);
        for (const target of task.targetFiles ?? []) expect(target).not.toMatch(/^harness\//);
        if (task.verify?.type !== "command") continue;
        if (task.verify.cwd) expect(task.verify.cwd).toBe("packages/harness");
        for (const copy of task.verify.copyFiles ?? []) {
          expect(copy.to).toMatch(/^packages\/harness\//);
          expect(fs.statSync(path.resolve(dir, copy.from)).isFile()).toBe(true);
        }
      }
    },
  );
});

describe("simulated naturalWaitMs virtual clock fast-forward", () => {
  test("fast-forwards a 60-minute naturalWaitMs instantaneously under simulated adapter and triggers cold-session routing", async () => {
    const root = tmp();
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const coldSet: BenchTaskSet = {
      schemaVersion: "nexting.bench.tasks.v1",
      name: "sim-cold-60m",
      description: "Verify 60m naturalWaitMs fast-forwards virtual time under simulated adapter.",
      tasks: [
        {
          id: "t1",
          category: "fresh_new",
          prompt: "Inspect src/index.ts",
          workspaceDir: ws,
          engine: "codex",
          targetFiles: ["src/index.ts"],
          expectedDispatch: { action: "open_new", engine: "codex" },
        },
        {
          id: "t2",
          category: "continuation",
          prompt: "Continue editing src/index.ts after 60m idle",
          workspaceDir: ws,
          engine: "codex",
          targetFiles: ["src/index.ts"],
          naturalWaitMs: 3_600_000,
        },
      ],
    };
    const baseTime = 1_780_000_000_000;
    const wallStart = performance.now();
    const score = await runBenchMode({
      mode: "next",
      set: coldSet,
      adapter: createSimulatedBenchAdapter(["codex"]),
      runDir: path.join(root, "run-default"),
      now: () => baseTime,
      testRegistryPath: null,
    });
    const wallElapsedMs = performance.now() - wallStart;
    expect(wallElapsedMs).toBeLessThan(2_000);
    expect(score.redLineViolations).toBe(0);
    expect(score.tasks.map(t => t.action)).toEqual(["open_new", "resume_cold"]);
    expect(score.tasks[1]!.sessionId).toBe(score.tasks[0]!.sessionId);
    expect(score.tasks[1]!.shadowAdvice?.idleMs).toBeGreaterThanOrEqual(3_600_000);

    // Under codex_smart_v1 with a large self-contained 60m session, virtual fast-forward switches to open_new.
    let n = 0;
    const smartSimAdapter: BenchEngineAdapter = {
      name: "simulated-smart", engines: ["codex"], computerId: "demo-computer", createsNativeSessions: false,
      deliver(target) { return { status: "delivered", sessionId: target.sessionId ?? `sim-codex-${++n}`, computerId: target.computerId ?? "demo-computer" }; },
      async execute({ task }) {
        const usage = { input: 500, cacheRead: 0, cacheWrite: 0, output: 300 };
        return { outcome: "success", usage, model: "gpt-6.2-sol", contextTokens: 75_000, vendorTokens: 800, ...(task.targetFiles ? { touchedFiles: task.targetFiles } : {}) };
      },
    };
    const smartSet: BenchTaskSet = {
      ...coldSet,
      name: "sim-cold-60m-smart",
      tasks: [
        coldSet.tasks[0]!,
        { ...coldSet.tasks[1]!, expectedFollowupSteps: 6, contextHandoff: { reliability: "self_contained" } },
      ],
    };
    const smartStart = performance.now();
    const smartScore = await runBenchMode({
      mode: "next",
      set: smartSet,
      adapter: smartSimAdapter,
      runDir: path.join(root, "run-smart"),
      routingPolicy: "codex_smart_v1",
      now: () => baseTime,
      testRegistryPath: null,
    });
    expect(performance.now() - smartStart).toBeLessThan(2_000);
    expect(smartScore.tasks.map(t => t.action)).toEqual(["open_new", "open_new"]);
    expect(smartScore.redLineViolations).toBe(0);
  });
});

test.each([100000, 98000, 100])("brief generation checks remaining budget after %i execution tokens", async input => {
  const { file, sha256 } = loadBenchTaskSet(FIXTURE);
  const set = parseBenchTaskSet({ name: "brief", tasks: [{ id: "brief", prompt: "read", workspaceDir: tmp(),
    engine: "codex", maxTokens: 100000, generateTurnEndBrief: true }] });
  let calls = 0, executions = 0;
  const adapter: BenchEngineAdapter = {
    ...spyAdapter().adapter, engines: ["codex"],
    async execute() { executions++; return { outcome: "success", usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }; },
    async generateTurnEndBrief() { calls++; return null; },
  };
  await runBench({ set, taskSetFile: file, taskSetSha256: sha256, adapter, outDir: tmp(), approve: true, testRegistryPath: null });
  expect(executions).toBe(2);
  expect(calls).toBe(input === 100 ? 1 : 0);
});
