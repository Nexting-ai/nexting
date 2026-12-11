// Dispatch decisions are judged by what the user does next, never by a form: each decision is written down once,
// and kept / handed to someone else / sent back / cancelled / thumbs up or down is read from the ledger.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { decisionRecords, decisionsText, Ledger, SchedulerKernel, Tide, type QuotaSnapshot, type SchedulerEngineId, type StepRunEvent, type StepRunOptions } from "../../src/index.js";

const H = 3_600_000, NOW = 1_780_000_000_000, dirs: string[] = [];
const ORDER = { goal: "按月汇总报表", deliverable: "src/report.ts", done: ["汇总正确"], scope: ["src/**"], askWhen: ["删文件"] };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "sched-dec-")); dirs.push(d); return d; };
const snap = (engine: SchedulerEngineId): QuotaSnapshot => ({ engine, sourceAt: NOW, observedAt: NOW, windows: [{ id: "seven_day", label: "本周", usedPercent: 10, resetsAt: NOW + 72 * H, lengthMinutes: 10080 }] });
const done = (text: string): StepRunEvent => ({ kind: "done", text, usage: null, costUsd: null });
const until = async (fn: () => boolean) => { for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); expect(fn()).toBe(true); };

type Fake = { hold?: boolean; nature?: "返工" | "新要求"; refuse?: boolean; file?: string };
async function setup(fake: Fake = {}) {
  const root = tmp();
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc"), codex: async () => snap("codex"), cursor: async () => snap("cursor") }, () => NOW);
  await tide.refreshAll(true);
  const ledger = new Ledger(fake.file ?? null);
  const calls: StepRunOptions[] = [];
  let refused: SchedulerEngineId | null = null;
  const k = new SchedulerKernel(ledger, tide, {
    root, now: () => NOW,
    run: (o, onEvent) => {
      calls.push(o);
      onEvent({ kind: "text", text: "running" });
      if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(done(JSON.stringify({ title: "汇总", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))), stop() {} };
      if (o.readOnly && /先立一个承诺/.test(o.prompt)) {
        // The first agent asked says it cannot, when the test wants the scheduler itself to move the work.
        if (fake.refuse && (refused === null || refused === o.engine)) { refused = o.engine; return { done: Promise.resolve(done('{"cannot":"无密钥"}')), stop() {} }; }
        return { done: Promise.resolve(done('{"make":"改好","minutes":5,"touch":["src/**"],"given":[]}')), stop() {} };
      }
      if (/你是检查员/.test(o.prompt)) return { done: Promise.resolve(done(fake.nature && /性质/.test(o.prompt) ? `结论：通过\n性质：${fake.nature}\n交回：好了` : "结论：通过\n交回：好")), stop() {} };
      if (fake.hold) { let stop = () => {}; return { done: new Promise<StepRunEvent>((r) => { stop = () => r({ kind: "error", text: "cancelled" } as StepRunEvent); }), stop: () => stop() }; }
      fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), o.prompt.slice(0, 20));
      return { done: Promise.resolve(done("交回：做好了")), stop() {} };
    },
  });
  k.setPrefs({ order: ["codex", "cc", "cursor"], off: SCHEDULER_OFF });
  k.setMode("auto");
  return { k, ledger, calls, root, first: () => refused };
}
const SCHEDULER_OFF = ["antigravity", "dsh", "grok", "hermes", "kimi", "openclaw", "opencode", "pi"] as SchedulerEngineId[];
const status = (k: SchedulerKernel, id: string) => k.works.get(id)?.status;

test("a decision is written down once with who made it and why; left alone and finished = kept", async () => {
  const { k, ledger } = await setup();
  const id = (await k.create("汇总报表")).id;
  await until(() => status(k, id) === "done");
  const rs = decisionRecords(ledger.all());
  expect(rs.length).toBe(1);
  expect([rs[0].workId, rs[0].engine, rs[0].by, rs[0].outcome, rs[0].confirmed]).toEqual([id, k.works.get(id)!.owner, "rule", "kept", undefined]);
  expect(rs[0].why.length).toBeGreaterThan(0);
  // This kernel does not show the deciding agent a snapshot yet, so there are no facts to keep with the decision.
  expect(rs[0].facts).toBeUndefined();
  expect(ledger.all().filter((e) => e.type === "work.decided").length).toBe(1);
  expect(decisionsText(ledger.all())).toMatch(/一共 1 次，有结果的 1 次。\n你没改、收下结果、也没点“派得不对”的 1 次；你换了人的 0 次/);
});

test("named by the user = not judged; named by the user's own agent = recorded under its name and judged", async () => {
  const { k, ledger } = await setup();
  const mine = (await k.create("我自己指定的", undefined, ["cc"])).id;
  await until(() => status(k, mine) === "done");
  const agents = (await k.create("我的 Agent 定的", undefined, ["cc"], { decidedBy: "Claude Code" })).id;
  await until(() => status(k, agents) === "done");
  const rs = decisionRecords(ledger.all());
  expect([rs.find((r) => r.workId === mine)!.by, rs.find((r) => r.workId === agents)!.by]).toEqual(["you", "Claude Code"]);
  expect(decisionsText(ledger.all())).toMatch(/一共 1 次/);
});

test("the user hands it to someone else while it runs: changed during, who they chose is kept, the same request runs again with them", async () => {
  const { k, ledger, calls } = await setup({ hold: true });
  const id = (await k.create("汇总报表")).id;
  await until(() => k.works.get(id)?.steps.some((s) => s.status === "run") === true);
  const was = k.works.get(id)!.owner!;
  const to: SchedulerEngineId = was === "cc" ? "codex" : "cc";
  expect(await k.changeOwner(id, was)).toBeNull();
  const nw = (await k.changeOwner(id, to))!;
  expect([status(k, id), k.works.get(nw.id)!.replaces, k.works.get(nw.id)!.prefer]).toEqual(["cancelled", id, [to]]);
  await until(() => calls.some((c) => c.engine === to && !c.readOnly));
  const rs = decisionRecords(ledger.all());
  const first = rs.find((r) => r.workId === id)!;
  expect([first.engine, first.by, first.outcome, first.changedWhen, first.to]).toEqual([was, "rule", "changed", "during", { engine: to }]);
  expect(rs.find((r) => r.workId === nw.id)!.by).toBe("you");
  expect(decisionsText(ledger.all())).toMatch(/程序按规则：交给 .+。你换了人，换成 /);
  k.cancel(nw.id);
});

test("where the user confirms each plan: go on the plan as shown is recorded; a hand-over before it starts is changed before; after it finished is changed after", async () => {
  const a = await setup();
  a.k.setMode("confirm");
  const id = (await a.k.create("第一件")).id;
  await until(() => status(a.k, id) === "planned");
  expect(a.k.go(id)).toBe(true);
  await until(() => status(a.k, id) === "done");
  const r = decisionRecords(a.ledger.all())[0];
  expect([r.confirmed, r.outcome]).toEqual([true, "kept"]);
  const to: SchedulerEngineId = a.k.works.get(id)!.owner === "cc" ? "codex" : "cc";
  const again = (await a.k.changeOwner(id, to))!;
  await until(() => status(a.k, again.id) === "planned");
  const r2 = decisionRecords(a.ledger.all()).find((x) => x.workId === id)!;
  expect([r2.outcome, r2.changedWhen, r2.to, status(a.k, id)]).toEqual(["changed", "after", { engine: to }, "done"]);

  const b = await setup();
  b.k.setMode("confirm");
  const id2 = (await b.k.create("第二件")).id;
  await until(() => status(b.k, id2) === "planned");
  const to2: SchedulerEngineId = b.k.works.get(id2)!.owner === "cc" ? "codex" : "cc";
  await b.k.changeOwner(id2, to2);
  const r3 = decisionRecords(b.ledger.all()).find((x) => x.workId === id2)!;
  expect([r3.outcome, r3.changedWhen, r3.confirmed]).toEqual(["changed", "before", undefined]);
});

test("thumbs on the dispatch: up, down with who they would rather have had, taking it back; a thumbs down is not counted as content", async () => {
  const { k, ledger } = await setup();
  const id = (await k.create("汇总报表")).id;
  expect(k.rateDispatch("nope", "up")).toBe(false);
  await until(() => status(k, id) === "done");
  const owner = k.works.get(id)!.owner!;
  const other: SchedulerEngineId = owner === "cc" ? "codex" : "cc";
  expect(k.rateDispatch(id, "up")).toBe(true);
  expect([k.works.get(id)!.routeRating, decisionRecords(ledger.all())[0].rating]).toEqual(["up", "up"]);
  k.rateDispatch(id, "down", other);
  const r = decisionRecords(ledger.all())[0];
  expect([r.outcome, r.rating, r.want, k.works.get(id)!.routeWant]).toEqual(["kept", "down", other, other]);
  const text = decisionsText(ledger.all());
  expect(text).toMatch(/也没点“派得不对”的 0 次/);
  expect(text).toMatch(/你点过评价的 1 次：派得对 0 次，派得不对 1 次。/);
  // Naming the agent that already had it is not a preference for someone else.
  k.rateDispatch(id, "down", owner);
  expect(k.works.get(id)!.routeWant).toBeUndefined();
  k.rateDispatch(id, null);
  expect([k.works.get(id)!.routeRating, decisionRecords(ledger.all())[0].rating]).toEqual([undefined, undefined]);
});

test("coming back on finished work counts against the decision only when the reviewer reads it as rework", async () => {
  for (const [nature, want] of [["返工", "sent_back"], ["新要求", "kept"]] as const) {
    const { k, ledger } = await setup({ nature });
    const id = (await k.create("汇总报表")).id;
    await until(() => status(k, id) === "done");
    expect(k.followUp(id, "这里再改一下")).toBe(true);
    await until(() => status(k, id) === "done" && decisionRecords(ledger.all())[0].outcome !== "open");
    const r = decisionRecords(ledger.all())[0];
    expect([nature, r.followups, r.outcome]).toEqual([nature, 1, want]);
  }
});

test("when the scheduler itself moves the work because the chosen agent cannot do it, the first decision is not counted as content", async () => {
  const { k, ledger, first } = await setup({ refuse: true });
  const id = (await k.create("汇总报表")).id;
  await until(() => status(k, id) === "done");
  const r = decisionRecords(ledger.all())[0];
  expect(first()).not.toBeNull();
  expect([r.engine, r.moved, r.moved !== r.engine]).toEqual([first(), k.works.get(id)!.owner, true]);
  const text = decisionsText(ledger.all());
  expect(text).toMatch(/也没点“派得不对”的 0 次/);
  expect(text).toMatch(/另有 1 次是程序中途自己换了人/);
});

test("the record survives a restart from the ledger file, and a malformed rating row is not replayed", async () => {
  const file = path.join(tmp(), "ledger.jsonl");
  const { k } = await setup({ file });
  const id = (await k.create("汇总报表")).id;
  await until(() => status(k, id) === "done");
  const other: SchedulerEngineId = k.works.get(id)!.owner === "cc" ? "codex" : "cc";
  k.rateDispatch(id, "down", other);
  const before = decisionRecords(new Ledger(file).all());
  fs.appendFileSync(file, `${JSON.stringify({ seq: 9_999, at: NOW, type: "work.rated", id, rating: "sideways", engine: "cc" })}\n`);
  const reread = new Ledger(file);
  expect(reread.all().some((e) => e.type === "work.rated" && e.rating === "sideways")).toBe(false);
  expect(decisionRecords(reread.all())).toEqual(before);
  const k2 = new SchedulerKernel(reread, new Tide(new Ledger(null), {}, () => NOW), { root: path.dirname(file), run: () => { throw new Error("must not run"); } });
  expect([k2.works.get(id)!.decided, k2.works.get(id)!.routeRating, k2.works.get(id)!.routeWant]).toEqual([true, "down", other]);
});
