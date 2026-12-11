import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  Ledger,
  markDir,
  SchedulerKernel,
  summarizeAgentFacts,
  Tide,
  verifyStep,
  withReview,
  type AgentFactWorkLike,
  type Proposal,
} from "../../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("summarizeAgentFacts separates first-pass rate by task kind and reports full end-to-end cost including review and rework", () => {
  const works: AgentFactWorkLike[] = [
    // Clean first-pass code work by codex
    {
      status: "done",
      owner: "codex",
      createdAt: 1_000,
      used: 120_000,
      pledge: { keptAt: 181_000 }, // 180s = 3.0 min
      steps: [
        { kind: "code", status: "done", usage: { input: 30_000, cacheRead: 10_000, cacheWrite: 0, output: 10_000 }, startedAt: 20_000, endedAt: 110_000 },
        { kind: "review", status: "done", check: { pass: true }, usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 5_000 }, startedAt: 115_000, endedAt: 180_000 },
      ],
    },
    // Reworked code work by codex (review failed -> redo -> review passed)
    {
      status: "done",
      owner: "codex",
      createdAt: 200_000,
      used: 300_000,
      pledge: { keptAt: 620_000 }, // 420s = 7.0 min
      steps: [
        { kind: "code", status: "done", usage: { input: 40_000, cacheRead: 0, cacheWrite: 0, output: 10_000 }, startedAt: 210_000, endedAt: 320_000 },
        { kind: "review", status: "done", check: { pass: false }, usage: { input: 25_000, cacheRead: 0, cacheWrite: 0, output: 5_000 }, startedAt: 325_000, endedAt: 380_000 },
        { kind: "code", status: "done", origin: "redo", usage: { input: 50_000, cacheRead: 0, cacheWrite: 0, output: 10_000 }, startedAt: 390_000, endedAt: 540_000 },
        { kind: "review", status: "done", check: { pass: true }, usage: { input: 25_000, cacheRead: 0, cacheWrite: 0, output: 5_000 }, startedAt: 545_000, endedAt: 620_000 },
      ],
    },
    // Clean first-pass research work by codex
    {
      status: "done",
      owner: "codex",
      createdAt: 700_000,
      used: 90_000,
      pledge: { keptAt: 820_000 }, // 120s = 2.0 min
      steps: [
        { kind: "research", status: "done", usage: { input: 35_000, cacheRead: 0, cacheWrite: 0, output: 5_000 }, startedAt: 710_000, endedAt: 810_000 },
      ],
    },
    // Failed code work by grok (counts in byKind.total, not done or firstPass)
    {
      status: "failed",
      owner: "grok",
      createdAt: 900_000,
      used: 80_000,
      steps: [{ kind: "code", status: "failed", startedAt: 905_000, endedAt: 960_000 }],
    },
    // User sent back as rework on follow-up -> done, not firstPass
    {
      status: "done",
      owner: "grok",
      createdAt: 1_000_000,
      used: 150_000,
      steps: [
        { kind: "code", status: "done", usage: { input: 30_000, cacheRead: 0, cacheWrite: 0, output: 10_000 }, startedAt: 1_010_000, endedAt: 1_070_000 },
        { kind: "code", status: "done", nature: "返工", usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 10_000 }, startedAt: 1_080_000, endedAt: 1_180_000 },
      ],
    },
    // In-flight work is ignored
    {
      status: "running",
      owner: "codex",
      createdAt: 2_000_000,
      used: 10_000,
      steps: [{ kind: "code", status: "run" }],
    },
  ];

  const facts = summarizeAgentFacts(works);
  expect(facts.codex).toEqual({
    byKind: {
      code: { total: 2, done: 2, firstPass: 1, firstPassRate: 0.5 },
      research: { total: 1, done: 1, firstPass: 1, firstPassRate: 1 },
    },
    endToEnd: {
      completedWorks: 3,
      reworkedWorks: 1,
      avgDurationMs: 240_000, // (180k + 420k + 120k) / 3
      avgTotalTokens: 170_000, // (120k + 300k + 90k) / 3
      avgWorkOnlyTokens: 66_667, // (50k + 110k + 40k) / 3
      avgSteps: 2.3, // (2 + 4 + 1) / 3
    },
  });

  expect(facts.grok).toEqual({
    byKind: {
      code: { total: 2, done: 1, firstPass: 0, firstPassRate: 0 },
    },
    endToEnd: {
      completedWorks: 1,
      reworkedWorks: 1,
      avgDurationMs: 180_000, // 1_180_000 - 1_000_000
      avgTotalTokens: 150_000,
      avgWorkOnlyTokens: 70_000,
      avgSteps: 2,
    },
  });
});

test("verifyStep does not flag read-only work (explicit empty scope) as empty diff", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sched-ro-"));
  dirs.push(repo);
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "auth.ts"), "export const ok = true;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const before = await markDir(repo, true);

  // Explicit empty scope (read-only order): no file change is expected and must not trigger false rework.
  const roResult = await verifyStep({
    kind: "code",
    workdir: repo,
    useGit: true,
    before,
    brief: "Explain why auth.ts returns 403 without modifying files",
    acceptance: "Root cause explained referencing auth.ts",
    out: "auth.ts checks the token header.",
    scope: [],
  });
  expect(roResult.problems).not.toContain("改动为空");
  expect(roResult.ok).toBe(true);

  // Non-empty scope still requires actual edits.
  const rwResult = await verifyStep({
    kind: "code",
    workdir: repo,
    useGit: true,
    before,
    brief: "Fix auth.ts",
    acceptance: "auth.ts updated",
    out: "Done",
    scope: ["auth.ts"],
  });
  expect(rwResult.problems).toContain("改动为空");
  expect(rwResult.ok).toBe(false);
});

test("withReview skips extra review only for explicit read-only single-step small research/plan tasks", () => {
  const readOnlySmall: Proposal = {
    title: "Explain 403 root cause",
    order: { goal: "Explain 403", deliverable: "Short explanation", done: ["Cause explained"], scope: [], askWhen: [] },
    steps: [{ act: "Investigate auth.ts", kind: "research", size: "S", brief: "Read auth.ts", inputs: [], acceptance: "Explain why 403 happens" }],
  };
  expect(withReview(readOnlySmall).steps.map((s) => s.kind)).toEqual(["research"]);

  const codeSmall: Proposal = {
    title: "Fix bug",
    order: { goal: "Fix auth", deliverable: "auth.ts", done: ["Tests pass"], scope: ["auth.ts"], askWhen: [] },
    steps: [{ act: "Fix auth.ts", kind: "code", size: "S", brief: "Edit auth.ts", inputs: [], acceptance: "Tests pass" }],
  };
  expect(withReview(codeSmall).steps.map((s) => s.kind)).toEqual(["code", "review"]);

  const largeResearch: Proposal = {
    title: "Deep audit",
    order: { goal: "Audit module", deliverable: "Report", done: ["Complete"], scope: [], askWhen: [] },
    steps: [{ act: "Audit module", kind: "research", size: "M", brief: "Audit all files", inputs: [], acceptance: "Full audit" }],
  };
  expect(withReview(largeResearch).steps.map((s) => s.kind)).toEqual(["research", "review"]);
});

test("kernel.trust penalizes reworked works instead of counting them as clean first-pass adoptions", () => {
  const ledger = new Ledger(null);
  const now = 1_780_000_000_000;
  // Reconstruct two completed works in the ledger: one clean first-pass (codex), one reworked (grok).
  ledger.append("work.created", { id: "w1", text: "clean", cwd: "", workdir: "", prefer: ["codex"] }, now);
  ledger.append("work.steps", { id: "w1", steps: [{ id: "s1", i: 0, act: "code", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a", status: "wait" }] }, now + 1);
  ledger.append("step.started", { id: "w1", stepId: "s1", engine: "codex" }, now + 2);
  ledger.append("step.done", { id: "w1", stepId: "s1", out: "done" }, now + 3);
  ledger.append("work.done", { id: "w1" }, now + 4);

  ledger.append("work.created", { id: "w2", text: "reworked", cwd: "", workdir: "", prefer: ["grok"] }, now + 10);
  ledger.append("work.steps", {
    id: "w2",
    steps: [
      { id: "s1", i: 0, act: "code", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a", status: "wait" },
      { id: "s2", i: 1, act: "review", kind: "review", size: "S", brief: "r", inputs: [0], acceptance: "ok", status: "wait" },
      { id: "s3", i: 2, act: "redo", kind: "code", size: "S", brief: "b2", inputs: [], acceptance: "a", status: "wait", origin: "redo" },
    ],
  }, now + 11);
  ledger.append("step.started", { id: "w2", stepId: "s1", engine: "grok" }, now + 12);
  ledger.append("step.done", { id: "w2", stepId: "s1", out: "v1" }, now + 13);
  ledger.append("step.started", { id: "w2", stepId: "s2", engine: "codex" }, now + 14);
  ledger.append("step.done", { id: "w2", stepId: "s2", out: "bad", check: { pass: false, problems: ["missing test"] } }, now + 15);
  ledger.append("step.started", { id: "w2", stepId: "s3", engine: "grok" }, now + 16);
  ledger.append("step.done", { id: "w2", stepId: "s3", out: "v2" }, now + 17);
  ledger.append("work.done", { id: "w2" }, now + 18);

  const kernel = new SchedulerKernel(ledger, new Tide(new Ledger(null), {}, () => now), {
    root: os.tmpdir(),
    run: () => { throw new Error("must not run"); },
  });
  const trust = kernel.trust();
  expect(trust.code?.codex).toEqual({ adopt: 1, total: 1 });
  expect(trust.code?.grok).toEqual({ adopt: 0, total: 1 });
});
