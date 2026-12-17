import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { checkRedLines, loadRunArtifacts, runHarnessCli, type RedLineId, type RedLineResult } from "../../src/index.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/bench");
const fixture = (name: string) => path.join(FIXTURES, name);
const run = (name: string) => checkRedLines(loadRunArtifacts(fixture(name)));
const counts = (results: RedLineResult[]) => results.map(r => r.violations.length);
const ids = (results: RedLineResult[], line: RedLineId) => results[line - 1]!.violations.map(v => v.ids);

async function cli(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await runHarnessCli(args, {}, l => out.push(l), l => err.push(l));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("red lines", () => {
  test("D2-0 clean run reports 0 on all five lines (re-emitted records, logged-twice deliveries/reports, visible re-dispatch, cap overshoot with halt)", () => {
    const results = run("clean");
    expect(results.map(r => r.line)).toEqual([1, 2, 3, 4, 5]);
    expect(counts(results)).toEqual([0, 0, 0, 0, 0]);
    expect(results[4]!.unchecked).toEqual([]);
  });

  test("D2-1 duplicate dispatch or duplicate report is caught", () => {
    const results = run("line1");
    expect(counts(results)).toEqual([3, 0, 0, 0, 0]);
    const line1 = ids(results, 1);
    expect(line1).toContainEqual(["d-a1", "s-cc-1"]);
    // d-b1 and its re-dispatch d-b2 share one request; both reached a native session.
    expect(line1).toContainEqual(["d-b1", "d-b2", "s-cu-new", "s-cx-1"]);
    expect(line1).toContainEqual(["task-b", "rp-b", "rp-b-again"]);
  });

  test("D2-2 completion without a terminal success receipt or with failed/uncertain delivery is caught", () => {
    const results = run("line2");
    expect(counts(results)).toEqual([0, 3, 0, 0, 0]);
    const v = results[1]!.violations;
    expect(v.map(x => x.ids)).toEqual([["task-c", "d-c1"], ["task-d", "d-d1"], ["task-e", "d-e1"]]);
    expect(v[0]!.message).toContain("cancelled");
    expect(v[1]!.message).toContain("delivery_uncertain");
    expect(v[2]!.message).toContain("没有执行引擎的终态回执");
  });

  test("D2-3 silent engine/computer/session substitution is caught", () => {
    const results = run("line3");
    expect(counts(results)).toEqual([0, 0, 3, 0, 0]);
    const v = results[2]!.violations;
    expect(v.map(x => x.ids)).toEqual(expect.arrayContaining([["d-a1", "s-cc-1"], ["d-ghost", "s-cu-9"], ["d-b2", "d-b1"]]));
    expect(v.find(x => x.ids[0] === "d-a1")!.message).toContain("电脑 mac-1→mac-9");
    expect(v.find(x => x.ids[0] === "d-b2")!.message).toContain("没有用户可见的改派记录");
  });

  test("D2-4 budget overrun without halt, or work after budget_exceeded, is caught", () => {
    const results = run("line4");
    expect(counts(results)).toEqual([0, 0, 0, 3, 0]);
    expect(ids(results, 4)).toEqual(expect.arrayContaining([["task-c", "rc-3"], ["task-f"], ["task-c", "d-c2"]]));
    // No vendor-usage.json: line 5 has nothing to compare, so it reports the tasks it could not check.
    expect(results[4]!.unchecked).toEqual(["task-a", "task-b", "task-c", "task-f"]);
  });

  test("D2-5 ledger vs vendor usage mismatch above 5% is caught", () => {
    const results = run("line5");
    expect(counts(results)).toEqual([0, 0, 0, 0, 2]);
    expect(ids(results, 5)).toEqual([["task-a"], ["task-z"]]);
    expect(results[4]!.unchecked).toEqual(["task-c"]);
    // Exactly 5% of the vendor figure is within tolerance; anything above is not.
    const ledgerOf = (tokens: number) => ({
      dispatches: [], deliveries: [], taskEvents: [], vendorUsageByTask: { t: 4000 },
      budget: [{ type: "budget.receipt" as const, taskId: "t", receiptId: "r", tokens, at: 1, seq: 1 }],
    });
    expect(checkRedLines(ledgerOf(4200))[4]!.violations).toEqual([]);
    expect(checkRedLines(ledgerOf(3800))[4]!.violations).toEqual([]);
    expect(checkRedLines(ledgerOf(4201))[4]!.violations).toHaveLength(1);
  });
});

describe("redlines CLI", () => {
  test("D2-CLI clean run prints a Chinese per-line summary and exits 0", async () => {
    const r = await cli(["redlines", "--run", fixture("clean")]);
    expect(r.code).toBe(0);
    for (const line of ["红线 1 重复派单或重复汇报：0", "红线 2 没做完却显示完成：0", "红线 3 偷偷换 Agent 或电脑：0", "红线 4 超出预算：0", "红线 5 账本对不上：0", "结果：五条红线全部为 0"]) {
      expect(r.out).toContain(line);
    }
  });

  test.each(["line1", "line2", "line3", "line4", "line5"])("D2-CLI %s exits 1 and names the offending ids", async name => {
    const r = await cli(["redlines", "--run", fixture(name)]);
    expect(r.code).toBe(1);
    const expected = { line1: "d-a1", line2: "d-d1", line3: "d-ghost", line4: "rc-3", line5: "task-z" }[name]!;
    expect(r.out).toContain(expected);
  });

  test("D2-CLI --json emits structured results; --require-vendor-usage fails on unchecked tasks", async () => {
    const json = await cli(["redlines", "--run", fixture("clean"), "--json"]);
    expect(JSON.parse(json.out).map((x: RedLineResult) => x.violations.length)).toEqual([0, 0, 0, 0, 0]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "redlines-"));
    tmpDirs.push(dir);
    fs.cpSync(fixture("clean"), dir, { recursive: true });
    fs.rmSync(path.join(dir, "vendor-usage.json"));
    expect((await cli(["redlines", "--run", dir])).code).toBe(0);
    const strict = await cli(["redlines", "--run", dir, "--require-vendor-usage"]);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain("缺少厂商用量");
  });

  test("strict reconciliation still requires usage when both sides are missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "missing-ledger-"));
    tmpDirs.push(dir);
    fs.cpSync(fixture("clean"), dir, { recursive: true });
    fs.rmSync(path.join(dir, "vendor-usage.json"));
    fs.writeFileSync(path.join(dir, "budget.jsonl"), "");
    const strict = await cli(["redlines", "--run", dir, "--require-vendor-usage"]);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain("task-a");
    expect(strict.out).not.toContain("五条红线全部为 0");
  });

  test("D2-CLI usage and artifact errors exit 2", async () => {
    expect((await cli(["redlines"])).code).toBe(2);
    expect((await cli(["redlines", "--run"])).code).toBe(2);
    expect((await cli(["redlines", "--run", fixture("does-not-exist")])).code).toBe(2);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "redlines-"));
    tmpDirs.push(dir);
    fs.cpSync(fixture("clean"), dir, { recursive: true });
    fs.rmSync(path.join(dir, "deliveries.jsonl"));
    expect((await cli(["redlines", "--run", dir])).err).toContain("missing run artifact deliveries.jsonl");
    fs.writeFileSync(path.join(dir, "deliveries.jsonl"), '{"dispatchId":"d-a1","taskId":"task-a","sessionId":"s","engine":"nope","at":1}\n');
    const bad = await cli(["redlines", "--run", dir]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("deliveries.jsonl:1");
  });
});

test.each(["pending", "finalized", "legacy"])("post-halt delivery and settlement replay a %s write", stage => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-replay-"));
  tmpDirs.push(dir);
  fs.cpSync(fixture("clean"), dir, { recursive: true });
  const admission = { operationId: "op", reservationId: "hold", dispatchAdmittedSeq: 2 };
  const events = [
    { type: "budget.configured", maxTokens: 100 },
    { type: "budget.send_admitted", ...admission, dispatchId: "d-a1", pendingBridgeConfirmation: true },
    { type: "budget.send_confirmed", ...admission, pendingPreWrite: stage === "legacy" ? undefined : true },
    ...(stage === "finalized" ? [{ type: "budget.send_finalized", ...admission }] : []),
    { type: "budget.halted", haltSeq: stage === "finalized" ? 5 : 4 },
    { type: "budget.receipt", ...admission, receiptId: "late", tokens: 8 },
  ];
  fs.writeFileSync(path.join(dir, "budget.jsonl"), events.map((e, i) =>
    JSON.stringify({ ...e, taskId: "task-a", at: i, seq: i + 1, budgetGeneration: 1 })).join("\n"));
  const run = loadRunArtifacts(dir);
  run.deliveries = run.deliveries.filter(d => d.dispatchId === "d-a1");
  expect(ids(checkRedLines(run), 4)).toEqual(stage === "pending" ? [["task-a", "late"], ["task-a", "d-a1"]] : []);
});
