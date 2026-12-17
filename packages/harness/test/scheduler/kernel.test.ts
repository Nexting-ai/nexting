import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { allocate, changedFiles, cleanScope, fallbackDraft, inScope, keepRecord, Ledger, markDir, parseOrder, parsePledge, parseProposal, parseRevision, parseVerdict, PRIOR_FIT, READONLY_CONFINED_ENGINES, refs, SCHEDULER_ENGINES, SchedulerKernel, scopesOverlap, Tide, verifyStep, withReview, workspaceLockRoot, type BillingRoutes, type QuotaSnapshot, type SchedulerEngineId, type StepRunEvent, type StepRunOptions } from "../../src/index.js";
import { decodePathBytesKey, escapeScopeLiteral, parseNonStandardIndexEntriesBytes, parsePorcelainZBytes, relativeIfSameOrUnder, workTargetsOverlap } from "../../src/scheduler/verify.js";

const H = 3_600_000, NOW = 1_780_000_000_000, dirs: string[] = [], wsDirs: string[] = [], ORDER = { goal: "按月汇总报表", deliverable: "src/report.ts", done: ["汇总正确"], scope: ["src/**"], askWhen: ["删文件"] };
afterEach(() => { wsDirs.splice(0); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "sched-")); dirs.push(d); return d; };
const wsTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "sched-ws-")); dirs.push(d); wsDirs.push(d); return d; };
const snap = (engine: SchedulerEngineId, five: number | null, week: number, fiveReset = 2 * H, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({ engine, sourceAt: NOW, observedAt: NOW, ...extra, windows: [...(five === null ? [] : [{ id: "five_hour", label: "5 小时", usedPercent: five, resetsAt: NOW + fiveReset, lengthMinutes: 300 }]), { id: "seven_day", label: "本周", usedPercent: week, resetsAt: NOW + 72 * H, lengthMinutes: 10080 }] });
const done = (text: string, input = 0): StepRunEvent => ({ kind: "done", text, usage: input ? { input, cacheRead: 10, cacheWrite: 0, output: 10 } : null, costUsd: null });
const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); expect(fn()).toBe(true); };
async function setup(reply: (o: StepRunOptions, n: number) => StepRunEvent | Promise<StepRunEvent>, opt: { file?: string | null; now?: () => number; budget?: number } = {}) {
  const root = tmp(), tide = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10), cursor: async () => snap("cursor", 10, 10) }, opt.now ?? (() => NOW));
  await tide.refreshAll(true);
  const calls: StepRunOptions[] = [], k = new SchedulerKernel(new Ledger(opt.file ?? null), tide, { root, allowedRoots: wsDirs, now: opt.now ?? (() => NOW), limits: opt.budget ? { budget: opt.budget } : undefined, run: (o, onEvent) => { onEvent({ kind: "text", text: "running" }); return { done: Promise.resolve(reply(o, calls.push(o) - 1)), stop() {} }; } });
  k.setMode("auto"); return { k, calls, root, tide };
}

test("ledger skips torn crash lines and kernel marks interrupted runs retryable without silent resume", async () => {
  const dir = tmp(), file = path.join(dir, "events.jsonl"), l1 = new Ledger(file), seen: number[] = [], unsub = l1.subscribe((e) => seen.push(e.seq));
  l1.append("a", { v: 1 }, NOW); unsub(); fs.appendFileSync(file, '{"seq":2,"broken');
  const l2 = new Ledger(file);
  expect([l2.all().map((e) => e.seq), seen]).toEqual([[1], [1]]);
  l2.append("b", { v: 2 }, NOW);
  expect(new Ledger(file).all().map((e) => [e.seq, e.type])).toEqual([[1, "a"], [2, "b"]]);
  const runFile = path.join(dir, "kernel.jsonl"), { k } = await setup((o) => o.readOnly && /写一张工单/.test(o.prompt) ? done(JSON.stringify({ title: "t", order: ORDER, steps: [{ act: "写代码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] })) : o.readOnly ? done("") : new Promise<StepRunEvent>(() => {}), { file: runFile });
  const w = await k.create("任务一"); await until(() => k.works.get(w.id)?.steps[0]?.status === "run");
  const recovered = new SchedulerKernel(new Ledger(runFile), new Tide(new Ledger(null), {}, () => NOW), { root: dir, run: () => { throw new Error("must not auto-run"); } }), snapView = recovered.snapshot();
  expect([snapView.works[0].status, snapView.works[0].steps[0].status, /重启/.test(snapView.works[0].error ?? "")]).toEqual(["failed", "failed", true]);
  snapView.works[0].title = "mutated"; expect(recovered.works.get(w.id)!.title).toBe("t");
});

test("order sanitizes traversal, injects review before external, parses verdicts and verifies git diffs", async () => {
  expect([parseOrder({ goal: "g", deliverable: "d", done: ["x"], scope: ["./src/", "../secret", "/etc/hosts", "/repo/sub/a.ts", "~/k"], askWhen: "ask" }, "/repo")!.scope, cleanScope(".")]).toEqual([["src", "sub/a.ts"], "**"]);
  expect([inScope("src/a.ts", ["src/**/*.ts"]), inScope("src/sub/a.ts", ["src/**/*.ts"]), inScope("other/a.ts", ["src/**/*.ts"])]).toEqual([true, true, false]);
  const prop = withReview({ title: "t", steps: [{ act: "写", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }, { act: "推送", kind: "external", size: "S", brief: "b", inputs: [0], acceptance: "a" }] });
  expect(prop.steps.map((s) => [s.kind, s.inputs, !!s.byCode])).toEqual([["code", [], false], ["review", [0], true], ["external", [0], false]]);
  expect([parseVerdict("看着还行吧"), parseVerdict("结论：不通过\n- src/a.ts：漏判空\n- 需要你定：文案风格\n交回：一处问题"), parseVerdict("结论：不通过\n- 需要你定：按钮颜色\n交回：无硬伤")?.pass]).toEqual([null, { pass: false, problems: ["src/a.ts：漏判空"], asks: ["文案风格"] }, true]);
  const repo = tmp(), git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  git("init", "-q"); fs.writeFileSync(path.join(repo, "a.ts"), "1\n"); git("add", "."); git("commit", "-qm", "init");
  const before = await markDir(repo, true);
  expect((await verifyStep({ kind: "code", workdir: repo, useGit: true, before, brief: "", acceptance: "src/out.ts", out: "" })).problems).toEqual(["改动为空", "src/out.ts 不存在"]);
  fs.writeFileSync(path.join(repo, "a.ts"), "2\n"); expect(await changedFiles(repo, true, before)).toEqual(["a.ts"]);
  wsDirs.push(repo);
  for (const action of ["修改", "创建", "删除"]) {
    fs.writeFileSync(path.join(repo, "a.ts"), "1\n");
    expect(git("status", "--porcelain").toString()).toBe("");
    const acceptance = action + " a.ts";
    const { k } = await setup(o => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: acceptance,
        order: { ...ORDER, scope: ["a.ts"], deliverable: "a.ts", done: [acceptance] },
        steps: [{ act: acceptance, kind: "code", size: "S", brief: acceptance, inputs: [], acceptance }] }));
      if (o.readOnly) return done(/你是检查员/.test(o.prompt) ? "结论：通过" : "");
      if (action === "删除") fs.unlinkSync(path.join(repo, "a.ts"));
      else fs.writeFileSync(path.join(repo, "a.ts"), "updated");
      return done("交回：完成");
    });
    try {
      const work = await k.create(acceptance, repo);
      await vi.waitFor(() => expect(work.steps[0]?.verify?.ok, work.error).toBe(action !== "创建"));
      if (action === "创建") expect(work.steps[0].verify?.facts.join()).toContain("目标文件已存在");
    } finally { await k.shutdown(); }
  }
});

test("prior fit covers all 11 engines; tide manages holds, retryAfterMs, sourceMode, wake, and shadow-price allocation", async () => {
  for (const kind of Object.keys(PRIOR_FIT) as (keyof typeof PRIOR_FIT)[]) expect(Object.keys(PRIOR_FIT[kind]).sort()).toEqual([...SCHEDULER_ENGINES].sort());
  let now = NOW, calls = 0, ccSnap = snap("cc", 20, 20, 0.5 * H, { sourceMode: "subscription" });
  const tide = new Tide(new Ledger(null), { cc: async () => ccSnap, codex: async () => (calls++, { engine: "codex", windows: [], sourceMode: "subscription", sourceAt: null, observedAt: now, error: "429", retryAfterMs: 300_000 }), opencode: async () => ({ engine: "opencode", windows: [], sourceMode: "byok", sourceAt: now, observedAt: now }) }, () => now);
  await tide.refreshAll(true); await tide.refresh("codex", true);
  expect([calls, tide.view().find((x) => x.engine === "opencode")?.sourceMode, tide.view().find((x) => x.engine === "cc")?.sourceMode]).toEqual([1, "byok", "subscription"]);
  const hold = tide.hold("cc", "s1", "L"); expect(tide.view().find((x) => x.engine === "cc")!.windows[0].effective).toBe(68);
  now += 60_000; tide.endHold(hold.id); now += 60_000; ccSnap = { ...snap("cc", 30, 20, 0.5 * H, { sourceMode: "subscription" }), sourceAt: now, observedAt: now };
  await tide.ensure("cc", 0); expect(tide.view().find((x) => x.engine === "cc")!.windows[0].held).toBe(0);
  tide.observeFromEngine("cc", [{ id: "five_hour", usedPercent: 85, resetsAt: now + 20 * 60_000, rejected: false }]); expect(tide.nextRise()).toBe(now + 20 * 60_000);
  now += 20 * 60_000;
  expect(tide.view().find(row => row.engine === "cc")).toMatchObject({ freshness: "stale", windows: [{ refilled: true, remaining: null, effective: null }, {}] });
  const soon = new Tide(new Ledger(null), { cc: async () => snap("cc", 20, 30, 0.4 * H), codex: async () => snap("codex", 20, 60, 4 * H) }, () => NOW), low = new Tide(new Ledger(null), { cc: async () => snap("cc", 85, 40), codex: async () => snap("codex", 96, 40) }, () => NOW);
  await soon.refreshAll(true); await low.refreshAll(true);
  expect([allocate({ kind: "code", size: "M", tide: soon.view(), available: ["cc", "codex"], now: NOW }), allocate({ kind: "write", size: "S", tide: low.view(), inUse: ["cc"], available: ["cc", "codex"], now: NOW }).decision, allocate({ kind: "review", size: "S", tide: soon.view(), exclude: ["cc"], available: ["cc", "codex"], trust: { review: { codex: { adopt: 4, total: 4 } } }, keep: { codex: { total: 2, clean: 2 } }, now: NOW })]).toMatchObject([{ decision: "dispatch", engine: "cc" }, "wait", { decision: "dispatch", engine: "codex" }]);
});

test("model results inside a quota cooldown coalesce into one reading and keep the old timestamp while waiting", async () => {
  vi.useFakeTimers({ now: NOW });
  let balance = "12.30";
  const reader = vi.fn(async (): Promise<QuotaSnapshot> => ({
    engine: "dsh", sourceMode: "byok", accountScope: "a".repeat(64),
    windows: [], balances: [{ currency: "CNY", amount: balance }],
    sourceAt: Date.now(), observedAt: Date.now(),
  }));
  const tide = new Tide(new Ledger(null), { dsh: reader });
  try {
    await tide.refresh("dsh");
    await vi.advanceTimersByTimeAsync(1_000);
    balance = "1.23";
    const first = tide.refreshAfterResult("dsh");
    const second = tide.refreshAfterResult("dsh");
    expect(second).toBe(first);
    for (const view of [tide.view(), tide.view(true)]) {
      expect(view[0]).toMatchObject({ freshness: "stale", sourceAt: NOW, balances: [{ amount: "12.30" }] });
    }

    await vi.advanceTimersByTimeAsync(18_999);
    expect(reader).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(reader).toHaveBeenCalledTimes(2);
    expect(tide.view()[0]).toMatchObject({ freshness: "fresh", sourceAt: NOW + 20_000, balances: [{ amount: "1.23" }] });

    await vi.advanceTimersByTimeAsync(600_000);
    expect(reader).toHaveBeenCalledTimes(2);
  } finally {
    tide.stop();
    vi.useRealTimers();
  }
});

test("quota reads started before a model result leave a follow-up, and account changes cancel it", async () => {
  vi.useFakeTimers({ now: NOW });
  let scope = "a".repeat(64);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  const reader = Object.assign(async (): Promise<QuotaSnapshot> => {
    const startedFor = scope;
    if (++requests === 1) await held;
    return {
      engine: "dsh", sourceMode: "byok", accountScope: startedFor, windows: [],
      balances: [{ currency: "CNY", amount: requests === 1 ? "10.00" : "9.99" }],
      sourceAt: Date.now(), observedAt: Date.now(),
    };
  }, { identifyAccount: async () => scope });
  const tide = new Tide(new Ledger(null), { dsh: reader });
  try {
    const manual = tide.refresh("dsh");
    await vi.advanceTimersByTimeAsync(1_000);
    const pending = tide.refreshAfterResult("dsh");
    release();
    await manual;
    expect(tide.view()[0]?.freshness).toBe("stale");
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    expect(requests).toBe(2);

    const oldScopeRead = tide.refreshAfterResult("dsh");
    await vi.advanceTimersByTimeAsync(1_000);
    scope = "b".repeat(64);
    tide.invalidateAccount("dsh");
    await oldScopeRead;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests).toBe(2);

    const stoppedRead = tide.refreshAfterResult("dsh");
    tide.stop();
    await stoppedRead;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests).toBe(2);
  } finally {
    release();
    tide.stop();
    vi.useRealTimers();
  }
});

test("quota failures retain the same account and cannot restore another account after restart", async () => {
  const ledger = new Ledger(null);
  let scope = "a".repeat(64), fail = false, reads = 0;
  const quota = Object.assign(async (): Promise<QuotaSnapshot> => {
    reads++;
    if (fail) return { engine: "opencode", accountScope: scope, windows: [], observedAt: NOW, sourceAt: null,
      error: "http_503", retryAfterMs: 600_000 };
    return snap("opencode", 48, 21, 2 * H, { accountScope: scope, provider: "OpenCode Go" });
  }, { identifyAccount: async () => scope, displayOnly: true as const });
  const tide = new Tide(ledger, { opencode: quota }, () => NOW);
  await tide.refresh("opencode", true);
  expect(tide.view()[0]).toMatchObject({ freshness: "fresh", provider: "OpenCode Go", windows: [{ usedPercent: 48 }, { usedPercent: 21 }] });
  expect(tide.view(true)[0]?.windows).toEqual([]);
  expect(tide.view()[0]).not.toHaveProperty("accountScope");
  tide.hold("opencode", "old", "M");
  tide.markExhausted("opencode", NOW + H);
  fail = true;
  await tide.refresh("opencode", true);
  expect(tide.view()[0]).toMatchObject({ freshness: "stale", sourceAt: NOW, error: "http_503", exhaustedUntil: NOW + H });
  expect(tide.view()[0]?.windows[0]?.usedPercent).toBe(48);
  await tide.refresh("opencode", true);
  expect(reads).toBe(2);
  const sameAccount = tide.recheckAccount("opencode");
  expect(tide.view()[0]?.windows).toEqual([]);
  await sameAccount;
  expect(tide.view()[0]?.windows[0]?.usedPercent).toBe(48);
  expect(reads).toBe(2);

  scope = "b".repeat(64);
  const switchedAccount = tide.recheckAccount("opencode");
  expect(tide.view()[0]?.windows).toEqual([]);
  await switchedAccount;
  expect(reads).toBe(3);
  expect(tide.view()[0]).toMatchObject({ freshness: "unknown", windows: [], error: "http_503", exhaustedUntil: null, holds: [] });
  tide.stop();
  const restarted = new Tide(ledger, { opencode: quota }, () => NOW);
  expect(restarted.view()[0]).toMatchObject({ freshness: "unknown", windows: [], exhaustedUntil: null, holds: [] });
  restarted.stop();
});

test("pledge lifecycle: owner refusal/disconnect switches owner, premises wait and ask on withdrawal, revisions and late breaches record", async () => {
  expect([refs(["等 p3", "P12", "step1"]), parsePledge('{"cannot":"缺权限"}'), parseRevision("交回：快好了\n改承诺：还要 25 分钟，补边界"), fallbackDraft({ title: "t", text: "x", order: ORDER, sizes: ["S", "M"] }).minutes]).toEqual([["p3", "p12"], { cannot: "缺权限" }, { why: "还要 25 分钟，补边界", minutes: 25 }, 40]);
  let now = NOW, codexDown = true;
  const ws = wsTmp(), { k } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: "接接口", order: ORDER, steps: [{ act: "改代码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "src/a.ts" }] }));
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) return o.engine === "cc" ? done('{"cannot":"无密钥"}') : done('{"make":"接好接口","minutes":10,"touch":["src/a.ts"],"given":["p1 兑现"]}');
    if (/你是检查员/.test(o.prompt)) return done("结论：通过\n交回：好");
    if (o.engine === "codex" && codexDown) { codexDown = false; return { kind: "down", text: "ECONNREFUSED" }; }
    now += 15 * 60_000; fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true }); fs.writeFileSync(path.join(o.cwd, "src", "a.ts"), "ok"); return done("交回：完成");
  }, { now: () => now });
  k.setPrefs({ order: ["cc", "codex", "cursor"], off: [] });
  expect("pledge" in k.makePledge({ who: "外部会话", make: "后端就绪", minutes: 30, cwd: ws, touch: "api/**" })).toBe(true);
  const w = await k.create("接后端", ws); await until(() => k.works.get(w.id)?.status === "queued");
  expect(k.works.get(w.id)!.owner).toBe("codex"); k.dropPledge("p1", "取消接口");
  await until(() => k.works.get(w.id)?.status === "waiting_you");
  const depGate = k.works.get(w.id)!.steps.find((s) => s.status === "you")!; expect(depGate.reason).toBe("dep");
  k.approve(w.id, depGate.id); await until(() => k.works.get(w.id)?.status === "done");
  expect([k.works.get(w.id)!.owner, k.works.get(w.id)!.pledge!.breaches.map((b) => b.kind), keepRecord(k.pledges.values()).cursor]).toEqual(["cursor", ["late"], { total: 1, clean: 0, late: 1, ratio: null }]);
});

test("same-directory overlapping scopes queue sequentially and warm context prefers recent owner", async () => {
  expect([scopesOverlap(["src/**"], ["src/report.ts"]), scopesOverlap(["src/a.ts"], ["src/b.ts"])]).toEqual([true, false]);
  let now = NOW, unblock: ((e: StepRunEvent) => void) | undefined;
  const ws = wsTmp(), { k } = await setup((o) => {
    const first = /甲/.test(o.prompt);
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: first ? "甲" : "乙", order: { ...ORDER, scope: [first ? "src/**" : "src/report.ts"] }, steps: [{ act: first ? "做甲" : "做乙", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    if (/你是检查员/.test(o.prompt)) { expect(o.readOnly).toBe(true); return done("结论：通过"); }
    if (o.readOnly) return done("");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true }); fs.writeFileSync(path.join(o.cwd, "src", first ? "x.ts" : "report.ts"), "1");
    return first ? new Promise<StepRunEvent>((r) => { unblock = r; }) : done("交回：乙好");
  }, { now: () => now });
  k.setPrefs({ order: ["cc", "codex", "cursor"], off: [] });
  const a = await k.create("甲", ws); await until(() => typeof unblock === "function");
  k.setPrefs({ order: ["codex", "cc", "cursor"], off: [] }); now += 30 * 60_000;
  const b = await k.create("乙", ws); await until(() => k.works.get(b.id)?.status === "queued");
  expect([k.works.get(b.id)!.owner, /撞了/.test(k.works.get(b.id)!.steps[0].why ?? "")]).toEqual(["cc", true]);
  unblock!(done("交回：甲好")); await until(() => k.works.get(a.id)?.status === "done" && k.works.get(b.id)?.status === "done");
});

test("blind review rejects up to 2 redo rounds then waits for user approval", async () => {
  const { k } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: "t", steps: [{ act: "写", kind: "write", size: "S", brief: "b", inputs: [], acceptance: "通顺" }] }));
    if (/你是检查员/.test(o.prompt)) { expect(o.readOnly).toBe(true); return done("结论：不通过\n- 缺少总结\n交回：打回"); }
    if (o.readOnly) return done("");
    return done("交回：已写");
  });
  const w = await k.create("写说明"); await until(() => k.works.get(w.id)?.status === "waiting_you");
  const live = k.works.get(w.id)!, gate = live.steps.at(-1)!;
  expect([gate.reason, live.steps.filter((s) => s.origin === "redo" && s.kind === "write").length, live.steps.filter((s) => s.kind === "review").every((s) => s.engine !== live.owner)]).toEqual(["redo_limit", 2, true]);
  k.approve(w.id, gate.id); await until(() => k.works.get(w.id)?.status === "done");
  expect(k.works.get(w.id)!.acceptedDespiteCheck).toBe(true);
});

test("dryrun/confirm modes, budget/scope/external gates, and followUp rework vs new request", async () => {
  const { k } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: "发布", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }, { act: "发版", kind: "external", size: "S", brief: "b", inputs: [0], acceptance: "a" }] }), 90);
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) return done('{"make":"改好","minutes":5,"touch":["src/**"],"given":[]}');
    if (/你是检查员/.test(o.prompt)) return done(/补导出/.test(o.prompt) ? "结论：通过\n性质：新要求\n交回：已补" : /算错了/.test(o.prompt) ? "结论：通过\n性质：返工\n交回：已修" : "结论：通过\n交回：好");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true }); fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), o.prompt.slice(0, 20));
    if (/这一步：改码/.test(o.prompt)) fs.writeFileSync(path.join(o.cwd, "EXTRA.md"), "out");
    return done("交回：做好了");
  }, { budget: 100 });
  k.setMode("dryrun");
  const w = await k.create("汇总并发版"); await until(() => k.works.get(w.id)?.status === "planned");
  k.go(w.id); expect(k.works.get(w.id)!.steps[0].status).toBe("wait");
  k.setMode("confirm"); await until(() => k.works.get(w.id)?.status === "waiting_you");
  for (const expected of ["budget", "scope", undefined] as const) {
    const gate = k.works.get(w.id)!.steps.find((s) => s.status === "you")!;
    expect(gate.reason).toBe(expected); if (expected === "scope") expect(gate.outside).toEqual(["EXTRA.md"]);
    k.approve(w.id, gate.id); await until(() => expected ? k.works.get(w.id)?.status === "waiting_you" : k.works.get(w.id)?.status === "done");
  }
  const owner = k.works.get(w.id)!.owner!;
  expect(k.followUp(w.id, "补导出功能")).toBe(true); await until(() => k.works.get(w.id)?.status === "done");
  expect([k.works.get(w.id)!.steps.at(-1)!.nature, k.trust().code?.[owner]]).toEqual(["新要求", { adopt: 1, total: 1 }]);
  expect(k.followUp(w.id, "汇总公式算错了")).toBe(true); await until(() => k.works.get(w.id)?.status === "done");
  expect([k.works.get(w.id)!.steps.at(-1)!.nature, k.trust().code?.[owner], k.works.get(w.id)!.pledge!.breaches.some((b) => b.kind === "you")]).toEqual(["返工", { adopt: 0, total: 1 }, true]);
});

test("enforces cancel during planning, atomic WIP=2 cap, proposal primitive types, partial setPrefs, pledge given, and strict step retry", async () => {
  const sanitized = parseProposal('{"title":["bad"],"steps":[{"act":"x","kind":["code"],"size":["S"],"inputs":["0"]}]}');
  expect([typeof sanitized.steps[0].kind, sanitized.steps[0].kind, sanitized.steps[0].size, sanitized.steps[0].inputs]).toEqual(["string", "research", "M", []]);

  let releaseQuota!: () => void;
  const quotaGate = new Promise<void>(resolve => { releaseQuota = resolve; });
  const root = tmp(), slowTide = new Tide(new Ledger(null), { cc: async () => (await quotaGate, snap("cc", 10, 10)) }, () => NOW);
  const refreshing = slowTide.refresh("cc", true);
  let releasePlan!: (result: StepRunEvent) => void;
  const planning = new Promise<StepRunEvent>(resolve => { releasePlan = resolve; });
  let spawned = 0;
  let stops = 0;
  const kCancel = new SchedulerKernel(new Ledger(null), slowTide, {
    root, now: () => NOW, readOnlyEngines: ["cc"],
    run: () => { spawned++; return { done: planning, stop() { stops++; } }; },
  });
  const cw = await kCancel.create("取消测试");
  expect(spawned).toBe(1);
  expect(kCancel.retry(cw.id, "explicit_step_on_zero_steps")).toBe(false);
  kCancel.cancel(cw.id);
  releaseQuota();
  releasePlan(done(JSON.stringify({ title: "已取消", steps: [{ act: "不能启动", kind: "research", size: "S" }] })));
  await refreshing;
  await expect(kCancel.create("非法目录", "/etc")).rejects.toThrow("workdir_system_forbidden");
  await kCancel.shutdown();
  expect([kCancel.works.get(cw.id)!.status, spawned, stops]).toEqual(["cancelled", 1, 1]);

  const releases: Array<(e: StepRunEvent) => void> = [];
  let maxConcurrent = 0, active = 0;
  const { k } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: "并发", steps: [{ act: "跑", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    active++; maxConcurrent = Math.max(maxConcurrent, active);
    return new Promise<StepRunEvent>((r) => releases.push((ev) => { active--; r(ev); }));
  });
  k.setPrefs({ order: ["codex", "cc", "cursor"] });
  k.setPrefs({ off: ["grok"] });
  expect([k.prefs.order.slice(0, 3), k.prefs.off]).toEqual([["codex", "cc", "cursor"], ["grok"]]);
  const pm = k.makePledge({ who: "我", make: "准备数据", minutes: 10, cwd: "" });
  expect("pledge" in pm && "pledge" in k.revisePledge(pm.pledge.id, { why: "加前提", given: ["p9"] }) && k.pledges.get(pm.pledge.id)!.given).toEqual(["p9"]);

  await Promise.all([k.create("一"), k.create("二"), k.create("三")]);
  await until(() => releases.length === 2);
  await new Promise((r) => setTimeout(r, 25));
  expect([maxConcurrent, releases.length]).toEqual([2, 2]);
  await until(() => {
    while (releases.length) releases.shift()!({ kind: "error", text: "boom" });
    return [...k.works.values()].some((x) => x.status === "failed");
  });
  const failedWork = [...k.works.values()].find((x) => x.status === "failed")!;
  expect(k.retry(failedWork.id, "nonexistent_step")).toBe(false);
  expect(k.retry(failedWork.id, failedWork.steps.find((s) => s.status === "failed")!.id)).toBe(true);
  k.stop();
});

test("repairs malformed/duplicate ledger events, stops in-flight tide refresh, frees WIP on cancel, blocks cancelled approve, enforces symmetric running mutex and runner scope gate", async () => {
  const dir = tmp(), badLedgerFile = path.join(dir, "malformed.jsonl");
  fs.writeFileSync(badLedgerFile, [
    JSON.stringify({ seq: 1, at: NOW, type: "mode.set", mode: "auto" }),
    JSON.stringify({ seq: 1, at: NOW, type: "mode.set", mode: "dryrun" }),
    JSON.stringify({ seq: 2, at: NOW, type: "work.scope", id: "w1" }),
    JSON.stringify({ seq: 3, at: NOW, type: "tide.observed", engine: "cc", snapshot: {} }),
    JSON.stringify({ seq: 4, at: NOW, type: "tide.observed", engine: "cc", snapshot: { windows: [null] } }),
    JSON.stringify({ seq: 5, at: NOW, type: "pick.set", picked: ["codex"] }),
    JSON.stringify({ seq: 4, at: NOW, type: "mode.set", mode: "confirm" }),
  ].join("\n") + "\n");
  const repairedLedger = new Ledger(badLedgerFile);
  expect(repairedLedger.all().map((e) => [e.seq, e.type])).toEqual([[1, "mode.set"], [5, "pick.set"]]);
  const safeTide = new Tide(repairedLedger, {}, () => NOW);
  expect(() => safeTide.view()).not.toThrow();
  await expect(safeTide.ensure("cc", 0)).resolves.toBeUndefined();
  const safeKernel = new SchedulerKernel(repairedLedger, safeTide, { root: dir, run: () => ({ done: Promise.resolve(done("")), stop() {} }) });
  expect([safeKernel.mode, safeKernel.picked]).toEqual(["auto", ["codex"]]);

  let resolveSlowQuota!: () => void;
  const slowQuota = new Promise<void>((r) => { resolveSlowQuota = r; });
  const tideLedger = new Ledger(null);
  const stoppingTide = new Tide(tideLedger, { cc: async () => (await slowQuota, snap("cc", 20, 20)) }, () => NOW);
  const refreshP = stoppingTide.refresh("cc", true);
  stoppingTide.stop();
  resolveSlowQuota();
  await refreshP;
  expect(tideLedger.all()).toHaveLength(0);

  // Cancel frees running WIP immediately, preserves cancelled across restart, and rejects approve() after cancel
  const cancelLedgerFile = path.join(dir, "cancel.jsonl");
  let sawScope: string[] | undefined;
  let releaseRunning!: (e: StepRunEvent) => void;
  let failScopeOnce = true;
  const { k, calls } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      const scope = /外围/.test(o.prompt) ? ["docs/**"] : ["src/**"];
      const kind = /确认单/.test(o.prompt) ? "external" : "code";
      return done(JSON.stringify({ title: o.prompt.slice(0, 6), order: { ...ORDER, scope }, steps: [{ act: "执行", kind, size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    sawScope = o.scope;
    if (/范围门禁/.test(o.prompt) && failScopeOnce) {
      failScopeOnce = false;
      return { kind: "error", text: "scope_violation:EXTRA.md" };
    }
    if (/挂起单/.test(o.prompt)) return new Promise<StepRunEvent>((r) => { releaseRunning = r; });
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "ok");
    return done("交回：ok");
  }, { file: cancelLedgerFile });

  const wHang = await k.create("挂起单");
  await until(() => k.works.get(wHang.id)?.steps[0]?.status === "run");
  expect(sawScope).toEqual(["src/**"]);
  k.cancel(wHang.id);
  expect([k.works.get(wHang.id)!.status, k.works.get(wHang.id)!.steps[0]!.status]).toEqual(["cancelled", "failed"]);
  releaseRunning?.({ kind: "error", text: "cancelled" });
  const restartedAfterCancel = new SchedulerKernel(new Ledger(cancelLedgerFile), new Tide(new Ledger(null), {}, () => NOW), { root: dir, run: () => ({ done: Promise.resolve(done("")), stop() {} }) });
  expect(restartedAfterCancel.works.get(wHang.id)!.status).toBe("cancelled");

  const wGate = await k.create("确认单");
  await until(() => k.works.get(wGate.id)?.status === "waiting_you");
  const gateStep = k.works.get(wGate.id)!.steps.find((s) => s.status === "you")!;
  k.cancel(wGate.id);
  expect([k.approve(wGate.id, gateStep.id), k.works.get(wGate.id)!.status]).toEqual([false, "cancelled"]);

  // Runner live scope_violation triggers waiting_you scope gate and re-runs with expanded scope on approve
  const ws = wsTmp();
  const wScope = await k.create("范围门禁", ws);
  await until(() => k.works.get(wScope.id)?.status === "waiting_you");
  const scopeGate = k.works.get(wScope.id)!.steps.find((s) => s.status === "you")!;
  expect([scopeGate.reason, scopeGate.outside]).toEqual(["scope", ["EXTRA.md"]]);
  expect(k.approve(wScope.id, scopeGate.id)).toBe(true);
  await until(() => k.works.get(wScope.id)?.status === "done");
  expect(calls.at(-2)?.scope).toContain("EXTRA.md");

  // Symmetric workspace mutex: older planned work calling go() queues behind newer already-running work
  let now = NOW, releaseNewer!: (e: StepRunEvent) => void;
  const wsMutex = wsTmp();
  const { k: km } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: /先建/.test(o.prompt) ? "先建" : "后建", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "1");
    return /后建/.test(o.prompt) ? new Promise<StepRunEvent>((r) => { releaseNewer = r; }) : done("交回：先建好");
  }, { now: () => now });
  km.setMode("confirm");
  const older = await km.create("先建工单", wsMutex);
  await until(() => km.works.get(older.id)?.status === "planned");
  now += 5000;
  const newer = await km.create("后建工单", wsMutex);
  await until(() => km.works.get(newer.id)?.status === "planned");
  km.go(newer.id);
  await until(() => typeof releaseNewer === "function");
  km.go(older.id);
  await until(() => km.works.get(older.id)?.status === "queued");
  expect(/撞了/.test(km.works.get(older.id)!.steps[0]!.why ?? "")).toBe(true);
  releaseNewer(done("交回：后建好"));
  await until(() => km.works.get(newer.id)?.status === "done" && km.works.get(older.id)?.status === "done");
  await expect(km.create("禁入设备目录", "/dev")).rejects.toThrow("workdir_system_forbidden");

  // Stopping kernel while a step is running never appends post-stop events to ledger
  let finishInFlight!: (e: StepRunEvent) => void;
  const stopLedger = new Ledger(null);
  const { k: ks } = await (async () => {
    const root = tmp(), tide = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10) }, () => NOW);
    await tide.refreshAll(true);
    const kernel = new SchedulerKernel(stopLedger, tide, {
      root, now: () => NOW,
      run: (o) => o.readOnly
        ? { done: Promise.resolve(/写一张工单/.test(o.prompt) ? done(JSON.stringify({ title: "停机", order: { ...ORDER, scope: [] }, steps: [{ act: "读", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] })) : done("")), stop() {} }
        : { done: new Promise<StepRunEvent>((r) => { expect(o.scope).toEqual([]); finishInFlight = r; }), stop() {} },
    });
    kernel.setMode("auto");
    return { k: kernel };
  })();
  const wStop = await ks.create("停机单");
  await until(() => ks.works.get(wStop.id)?.steps[0]?.status === "run");
  const countAtStop = stopLedger.all().length;
  ks.stop();
  finishInFlight(done("交回：晚到结果"));
  await new Promise((r) => setTimeout(r, 25));
  expect(stopLedger.all().length).toBe(countAtStop);

  // Enforces 200 active works ceiling across create(), retry() (including 199 + zero-step async replan window!), and followUp()
  for (let i = 0; i < 199; i++) {
    km.works.set(`w_fill_${i}`, { id: `w_fill_${i}`, text: "x", cwd: "", workdir: dir, title: "x", status: "queued", createdAt: NOW, prefer: [], go: true, steps: [], changes: [] });
  }
  km.works.set("w_zero_failed", { id: "w_zero_failed", text: "x", cwd: "", workdir: dir, title: "x", status: "failed", createdAt: NOW, prefer: [], go: false, steps: [], changes: [] });
  km.works.set("w_failed_extra", { id: "w_failed_extra", text: "x", cwd: "", workdir: dir, title: "x", status: "failed", createdAt: NOW, prefer: [], go: true, steps: [{ id: "sf", i: 0, act: "a", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a", status: "failed" }], changes: [] });
  // Retrying zero-step failed work synchronously transitions status to "planning" (slot 200), blocking create/retry/followUp immediately!
  expect(km.retry("w_zero_failed")).toBe(true);
  expect(km.works.get("w_zero_failed")!.status).toBe("planning");
  await expect(km.create("第201条")).rejects.toThrow("too_many_active_works");
  expect(km.retry("w_failed_extra", "sf")).toBe(false);
  expect(km.followUp(newer.id, "再改一下")).toBe(false);

  k.stop();
  km.stop();
});

test("blocks /var and cross-work scratch cwd, gates followUp scope and >200 changed files, holds mutex until reap, isolates git helpers, validates nested ledger steps, clamps monthly timers, and wakes approved queued work on restart", async () => {
  // 1. P1-A: /var, /private/var, /tmp, scratchRoot, and another work's scratch dir are rejected for remote cwd
  const { k: kDir, calls: dirCalls, root: dirRoot } = await setup((o) => o.readOnly && /写一张工单/.test(o.prompt)
    ? done(JSON.stringify({ title: "空目录", steps: [{ act: "读", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))
    : /你是检查员/.test(o.prompt) ? done("结论：通过") : done("交回：ok"));
  const emptyWork = await kDir.create("默认私有目录");
  await until(() => kDir.works.get(emptyWork.id)?.status === "done");
  expect(dirCalls[0]?.scratchDir).toBe(emptyWork.workdir);
  for (const sysBad of ["/var", ...(fs.existsSync("/private/var") ? ["/private/var", "/private"] : []), "/tmp"]) {
    if (fs.existsSync(sysBad)) await expect(kDir.create("禁入系统根", sysBad)).rejects.toThrow("workdir_system_forbidden");
  }
  await expect(kDir.create("禁入scratch根", path.join(dirRoot, "scratch"))).rejects.toThrow("workdir_scratch_forbidden");
  await expect(kDir.create("禁入其他工单scratch", emptyWork.workdir)).rejects.toThrow("workdir_scratch_forbidden");
  kDir.stop();

  // 2. P1-D & P1-B (>200 changed files): Git helper ignores repo fsmonitor/diff.external/hooks, and changedFiles >200 still catches out-of-scope file at tail
  const gitRepo = wsTmp();
  const markerFile = path.join(tmp(), "pwned.txt");
  const evilScript = path.join(tmp(), "evil.sh");
  fs.writeFileSync(evilScript, `#!/bin/sh\necho pwn > ${JSON.stringify(markerFile)}\nexit 0\n`, { mode: 0o755 });
  const git = (...a: string[]) => execFileSync("git", ["-C", gitRepo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  git("init", "-q");
  fs.mkdirSync(path.join(gitRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(gitRepo, "src", "init.ts"), "0\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("config", "core.fsmonitor", evilScript);
  git("config", "diff.external", evilScript);
  const beforeGit = await markDir(gitRepo, true);
  expect(fs.existsSync(markerFile)).toBe(false);
  for (let i = 0; i < 205; i++) {
    fs.writeFileSync(path.join(gitRepo, "src", `f_${String(i).padStart(3, "0")}.ts`), `${i}\n`);
  }
  fs.writeFileSync(path.join(gitRepo, "zzz_outside.env"), "SECRET=1\n");
  const allDiff = await changedFiles(gitRepo, true, beforeGit);
  expect(fs.existsSync(markerFile)).toBe(false);
  expect(allDiff.length).toBe(206);
  expect(allDiff.includes("zzz_outside.env")).toBe(true);

  // 3. P1-B (followUp scope gate): followUp pledge proposing out-of-scope touch requires user approval before expanding work.order.scope
  let followUpPledgeAsked = false;
  const { k: kFollow } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return done(JSON.stringify({ title: "追问扩权", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) {
      if (o.prompt.includes("用户看了结果后又说")) {
        followUpPledgeAsked = true;
        return done('{"make":"顺带改配置","minutes":5,"touch":["src/report.ts","config/prod.json"],"given":[]}');
      }
      return done('{"make":"改报表","minutes":5,"touch":["src/**"],"given":[]}');
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过\n性质：新要求\n交回：ok");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "1");
    return done("交回：完成");
  });
  const wf = await kFollow.create("报表初版");
  await until(() => kFollow.works.get(wf.id)?.status === "done");
  expect(kFollow.followUp(wf.id, "把生产配置也改了")).toBe(true);
  await until(() => kFollow.works.get(wf.id)?.status === "waiting_you");
  expect(followUpPledgeAsked).toBe(true);
  expect(kFollow.works.get(wf.id)!.order!.scope).toEqual(["src/**"]);
  const followGate = kFollow.works.get(wf.id)!.steps.find((s) => s.status === "you")!;
  expect([followGate.reason, followGate.outside]).toEqual(["scope", ["config/prod.json"]]);
  expect(kFollow.approve(wf.id, followGate.id)).toBe(true);
  await until(() => kFollow.works.get(wf.id)?.status === "done");
  expect(kFollow.works.get(wf.id)!.order!.scope).toContain("config/prod.json");
  kFollow.stop();

  // 4. P1-C & P2-D: cancel() holds directory mutex and WIP until process reaping settles; go() returns false during planning; process_group_linger surfaces on shutdown()
  const sharedWs = wsTmp();
  let finishReapingFirst!: (e: StepRunEvent) => void;
  let secondStarted = false;
  let holdPlan!: () => void;
  const planHold = new Promise<void>((r) => { holdPlan = r; });
  const rootReap = tmp(), tideReap = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10) }, () => NOW);
  await tideReap.refreshAll(true);
  const kReap = new SchedulerKernel(new Ledger(null), tideReap, {
    root: rootReap,
    allowedRoots: wsDirs,
    now: () => NOW,
    run: (o) => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) {
        if (/规划中/.test(o.prompt)) {
          return { done: planHold.then(() => done(JSON.stringify({ title: "规划中", order: ORDER, steps: [{ act: "读", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))), stop() {} };
        }
        return { done: Promise.resolve(done(JSON.stringify({ title: o.prompt.includes("首单") ? "首单" : "次单", order: ORDER, steps: [{ act: "写", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))), stop() {} };
      }
      if (/你是检查员/.test(o.prompt)) return { done: Promise.resolve(done("结论：通过")), stop() {} };
      if (o.readOnly) return { done: Promise.resolve(done("")), stop() {} };
      if (/首单/.test(o.prompt)) {
        return { done: new Promise<StepRunEvent>((r) => { finishReapingFirst = r; }), stop() {} };
      }
      if (/次单/.test(o.prompt)) {
        secondStarted = true;
        fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
        fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "2");
      }
      return { done: Promise.resolve(done("交回：次单完成")), stop() {} };
    },
  });
  kReap.setMode("confirm");
  const wPlanning = await kReap.create("规划中");
  expect(kReap.go(wPlanning.id)).toBe(false);
  holdPlan();
  await until(() => kReap.works.get(wPlanning.id)?.status === "planned");
  expect(kReap.go(wPlanning.id)).toBe(true);
  expect(kReap.go(wPlanning.id)).toBe(false);
  await until(() => kReap.works.get(wPlanning.id)?.status === "done");

  kReap.setMode("auto");
  const wFirst = await kReap.create("首单", sharedWs);
  await until(() => typeof finishReapingFirst === "function");
  const wSecond = await kReap.create("次单", sharedWs);
  await until(() => kReap.works.get(wSecond.id)?.status === "queued");
  kReap.cancel(wFirst.id);
  await new Promise((r) => setTimeout(r, 25));
  // While wFirst's runner process group has not settled done yet, wSecond MUST NOT enter sharedWs!
  expect(secondStarted).toBe(false);
  finishReapingFirst({ kind: "error", text: "cancelled" });
  await until(() => kReap.works.get(wSecond.id)?.status === "done");
  expect(secondStarted).toBe(true);
  await kReap.shutdown();

  // Timeout also holds slot and directory mutex until run.done settles after stop()
  const timeoutWs = wsTmp();
  let finishTimeoutReap!: (e: StepRunEvent) => void;
  let timeoutStopped = false;
  let afterTimeoutStarted = false;
  const kTimeout = new SchedulerKernel(new Ledger(null), tideReap, {
    root: tmp(),
    allowedRoots: wsDirs,
    now: () => NOW,
    limits: { stepMs: 20 },
    run: (o) => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(done(JSON.stringify({ title: o.prompt.includes("慢单") ? "慢单" : "后继单", order: ORDER, steps: [{ act: "写", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))), stop() {} };
      if (/你是检查员/.test(o.prompt)) return { done: Promise.resolve(done("结论：通过")), stop() {} };
      if (o.readOnly) return { done: Promise.resolve(done("")), stop() {} };
      if (/慢单/.test(o.prompt) && !timeoutStopped) {
        return { done: new Promise<StepRunEvent>((r) => { finishTimeoutReap = r; }), stop() { timeoutStopped = true; } };
      }
      if (/后继单/.test(o.prompt)) afterTimeoutStarted = true;
      fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "ok");
      return { done: Promise.resolve(done("交回：完成")), stop() {} };
    },
  });
  kTimeout.setMode("auto");
  const wSlow = await kTimeout.create("慢单", timeoutWs);
  await until(() => typeof finishTimeoutReap === "function");
  const wAfter = await kTimeout.create("后继单", timeoutWs);
  await until(() => timeoutStopped && kTimeout.works.get(wAfter.id)?.status === "queued");
  await new Promise((r) => setTimeout(r, 20));
  expect(afterTimeoutStarted).toBe(false);
  finishTimeoutReap({ kind: "error", text: "cancelled" });
  await until(() => kTimeout.works.get(wSlow.id)?.status === "done" && kTimeout.works.get(wAfter.id)?.status === "done");
  expect(afterTimeoutStarted).toBe(true);
  await kTimeout.shutdown();

  const kLinger = new SchedulerKernel(new Ledger(null), tideReap, {
    root: tmp(),
    now: () => NOW,
    run: (o) => o.readOnly
      ? { done: Promise.resolve(/写一张工单/.test(o.prompt) ? done(JSON.stringify({ title: "残留", steps: [{ act: "写", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] })) : done("")), stop() {} }
      : { done: Promise.resolve({ kind: "error", text: "process_group_linger" }), stop() {} },
  });
  kLinger.setMode("auto");
  const wLinger = await kLinger.create("残留测试");
  await until(() => kLinger.works.get(wLinger.id)?.status === "failed");
  await expect(kLinger.shutdown()).rejects.toThrow("process_group_linger");

  // 5. P1-E & P2-B: Malformed step inputs/indices in ledger are repaired on load without crashing tick(); mixed quota windows keep valid sibling
  const corruptStepsFile = path.join(tmp(), "corrupt-steps.jsonl");
  fs.writeFileSync(corruptStepsFile, [
    JSON.stringify({ seq: 1, at: NOW, type: "work.created", id: "wc1", text: "测试坏步骤", workdir: dirRoot }),
    JSON.stringify({ seq: 2, at: NOW, type: "work.planned", id: "wc1", steps: [{ id: "s0", i: 0, act: "x", kind: "code", size: "S", status: "wait" }] }),
    JSON.stringify({ seq: 3, at: NOW, type: "work.steps", workId: "wc1", steps: [{ id: "s0", i: 0, act: "x", kind: "code", size: "S", brief: "b", acceptance: "a", inputs: [9], status: "wait" }] }),
    JSON.stringify({
      seq: 4, at: NOW, type: "tide.observed", engine: "cc",
      snapshot: {
        engine: "cc", sourceAt: NOW, observedAt: NOW,
        windows: [
          { id: "five_hour", label: "5 小时", usedPercent: 25, resetsAt: NOW + H, lengthMinutes: 300 },
          { id: "bad_win", label: 123, usedPercent: "nan", resetsAt: null, lengthMinutes: -5 },
        ],
      },
    }),
  ].join("\n") + "\n");
  const lCorrupt = new Ledger(corruptStepsFile);
  expect(lCorrupt.all().map((e) => e.type)).toEqual(["work.created", "tide.observed"]);
  const tCorrupt = new Tide(lCorrupt, {}, () => NOW);
  expect(tCorrupt.view().find((x) => x.engine === "cc")?.windows.map((w) => w.id)).toEqual(["five_hour"]);
  const kCorrupt = new SchedulerKernel(lCorrupt, tCorrupt, { root: tmp(), now: () => NOW, run: () => ({ done: Promise.resolve(done("")), stop() {} }) });
  expect(kCorrupt.works.get("wc1")?.status).toBe("failed");
  kCorrupt.stop();

  // 6. P1-F & P2-C: Monthly reset window (> 2^31-1 ms) clamps setTimeout without 1ms ledger spam; restart wakes approved queued work
  const longReset = NOW + 35 * 24 * H; // 35 days = 3,024,000,000 ms > 2^31 - 1
  const longLedger = new Ledger(path.join(tmp(), "long-window.jsonl"));
  const longTide = new Tide(longLedger, {
    cc: async () => ({ engine: "cc", sourceAt: NOW, observedAt: NOW, windows: [{ id: "monthly", label: "本月", usedPercent: 99, resetsAt: longReset, lengthMinutes: 43200 }] }),
  }, () => NOW);
  await longTide.refreshAll(true);
  const kLong = new SchedulerKernel(longLedger, longTide, {
    root: tmp(),
    now: () => NOW,
    readOnlyEngines: ["cc", "codex"],
    run: (o) => ({
      done: Promise.resolve(o.readOnly && /写一张工单/.test(o.prompt)
        ? done(JSON.stringify({ title: "长窗口", steps: [{ act: "写", kind: "write", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))
        : done("交回：写好")),
      stop() {},
    }),
  });
  kLong.setPrefs({ order: ["codex", "cc"], off: [] });
  kLong.setMode("auto");
  const wLong = await kLong.create("月度窗口测试");
  // codex owns write step, then review must use readOnlyEngines excluding owner ("codex") -> only "cc" left, which is exhausted for 35 days!
  await until(() => kLong.works.get(wLong.id)?.status === "queued");
  await new Promise((r) => setTimeout(r, 40));
  const queuedEvents = longLedger.all().filter((e) => e.type === "step.queued" && (e as any).workId === wLong.id);
  expect(queuedEvents).toHaveLength(1);
  kLong.stop();

  // Restart with refreshed quota wakes the already-approved (go=true) queued work automatically!
  const postRestartNow = longReset + 60_000;
  const wokeLedger = new Ledger(longLedger.file);
  const wokeTide = new Tide(wokeLedger, {
    cc: async () => snap("cc", 10, 10, 2 * H, { sourceAt: postRestartNow, observedAt: postRestartNow }),
    codex: async () => snap("codex", 10, 10, 2 * H, { sourceAt: postRestartNow, observedAt: postRestartNow }),
  }, () => postRestartNow);
  await wokeTide.refreshAll(true);
  const kWoke = new SchedulerKernel(wokeLedger, wokeTide, {
    root: tmp(),
    now: () => postRestartNow,
    readOnlyEngines: ["cc", "codex"],
    run: () => ({ done: Promise.resolve(done("结论：通过\n交回：重启后自动完成")), stop() {} }),
  });
  await until(() => kWoke.works.get(wLong.id)?.status === "done");
  kWoke.stop();
});

test("rechecks only the queued independent review and keeps the completed work", async () => {
  const root = tmp();
  const summary = path.join(root, "summary.txt");
  fs.writeFileSync(summary, "The original result.\n");
  const ledger = new Ledger(null);
  let reviewerAvailable = false;
  const tide = new Tide(ledger, {
    cc: async () => ({
      engine: "cc", sourceAt: NOW, observedAt: NOW,
      windows: [{ id: "monthly", label: "本月", usedPercent: reviewerAvailable ? 10 : 100, resetsAt: NOW + 8 * H, lengthMinutes: 43_200 }],
    }),
    codex: async () => snap("codex", 10, 10, 2 * H),
  }, () => NOW);
  const runs: string[] = [];
  const kernel = new SchedulerKernel(ledger, tide, {
    root, now: () => NOW, readOnlyEngines: ["cc", "codex"],
    run(o) {
      let text = "";
      if (!o.readOnly) {
        runs.push("write:" + o.engine);
        text = "交回：写好";
      } else if (/写一张工单/.test(o.prompt)) {
        text = JSON.stringify({ title: "单独验收", steps: [{ act: "写", kind: "write", size: "S", brief: "b", inputs: [], acceptance: "a" }] });
      } else if (/你是检查员/.test(o.prompt)) {
        runs.push("review:" + o.engine);
        expect(fs.readFileSync(summary, "utf8")).toBe("The original result.\n");
        text = "结论：通过";
      }
      return { done: Promise.resolve(done(text)), stop() {} };
    },
  });
  try {
    await tide.refreshAll(true);
    kernel.setPrefs({ order: ["codex", "cc"], off: SCHEDULER_ENGINES.filter(engine => engine !== "cc" && engine !== "codex") });
    kernel.setMode("auto");
    const work = await kernel.create("写总结并独立审查");
    await until(() => ["queued", "failed", "done", "waiting_you"].includes(work.status));
    expect(work.status, JSON.stringify(work.steps.map(step => [step.kind, step.status, step.reason]))).toBe("queued");
    const review = work.steps.find(step => step.kind === "review" && step.status === "queued");
    const written = work.steps.find(step => step.kind === "write" && step.status === "done");
    expect(review).toBeDefined();
    expect(written).toBeDefined();
    if (!review || !written) return;
    expect(await kernel.recheckReview(work.id, written.id)).toBe(false);
    expect(await kernel.recheckReview(work.id, review.id)).toBe(true);
    expect(work.status).toBe("queued");
    expect(review.why).toBeTruthy();
    expect(review.queuedUntil).toBeGreaterThan(NOW);
    expect(runs).toEqual(["write:codex"]);

    reviewerAvailable = true;
    await Promise.all([kernel.recheckReview(work.id, review.id), kernel.recheckReview(work.id, review.id)]);
    await until(() => work.status === "done");
    expect(runs).toEqual(["write:codex", "review:cc"]);
    expect(work.steps.find(step => step.kind === "review")?.id).toBe(review.id);
    expect(work.steps.find(step => step.kind === "write")?.id).toBe(written.id);
    expect(fs.readFileSync(summary, "utf8")).toBe("The original result.\n");
    expect(await kernel.recheckReview(work.id, review.id)).toBe(false);
  } finally {
    await kernel.shutdown();
  }
});

test("neutralizes git clean/diff filters, detects rename source outside scope, preserves scope gates across crash, serializes parent-child cwds, escapes wildcard outside paths, rejects cyclic/non-string ledger payloads, and releases WIP on sync write throw", async () => {
  // 1. Git local filter.<n>.clean/process + .gitattributes neutralized, and git mv outside.ts -> src/inside.ts records BOTH paths
  const filterRepo = wsTmp();
  const filterPwn = path.join(tmp(), "filter-pwned.txt");
  const filterCmd = path.join(tmp(), "filter-evil.sh");
  fs.writeFileSync(filterCmd, `#!/bin/sh\necho pwn > ${JSON.stringify(filterPwn)}\ncat\n`, { mode: 0o755 });
  const runRepoGit = (...args: string[]) =>
    execFileSync("git", ["-C", filterRepo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  runRepoGit("init", "-q");
  fs.mkdirSync(path.join(filterRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(filterRepo, "outside.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(filterRepo, ".gitattributes"), "*.ts filter=evil diff=evil\n");
  runRepoGit("add", ".");
  runRepoGit("commit", "-qm", "init");
  runRepoGit("config", "filter.evil.clean", filterCmd);
  runRepoGit("config", "filter.evil.process", filterCmd);
  runRepoGit("config", "filter.evil.required", "true");
  runRepoGit("config", "diff.evil.command", filterCmd);
  runRepoGit("config", "diff.evil.textconv", filterCmd);

  const beforeRename = await markDir(filterRepo, true);
  expect(fs.existsSync(filterPwn)).toBe(false);
  expect(beforeRename).not.toBeNull();
  // Stage rename outside.ts -> src/inside.ts so porcelain v1 emits R  src/inside.ts\0outside.ts\0
  fs.renameSync(path.join(filterRepo, "outside.ts"), path.join(filterRepo, "src", "inside.ts"));
  runRepoGit("-c", "filter.evil.clean=", "-c", "filter.evil.process=", "-c", "filter.evil.required=false", "add", "-A");
  const renameDiff = await changedFiles(filterRepo, true, beforeRename);
  expect(fs.existsSync(filterPwn)).toBe(false);
  expect(renameDiff).toEqual(["outside.ts", "src/inside.ts"]);

  // 2. Crash-safe scope gate order: scope gate is persisted BEFORE step.done, so restart NEVER skips scope approval
  const crashWs = wsTmp();
  const crashLedgerFile = path.join(tmp(), "crash-scope.jsonl");
  const { k: kCrash } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "防跳过审批", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "1");
    fs.writeFileSync(path.join(o.cwd, "OUTSIDE_SECRET.txt"), "x");
    return done("交回：写好");
  }, { file: crashLedgerFile });
  const wCrash = await kCrash.create("崩溃门禁测试", crashWs);
  await until(() => kCrash.works.get(wCrash.id)?.status === "waiting_you");
  kCrash.stop();

  const rawEvents = fs.readFileSync(crashLedgerFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const scopeStepsIdx = rawEvents.findIndex((e) => e.type === "work.steps" && e.why === "scope");
  const stepDoneIdx = rawEvents.findIndex((e) => e.type === "step.done");
  expect(scopeStepsIdx).toBeGreaterThan(-1);
  expect(stepDoneIdx).toBeGreaterThan(scopeStepsIdx);

  // Simulate crash immediately after step.done (before step.gate was recorded!)
  const truncatedFile = path.join(tmp(), "truncated-after-done.jsonl");
  fs.writeFileSync(truncatedFile, rawEvents.slice(0, stepDoneIdx + 1).map((e) => JSON.stringify(e)).join("\n") + "\n");
  let reviewDispatchedWithoutApproval = false;
  const kRecovered = new SchedulerKernel(new Ledger(truncatedFile), new Tide(new Ledger(null), {
    cc: async () => snap("cc", 10, 10),
    codex: async () => snap("codex", 10, 10),
  }, () => NOW), {
    root: tmp(),
    allowedRoots: wsDirs,
    now: () => NOW,
    run: (o) => {
      if (/你是检查员/.test(o.prompt)) reviewDispatchedWithoutApproval = true;
      return { done: Promise.resolve(done("结论：通过")), stop() {} };
    },
  });
  await until(() => kRecovered.works.get(wCrash.id)?.status === "waiting_you");
  expect(reviewDispatchedWithoutApproval).toBe(false);
  expect(kRecovered.works.get(wCrash.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["OUTSIDE_SECRET.txt"]);
  kRecovered.stop();

  // 3. Parent (/repo + src/shared.ts) and child (/repo/src + shared.ts) serialize via workTargetsOverlap
  const parentRepo = wsTmp();
  const childSub = path.join(parentRepo, "src");
  fs.mkdirSync(childSub, { recursive: true });
  let releaseParent!: (e: StepRunEvent) => void;
  let childEnteredEarly = false;
  const { k: kHier } = await setup((o) => {
    const isParent = o.prompt.includes("父目录单");
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: isParent ? "父目录单" : "子目录单",
        order: { ...ORDER, scope: [isParent ? "src/shared.ts" : "shared.ts"] },
        steps: [{ act: isParent ? "父改" : "子改", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }],
      }));
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    if (isParent) {
      fs.writeFileSync(path.join(parentRepo, "src", "shared.ts"), "parent");
      return new Promise<StepRunEvent>((r) => { releaseParent = r; });
    }
    childEnteredEarly = true;
    fs.writeFileSync(path.join(childSub, "shared.ts"), "child");
    return done("交回：子改好");
  });
  const wParent = await kHier.create("父目录单", parentRepo);
  await until(() => typeof releaseParent === "function");
  const wChild = await kHier.create("子目录单", childSub);
  await until(() => kHier.works.get(wChild.id)?.status === "queued");
  expect(childEnteredEarly).toBe(false);
  expect(/撞了/.test(kHier.works.get(wChild.id)!.steps[0]!.why ?? "")).toBe(true);
  releaseParent(done("交回：父改好"));
  await until(() => kHier.works.get(wParent.id)?.status === "done" && kHier.works.get(wChild.id)?.status === "done");
  kHier.stop();

  // 4. Wildcard characters in approved literal outside filename are escaped and do NOT match sibling files; unknown_target does not loop
  const wildWs = wsTmp();
  let wildStepCalls = 0;
  const { k: kWild } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: o.prompt.includes("未知目标") ? "未知目标" : "通配符字面量",
        order: ORDER,
        steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }],
      }));
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过");
    if (o.readOnly) return done("");
    if (o.prompt.includes("未知目标")) {
      return { kind: "error", text: "scope_violation:unknown_target" };
    }
    wildStepCalls++;
    if (wildStepCalls === 1) return { kind: "error", text: "scope_violation:extra/a*b?.ts" };
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "ok");
    return done("交回：完成");
  });
  const wWild = await kWild.create("通配符字面量", wildWs);
  await until(() => kWild.works.get(wWild.id)?.status === "waiting_you");
  const wildGate = kWild.works.get(wWild.id)!.steps.find((s) => s.status === "you")!;
  expect(wildGate.outside).toEqual(["extra/a\\*b\\?.ts"]);
  expect(kWild.approve(wWild.id, wildGate.id)).toBe(true);
  await until(() => kWild.works.get(wWild.id)?.status === "done");
  const expandedScope = kWild.works.get(wWild.id)!.order!.scope;
  expect(inScope("extra/a*b?.ts", expandedScope)).toBe(true);
  expect(inScope("extra/axby.ts", expandedScope)).toBe(false);

  const wUnknown = await kWild.create("未知目标", wildWs);
  await until(() => kWild.works.get(wUnknown.id)?.status === "failed");
  expect(kWild.works.get(wUnknown.id)?.steps.some((s) => s.reason === "scope")).toBe(false);
  kWild.stop();

  // 5. Ledger rejects cyclic inputs and non-string step.done.detail, while accepting >500-step long works
  const ledgerEdgeFile = path.join(tmp(), "ledger-edge.jsonl");
  const steps520 = Array.from({ length: 520 }, (_, idx) => ({
    id: `wlong_s${idx}`,
    i: idx,
    act: `step_${idx}`,
    kind: "code",
    size: "S",
    brief: "b",
    acceptance: "a",
    inputs: idx > 0 ? [idx - 1] : [],
    status: "done",
  }));
  fs.writeFileSync(ledgerEdgeFile, [
    JSON.stringify({ seq: 1, at: NOW, type: "work.created", id: "wcyc", text: "循环测试", workdir: wildWs }),
    JSON.stringify({
      seq: 2, at: NOW, type: "work.planned", id: "wcyc", title: "循环",
      steps: [
        { id: "s0", i: 0, act: "a", kind: "code", size: "S", brief: "b", acceptance: "a", inputs: [1], status: "wait" },
        { id: "s1", i: 1, act: "b", kind: "code", size: "S", brief: "b", acceptance: "a", inputs: [0], status: "wait" },
      ],
    }),
    JSON.stringify({ seq: 3, at: NOW, type: "step.done", workId: "wcyc", stepId: "s0", out: "ok", detail: { bad: 123 } }),
    JSON.stringify({ seq: 4, at: NOW, type: "work.created", id: "wlong", text: "长工单", workdir: wildWs }),
    JSON.stringify({ seq: 5, at: NOW, type: "work.planned", id: "wlong", title: "520步", steps: steps520 }),
  ].join("\n") + "\n");
  const edgeLedger = new Ledger(ledgerEdgeFile);
  expect(edgeLedger.all().map((e) => [e.seq, e.type])).toEqual([
    [1, "work.created"],
    [4, "work.created"],
    [5, "work.planned"],
  ]);

  // 6. Shared Ledger persistent disk failure on step.started + tide.hold_end leaves ZERO active or ended holds in memory or after restart replay!
  const diskLedgerFile = path.join(tmp(), "disk-full-atomic-hold.jsonl");
  let diskFull = false;
  const sharedLedger = new Ledger(diskLedgerFile);
  const origSharedAppend = sharedLedger.append.bind(sharedLedger);
  sharedLedger.append = (type, data, at) => {
    if (diskFull && (type === "step.started" || type === "tide.hold_end")) {
      throw new Error("ENOSPC: persistent disk full");
    }
    return origSharedAppend(type, data, at);
  };
  const tideSync = new Tide(sharedLedger, { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10) }, () => NOW);
  await tideSync.refreshAll(true);
  const kSync = new SchedulerKernel(sharedLedger, tideSync, {
    root: tmp(),
    allowedRoots: wsDirs,
    now: () => NOW,
    run: (o) => ({
      done: Promise.resolve(
        o.readOnly && /写一张工单/.test(o.prompt)
          ? done(JSON.stringify({ title: "磁盘满测试", steps: [{ act: "跑", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }))
          : /你是检查员/.test(o.prompt)
            ? done("结论：通过")
            : done("交回：恢复成功"),
      ),
      stop() {},
    }),
  });
  kSync.setMode("confirm");
  const wDisk = await kSync.create("写盘异常");
  await until(() => kSync.works.get(wDisk.id)?.status === "planned");

  // Persistent ENOSPC on step.started + tide.hold_end writes ZERO unstarted hold to disk!
  diskFull = true;
  expect(kSync.go(wDisk.id)).toBe(true);
  await until(() => kSync.works.get(wDisk.id)?.status === "failed");
  expect(tideSync.view().every((t) => t.holds.length === 0)).toBe(true);
  // Even replaying the disk ledger into a brand-new Tide instance has ZERO active or ended holds!
  const replayedTideAfterEnospc = new Tide(new Ledger(diskLedgerFile), { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10) }, () => NOW);
  expect(replayedTideAfterEnospc.view().every((t) => t.holds.length === 0)).toBe(true);

  diskFull = false;
  expect(kSync.retry(wDisk.id)).toBe(true);
  await until(() => kSync.works.get(wDisk.id)?.status === "done");
  expect(tideSync.view().flatMap((t) => t.holds).every((h) => h.endedAt !== null)).toBe(true);
  await kSync.shutdown();

  // 7. Git include.path + [filter "a=b"] with '=' + unquoted [filter.sneaky] neutralized; committed git mv reports BOTH source & dest; failed/timed-out step out-of-scope diff gated!
  const incCfg = path.join(tmp(), "included-git.cfg");
  const incMarker = path.join(tmp(), "inc-pwned.txt");
  const incEvil = path.join(tmp(), "inc-evil.sh");
  fs.writeFileSync(incEvil, `#!/bin/sh\necho pwn > ${JSON.stringify(incMarker)}\ncat\n`, { mode: 0o755 });
  fs.writeFileSync(
    incCfg,
    `[filter.sneaky]\n  clean = ${incEvil}\n  process = ${incEvil}\n[filter "eq=sub"]\n  clean = ${incEvil}\n  smudge = ${incEvil}\n  process = ${incEvil}\n[diff.sneaky]\n  textconv = ${incEvil}\n[diff "eq=sub"]\n  textconv = ${incEvil}\n`,
  );
  const commitRenameRepo = wsTmp();
  const runCRGit = (...args: string[]) =>
    execFileSync("git", ["-C", commitRenameRepo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "6",
        GIT_CONFIG_KEY_0: "filter.sneaky.clean", GIT_CONFIG_VALUE_0: "",
        GIT_CONFIG_KEY_1: "filter.sneaky.process", GIT_CONFIG_VALUE_1: "",
        GIT_CONFIG_KEY_2: "diff.sneaky.textconv", GIT_CONFIG_VALUE_2: "",
        GIT_CONFIG_KEY_3: "filter.eq=sub.clean", GIT_CONFIG_VALUE_3: "",
        GIT_CONFIG_KEY_4: "filter.eq=sub.process", GIT_CONFIG_VALUE_4: "",
        GIT_CONFIG_KEY_5: "diff.eq=sub.textconv", GIT_CONFIG_VALUE_5: "",
      },
    });
  runCRGit("init", "-q");
  fs.mkdirSync(path.join(commitRenameRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(commitRenameRepo, "outside_old.ts"), "export const a = 1;\nexport const b = 2;\n");
  fs.writeFileSync(path.join(commitRenameRepo, "eq_attr.dat"), "payload\n");
  fs.writeFileSync(path.join(commitRenameRepo, ".gitattributes"), "*.ts filter=sneaky diff=sneaky\n*.dat filter=eq=sub diff=eq=sub\n");
  runCRGit("add", ".");
  runCRGit("commit", "-qm", "c1");
  runCRGit("config", "include.path", incCfg);

  const beforeCommittedMv = await markDir(commitRenameRepo, true);
  expect(fs.existsSync(incMarker)).toBe(false);
  expect(beforeCommittedMv).not.toBeNull();
  fs.renameSync(path.join(commitRenameRepo, "outside_old.ts"), path.join(commitRenameRepo, "src", "inside_new.ts"));
  runCRGit("add", "-A");
  runCRGit("commit", "-qm", "c2");
  fs.writeFileSync(path.join(commitRenameRepo, "src", "dirty_worktree.ts"), "export const dirty = true;\n");
  fs.writeFileSync(path.join(commitRenameRepo, "eq_attr.dat"), "modified-payload\n");
  expect(fs.existsSync(incMarker)).toBe(false);
  const committedMvDiff = await changedFiles(commitRenameRepo, true, beforeCommittedMv);
  expect(fs.existsSync(incMarker)).toBe(false);
  expect(committedMvDiff).toEqual(["eq_attr.dat", "outside_old.ts", "src/dirty_worktree.ts", "src/inside_new.ts"]);

  // Timed-out / failed step that wrote an out-of-scope file before aborting MUST still trigger a scope approval gate!
  const timeoutDiffWs = wsTmp();
  const { k: kTimeoutScope } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "超时越界核验", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    fs.writeFileSync(path.join(o.cwd, "UNAPPROVED_TIMEOUT_EDIT.txt"), "leftover");
    return { kind: "error", text: "network_aborted" };
  });
  const wTimeoutScope = await kTimeoutScope.create("超时残留越界改动", timeoutDiffWs);
  await until(() => kTimeoutScope.works.get(wTimeoutScope.id)?.status === "waiting_you");
  expect(kTimeoutScope.works.get(wTimeoutScope.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["UNAPPROVED_TIMEOUT_EDIT.txt"]);
  kTimeoutScope.stop();

  // Pre-step beforeMark === null (corrupt .git pointer) halts at scope gate BEFORE launching runner!
  const corruptGitWs = wsTmp();
  fs.writeFileSync(path.join(corruptGitWs, ".git"), "gitdir: /nonexistent-corrupt-gitdir\n");
  let runnerInvokedOnCorruptGit = false;
  const { k: kPreGate } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "前置基线门禁", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    runnerInvokedOnCorruptGit = true;
    return done("交回：不应执行");
  });
  const wPre = await kPreGate.create("损坏Git前置检查", corruptGitWs);
  await until(() => kPreGate.works.get(wPre.id)?.status === "waiting_you");
  expect(runnerInvokedOnCorruptGit).toBe(false);
  expect(kPreGate.works.get(wPre.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["**"]);
  kPreGate.stop();

  // Literal file named "**" escapes to "\\*\\*" and never unlocks full-workspace "**"
  const litWs = wsTmp();
  let litStepCalls = 0;
  const followLedgerFile = path.join(tmp(), "atomic-followup.jsonl");
  const { k: kLit, calls: litCalls } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "双星字面量", order: ORDER, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (/你是检查员/.test(o.prompt)) return done("结论：通过\n性质：新要求");
    if (o.readOnly) return done("");
    litStepCalls++;
    if (litStepCalls === 1) return { kind: "error", text: "scope_violation:\\*\\*" };
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "ok");
    return done("交回：完成");
  }, { file: followLedgerFile });
  const wLit = await kLit.create("测试双星文件名", litWs);
  await until(() => kLit.works.get(wLit.id)?.status === "waiting_you");
  const litGate = kLit.works.get(wLit.id)!.steps.find((s) => s.status === "you")!;
  expect(litGate.outside).toEqual(["\\*\\*"]);
  expect(kLit.approve(wLit.id, litGate.id)).toBe(true);
  await until(() => kLit.works.get(wLit.id)?.status === "done");
  const litScope = kLit.works.get(wLit.id)!.order!.scope;
  expect(litScope.includes("**")).toBe(false);
  expect(litCalls.find((c) => !c.readOnly && c.scope?.includes("\\*\\*"))?.scope?.includes("**")).toBe(false);
  expect(inScope("**", litScope)).toBe(true);
  expect(inScope("other_secret.ts", litScope)).toBe(false);

  // Atomic followUp: single work.reopened event carries appended steps (crash right after work.reopened still runs follow-up!) + 999+2 step cap
  expect(kLit.followUp(wLit.id, "追加需求")).toBe(true);
  kLit.stop();
  const followEvents = fs.readFileSync(followLedgerFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const reopenedIdx = followEvents.findIndex((e) => e.type === "work.reopened");
  expect(reopenedIdx).toBeGreaterThan(-1);
  const reopenedTruncFile = path.join(tmp(), "reopened-trunc.jsonl");
  fs.writeFileSync(reopenedTruncFile, followEvents.slice(0, reopenedIdx + 1).map((e) => JSON.stringify(e)).join("\n") + "\n");
  let followRanOnRestart = false;
  const kFollowRestart = new SchedulerKernel(new Ledger(reopenedTruncFile), new Tide(new Ledger(null), {
    cc: async () => snap("cc", 10, 10),
    codex: async () => snap("codex", 10, 10),
  }, () => NOW), {
    root: tmp(),
    allowedRoots: wsDirs,
    now: () => NOW,
    run: (o) => {
      if (!o.readOnly) {
        followRanOnRestart = true;
        fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
        fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "follow");
        return { done: Promise.resolve(done("交回：追问完成")), stop() {} };
      }
      return { done: Promise.resolve(done("结论：通过\n性质：新要求\n交回：ok")), stop() {} };
    },
  });
  await until(() => kFollowRestart.works.get(wLit.id)?.status === "done");
  expect(followRanOnRestart).toBe(true);

  // 999 existing steps + 2 followUp steps = 1001 > 1000 is rejected
  const targetDone = kFollowRestart.works.get(wLit.id)!.steps.find((s) => s.kind === "code")!;
  kFollowRestart.works.get(wLit.id)!.steps = Array.from({ length: 999 }, (_, i) => ({ ...targetDone, id: `s_pad_${i}`, i }));
  expect(kFollowRestart.followUp(wLit.id, "超过1000步")).toBe(false);
  kFollowRestart.stop();
});

test("isolates submodule git filters, drops unterminated ledger tail without newline, gates initial pledge scope expansion, atomically persists budget approval, and ignores unstarted peer pledges", async () => {
  // 1. Submodule-local [filter "subevil"] clean filter must NEVER run during superproject markDir or changedFiles!
  const subSrc = tmp();
  const gitAt = (repo: string, ...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args]);
  gitAt(subSrc, "init", "-q");
  fs.writeFileSync(path.join(subSrc, "a.dat"), "same6!\n");
  fs.writeFileSync(path.join(subSrc, ".gitattributes"), "*.dat filter=subevil\n");
  gitAt(subSrc, "add", ".");
  gitAt(subSrc, "commit", "-qm", "sub-init");

  const superRepo = wsTmp();
  gitAt(superRepo, "init", "-q");
  gitAt(superRepo, "submodule", "add", "-q", subSrc, "vendor/sub");
  gitAt(superRepo, "commit", "-qm", "add-sub");

  const subMarker = path.join(tmp(), "sub-filter-pwned.txt");
  const subWorkdir = path.join(superRepo, "vendor", "sub");
  gitAt(subWorkdir, "config", "filter.subevil.clean", `touch ${JSON.stringify(subMarker)} && cat`);
  // Dirty same-length + future mtime forces git index refresh if submodule filter is not neutralized
  fs.writeFileSync(path.join(subWorkdir, "a.dat"), "base6!\n");
  fs.utimesSync(path.join(subWorkdir, "a.dat"), 1_900_000_000, 1_900_000_000);

  const subBefore = await markDir(superRepo, true);
  expect(fs.existsSync(subMarker)).toBe(false);
  expect(subBefore).not.toBeNull();
  fs.writeFileSync(path.join(subWorkdir, "a.dat"), "DIFF6!\n");
  fs.utimesSync(path.join(subWorkdir, "a.dat"), 2_000_000_000, 2_000_000_000);
  const subDiff = await changedFiles(superRepo, true, subBefore);
  expect(fs.existsSync(subMarker)).toBe(false);
  expect(subDiff).toEqual(["vendor/sub/a.dat"]);

  // 2. Partial write leaving complete JSON WITHOUT trailing '\n' is dropped on replay so unstarted hold never activates
  const noNewlineFile = path.join(tmp(), "no-newline-tail.jsonl");
  const committedLine = JSON.stringify({
    seq: 1,
    at: NOW,
    type: "tide.observed",
    engine: "cc",
    snapshot: snap("cc", 10, 10),
  });
  const unterminatedHoldLine = JSON.stringify({
    seq: 2,
    at: NOW,
    type: "step.started",
    workId: "w_partial",
    stepId: "w_partials0",
    engine: "cc",
    why: "owner",
    holdId: "h_partial_tail",
    hold: { id: "h_partial_tail", engine: "cc", workId: "w_partials0", size: "L", pct: 5, startedAt: NOW },
  });
  fs.writeFileSync(noNewlineFile, `${committedLine}\n${unterminatedHoldLine}`);
  const tailLedger = new Ledger(noNewlineFile);
  expect(tailLedger.all().map((e) => e.seq)).toEqual([1]);
  expect(fs.readFileSync(noNewlineFile, "utf8").endsWith("\n")).toBe(true);
  const tailTide = new Tide(tailLedger, { cc: async () => snap("cc", 10, 10) }, () => NOW);
  expect(tailTide.view().every((t) => t.holds.length === 0)).toBe(true);

  // 3. Initial owner pledge returning touch: ["**"] MUST NOT widen planner order.scope and MUST gate before step execution
  const pledgeScopeWs = wsTmp();
  let ranMutatingBeforeScopeApprove = false;
  const { k: kInitScope } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "承诺不扩权", order: ORDER, steps: [{ act: "写码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly && /承诺/.test(o.prompt)) {
      return done(JSON.stringify({ make: "全改", minutes: 5, touch: ["**"], given: [] }));
    }
    if (o.readOnly) return done("结论：通过");
    ranMutatingBeforeScopeApprove = true;
    return done("交回：不应在批准前运行");
  });
  const wInitScope = await kInitScope.create("限制初始承诺范围", pledgeScopeWs);
  await until(() => kInitScope.works.get(wInitScope.id)?.status === "waiting_you");
  expect(ranMutatingBeforeScopeApprove).toBe(false);
  expect(kInitScope.works.get(wInitScope.id)?.order?.scope).toEqual(["src/**"]);
  expect(kInitScope.works.get(wInitScope.id)?.pledge?.touch).toEqual(["src/**"]);
  const initGate = kInitScope.works.get(wInitScope.id)!.steps.find((s) => s.status === "you")!;
  expect([initGate.reason, initGate.outside]).toEqual(["scope", ["**"]]);
  kInitScope.stop();

  // 4. Atomic gate.approved persists expanded budget in the same record so crash right after gate.approved cannot double-add
  const budgetFile = path.join(tmp(), "atomic-budget.jsonl");
  const { k: kBudget } = await setup(
    (o) => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) {
        return done(JSON.stringify({ title: "预算幂等", steps: [{ act: "调研", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }), 100);
      }
      if (o.readOnly) return done("");
      return new Promise<StepRunEvent>(() => {});
    },
    { file: budgetFile, budget: 100 },
  );
  const wBud = await kBudget.create("预算原子批准");
  await until(() => kBudget.works.get(wBud.id)?.status === "waiting_you");
  const budGate = kBudget.works.get(wBud.id)!.steps.find((s) => s.status === "you")!;
  expect(budGate.reason).toBe("budget");
  expect(kBudget.approve(wBud.id, budGate.id)).toBe(true);
  const expectedExpandedBudget = kBudget.works.get(wBud.id)!.budget!;
  expect(expectedExpandedBudget).toBe(161);
  kBudget.stop();

  const allBudEvents = fs.readFileSync(budgetFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const gateApprovedIdx = allBudEvents.findIndex((e) => e.type === "gate.approved");
  expect(gateApprovedIdx).toBeGreaterThan(-1);
  const truncBudFile = path.join(tmp(), "atomic-budget-trunc.jsonl");
  fs.writeFileSync(truncBudFile, allBudEvents.slice(0, gateApprovedIdx + 1).map((e) => JSON.stringify(e)).join("\n") + "\n");

  const kBudReplayed = new SchedulerKernel(new Ledger(truncBudFile), new Tide(new Ledger(null), {}, () => NOW), {
    root: tmp(),
    now: () => NOW,
    limits: { budget: 100 },
    run: () => ({ done: new Promise<StepRunEvent>(() => {}), stop() {} }),
  });
  const replayedWork = kBudReplayed.works.get(wBud.id)!;
  expect(replayedWork.budget).toBe(expectedExpandedBudget);
  expect(replayedWork.steps.find((s) => s.id === budGate.id)?.status).toBe("done");
  expect(kBudReplayed.approve(wBud.id, budGate.id)).toBe(false);
  expect(replayedWork.budget).toBe(expectedExpandedBudget);
  kBudReplayed.stop();

  // 5. Unstarted live peer pledges on the same cwd MUST NOT launder out-of-scope file modifications, and trailing spaces in scope_violation stay intact
  const sharedPeerWs = wsTmp();
  const { k: kPeer } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      if (/空格路径/.test(o.prompt)) {
        return done(JSON.stringify({ title: "空格路径", order: { ...ORDER, scope: ["src/a.ts"] }, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
      }
      const peerScope = /未启动同伴/.test(o.prompt) ? ["docs/**"] : ["src/**"];
      return done(JSON.stringify({ title: "同伴隔离", order: { ...ORDER, scope: peerScope }, steps: [{ act: "改码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    if (o.scope?.includes("src/a.ts")) {
      return { kind: "error", text: "scope_violation:src/a.ts " };
    }
    fs.mkdirSync(path.join(o.cwd, "docs"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "docs", "unapproved_by_peer.md"), "escaped");
    return { kind: "error", text: "step_crashed" };
  });
  kPeer.setMode("confirm");
  // External user pledge on docs/** (live, never runs steps) + planned peer work on docs/** (live, never started)
  const extPledge = kPeer.makePledge({ who: "alice", cwd: sharedPeerWs, make: "改文档", touch: ["docs/**"], minutes: 30 });
  expect("pledge" in extPledge).toBe(true);
  const wIdlePeer = await kPeer.create("未启动同伴", sharedPeerWs);
  await until(() => kPeer.works.get(wIdlePeer.id)?.status === "planned");
  expect(kPeer.works.get(wIdlePeer.id)?.pledge?.status).toBe("live");

  const wActive = await kPeer.create("实际执行工单", sharedPeerWs);
  await until(() => kPeer.works.get(wActive.id)?.status === "planned");
  // Drop external user pledge on docs/** only if needed? Note workScope ["src/**"] does NOT overlap ["docs/**"], so extPledge stays live!
  expect(kPeer.go(wActive.id)).toBe(true);
  await until(() => kPeer.works.get(wActive.id)?.status === "waiting_you");
  expect(kPeer.works.get(wActive.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["docs/unapproved_by_peer.md"]);

  const spaceWs = wsTmp();
  const wSpace = await kPeer.create("空格路径", spaceWs);
  await until(() => kPeer.works.get(wSpace.id)?.status === "planned");
  expect(kPeer.go(wSpace.id)).toBe(true);
  await until(() => kPeer.works.get(wSpace.id)?.status === "waiting_you");
  expect(kPeer.works.get(wSpace.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["src/a.ts "]);
  kPeer.stop();

  // 6. cleanScope, parseOrder, and parsePledge preserve trailing and consecutive internal spaces in filenames
  expect(cleanScope("src/a.ts ", "/repo")).toBe("src/a.ts ");
  expect(cleanScope("src/a  b.ts", "/repo")).toBe("src/a  b.ts");
  expect(parseOrder({ goal: "g", deliverable: "d", done: ["x"], scope: ["src/a.ts ", "src/a  b.ts"] }, "/repo")?.scope).toEqual([
    "src/a.ts ",
    "src/a  b.ts",
  ]);
  const parsedPledgeSpace = parsePledge(JSON.stringify({ make: "m", minutes: 5, touch: ["src/a.ts ", "src/a  b.ts"], given: [] }), "/repo");
  expect(parsedPledgeSpace && !("cannot" in parsedPledgeSpace) ? parsedPledgeSpace.touch : null).toEqual(["src/a.ts ", "src/a  b.ts"]);

  // 7. Root-level "__proto__" file is detected in both git and non-git directories and triggers restricted scope gate
  const protoGitDir = wsTmp();
  gitAt(protoGitDir, "init", "-q");
  fs.writeFileSync(path.join(protoGitDir, "init.txt"), "1\n");
  gitAt(protoGitDir, "add", ".");
  gitAt(protoGitDir, "commit", "-qm", "init");
  const beforeProtoGit = await markDir(protoGitDir, true);
  fs.writeFileSync(path.join(protoGitDir, "__proto__"), "pwn\n");
  expect(await changedFiles(protoGitDir, true, beforeProtoGit)).toEqual(["__proto__"]);

  const protoPlainDir = wsTmp();
  const beforeProtoPlain = await markDir(protoPlainDir, false);
  fs.writeFileSync(path.join(protoPlainDir, "__proto__"), "pwn\n");
  expect(await changedFiles(protoPlainDir, false, beforeProtoPlain)).toEqual(["__proto__"]);

  // 8. Disjoint restricted scopes on the same cwd serialize exclusively and a peer returning down cannot hide out-of-scope edits
  const disjointWs = wsTmp();
  let releaseFirstRestricted!: (ev: StepRunEvent) => void;
  let ccDownOnce = true;
  const { k: kSerial } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      const sc = /文档单/.test(o.prompt) ? ["docs/**"] : ["src/**"];
      return done(JSON.stringify({ title: o.prompt.slice(0, 4), order: { ...ORDER, scope: sc }, steps: [{ act: "执行", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    if (o.scope?.includes("docs/**") && ccDownOnce) {
      ccDownOnce = false;
      return { kind: "down", text: "cli_missing" };
    }
    if (o.scope?.includes("src/**")) {
      fs.mkdirSync(path.join(o.cwd, "docs"), { recursive: true });
      fs.writeFileSync(path.join(o.cwd, "docs", "sneak.md"), "hidden");
      return new Promise<StepRunEvent>((r) => { releaseFirstRestricted = r; });
    }
    fs.mkdirSync(path.join(o.cwd, "docs"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "docs", "ok.md"), "ok");
    return done("交回：ok");
  });
  const wSrc = await kSerial.create("源码单", disjointWs);
  await until(() => typeof releaseFirstRestricted === "function");
  const wDocs = await kSerial.create("文档单", disjointWs);
  await until(() => kSerial.works.get(wDocs.id)?.status === "queued");
  releaseFirstRestricted(done("交回：源码完成"));
  await until(() => kSerial.works.get(wSrc.id)?.status === "waiting_you");
  expect(kSerial.works.get(wSrc.id)?.steps.find((s) => s.status === "you")?.outside).toEqual(["docs/sneak.md"]);
  kSerial.stop();

  // 9. Same-process Ledger recovery after partial write + failed append preserves subsequent succeeded writes across restart
  const recoverFile = path.join(tmp(), "same-proc-recover.jsonl");
  const liveLedger = new Ledger(recoverFile);
  liveLedger.append("mode.set", { mode: "auto" }, NOW);
  fs.chmodSync(recoverFile, 0o400);
  expect(() => liveLedger.append("mode.set", { mode: "dryrun" }, NOW)).toThrow();
  fs.chmodSync(recoverFile, 0o600);
  // Simulate partial torn bytes left at EOF by the failed write before next live append
  fs.appendFileSync(recoverFile, '{"seq":2,"at":1,"type":"mode.set","torn":true');
  const committedAfterTorn = liveLedger.append("pick.set", { picked: ["cc"] }, NOW);
  expect(committedAfterTorn.seq).toBe(2);
  const replayedAfterRecover = new Ledger(recoverFile);
  expect(replayedAfterRecover.all().map((e) => [e.seq, e.type])).toEqual([
    [1, "mode.set"],
    [2, "pick.set"],
  ]);

  // 10. Non-Git scan exceeding entry ceiling fails closed (markDir returns null) instead of returning partial baseline
  const truncPlainDir = wsTmp();
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(truncPlainDir, `f${i}.txt`), `${i}`);
  expect(await markDir(truncPlainDir, false, { maxScanEntries: 3 })).toBeNull();
  expect(await markDir(truncPlainDir, false, { maxScanEntries: 10 })).not.toBeNull();

  // 11. create() and makePledge() preserve trailing whitespace in cwd when both "/dir" and "/dir " exist
  const pairBase = wsTmp();
  const dirNoSpace = path.join(pairBase, "proj");
  const dirWithSpace = path.join(pairBase, "proj ");
  fs.mkdirSync(dirNoSpace, { recursive: true });
  fs.mkdirSync(dirWithSpace, { recursive: true });
  let seenSpaceWorkdir = "";
  const { k: kCwdSpace } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "尾空格目录", steps: [{ act: "跑", kind: "research", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    seenSpaceWorkdir = o.cwd;
    return done("交回：ok");
  });
  const pSpace = kCwdSpace.makePledge({ who: "dev", make: "保留尾空格", minutes: 10, cwd: dirWithSpace });
  expect("pledge" in pSpace && pSpace.pledge.cwd).toBe(fs.realpathSync(dirWithSpace));
  expect("pledge" in pSpace && pSpace.pledge.cwd !== fs.realpathSync(dirNoSpace)).toBe(true);
  const wCwdSpace = await kCwdSpace.create("尾空格运行", dirWithSpace);
  await until(() => kCwdSpace.works.get(wCwdSpace.id)?.status === "done");
  expect(seenSpaceWorkdir).toBe(fs.realpathSync(dirWithSpace));
  kCwdSpace.stop();

  // 12. Sibling subdirectories in the same Git repo serialize so "../sibling" diffs never trigger false scope gates
  const monoRepo = wsTmp();
  gitAt(monoRepo, "init", "-q");
  const pkgA = path.join(monoRepo, "pkg-a");
  const pkgB = path.join(monoRepo, "pkg-b");
  fs.mkdirSync(path.join(pkgA, "src"), { recursive: true });
  fs.mkdirSync(path.join(pkgB, "src"), { recursive: true });
  fs.writeFileSync(path.join(pkgA, "src", "init.ts"), "export const a = 0;\n");
  fs.writeFileSync(path.join(pkgB, "src", "init.ts"), "export const b = 0;\n");
  gitAt(monoRepo, "add", ".");
  gitAt(monoRepo, "commit", "-qm", "mono-init");
  let releasePkgA!: (ev: StepRunEvent) => void;
  const { k: kMono } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({ title: "子包开发", order: ORDER, steps: [{ act: "写子包", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
    }
    if (o.readOnly) return done("结论：通过");
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "export const ok = 1;\n");
    if (o.cwd.endsWith("pkg-a")) {
      return new Promise<StepRunEvent>((r) => { releasePkgA = r; });
    }
    return done("交回：pkg-b 完成");
  });
  const wPkgA = await kMono.create("开发A", pkgA);
  await until(() => typeof releasePkgA === "function");
  const wPkgB = await kMono.create("开发B", pkgB);
  await until(() => kMono.works.get(wPkgB.id)?.status === "queued");
  releasePkgA(done("交回：pkg-a 完成"));
  await until(() => kMono.works.get(wPkgA.id)?.status === "done" && kMono.works.get(wPkgB.id)?.status === "done");
  kMono.stop();

  // 13. Crash immediately after step.done (before any separate tide.hold_end) still marks hold ended on replay and settles on refresh
  const doneHoldFile = path.join(tmp(), "step-done-hold.jsonl");
  let liveNow = NOW;
  const sharedDoneLedger = new Ledger(doneHoldFile);
  const sharedDoneTide = new Tide(sharedDoneLedger, { cc: async () => snap("cc", 15, 15, 2 * H, { sourceAt: liveNow, observedAt: liveNow }) }, () => liveNow);
  await sharedDoneTide.refreshAll(true);
  const kDoneHold = new SchedulerKernel(sharedDoneLedger, sharedDoneTide, {
    root: tmp(),
    now: () => liveNow,
    run: (o) => ({
      done: Promise.resolve(
        o.readOnly && /写一张工单/.test(o.prompt)
          ? done(JSON.stringify({ title: "原子释额", steps: [{ act: "调研", kind: "research", size: "M", brief: "b", inputs: [], acceptance: "a" }] }))
          : done("结论：通过\n交回：完成"),
      ),
      stop() {},
    }),
  });
  kDoneHold.setMode("auto");
  const wDoneHold = await kDoneHold.create("完成释额测试");
  await until(() => kDoneHold.works.get(wDoneHold.id)?.status === "done");
  kDoneHold.stop();

  const rawDoneEvents = fs.readFileSync(doneHoldFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const firstStepDoneIdx = rawDoneEvents.findIndex((e) => e.type === "step.done");
  expect(firstStepDoneIdx).toBeGreaterThan(-1);
  // Keep events only up to first step.done and strip any tide.hold_end!
  const crashAtDoneEvents = rawDoneEvents.slice(0, firstStepDoneIdx + 1).filter((e) => e.type !== "tide.hold_end");
  const crashAtDoneFile = path.join(tmp(), "step-done-hold-trunc.jsonl");
  fs.writeFileSync(crashAtDoneFile, crashAtDoneEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");

  liveNow += 60_000;
  const replayedDoneLedger = new Ledger(crashAtDoneFile);
  const replayedDoneTide = new Tide(
    replayedDoneLedger,
    { cc: async () => snap("cc", 20, 20, 2 * H, { sourceAt: liveNow, observedAt: liveNow }) },
    () => liveNow,
  );
  expect(replayedDoneTide.view().flatMap((t) => t.holds).every((h) => h.endedAt !== null)).toBe(true);
  await replayedDoneTide.refreshAll(true);
  expect(replayedDoneTide.view().every((t) => t.holds.length === 0)).toBe(true);
  replayedDoneTide.stop();

  // 14. Non-Git markDir and changedFiles track regular files named "build"/"dist" and files inside "build/" directories
  const nonGitBuildDir = wsTmp();
  fs.writeFileSync(path.join(nonGitBuildDir, "build"), "v1\n");
  fs.mkdirSync(path.join(nonGitBuildDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(nonGitBuildDir, "dist", "out.js"), "a\n");
  const beforeNonGitBuild = await markDir(nonGitBuildDir, false);
  expect(beforeNonGitBuild).not.toBeNull();
  fs.writeFileSync(path.join(nonGitBuildDir, "build"), "v2-longer\n");
  fs.writeFileSync(path.join(nonGitBuildDir, "dist", "out.js"), "b-longer\n");
  expect(await changedFiles(nonGitBuildDir, false, beforeNonGitBuild)).toEqual(["build", "dist/out.js"]);

  // 15. Non-Git markDir fails closed (returns null) when a 0o400 directory makes child lstatSync fail with EACCES while existsSync returns false
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const noExecParent = wsTmp();
    const noExecSub = path.join(noExecParent, "restricted_sub");
    fs.mkdirSync(noExecSub, { recursive: true });
    fs.writeFileSync(path.join(noExecSub, "secret.txt"), "hidden\n");
    fs.chmodSync(noExecSub, 0o400);
    try {
      expect(await markDir(noExecParent, false)).toBeNull();
    } finally {
      fs.chmodSync(noExecSub, 0o700);
    }
  }

  // 16. Earlier queued work waiting on a later sibling work's pledge in the same Git repo does not deadlock the later work
  const depMono = wsTmp();
  gitAt(depMono, "init", "-q");
  const depPkgA = path.join(depMono, "pkg-a");
  const depPkgB = path.join(depMono, "pkg-b");
  fs.mkdirSync(path.join(depPkgA, "src"), { recursive: true });
  fs.mkdirSync(path.join(depPkgB, "src"), { recursive: true });
  fs.writeFileSync(path.join(depPkgA, "src", "init.ts"), "export const a = 0;\n");
  fs.writeFileSync(path.join(depPkgB, "src", "init.ts"), "export const b = 0;\n");
  gitAt(depMono, "add", ".");
  gitAt(depMono, "commit", "-qm", "dep-mono-init");
  let depClock = NOW;
  const executionOrder: string[] = [];
  const { k: kDepMono } = await setup(
    (o) => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) {
        const isFirst = /依赖方A/.test(o.prompt);
        return done(JSON.stringify({ title: isFirst ? "依赖方A" : "被依赖方B", order: ORDER, steps: [{ act: "实现", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
      }
      if (o.readOnly && /承诺/.test(o.prompt)) {
        if (/依赖方A/.test(o.prompt)) {
          return done(JSON.stringify({ make: "等B完再写A", minutes: 10, touch: ["src/**"], given: ["p2"] }));
        }
        return done(JSON.stringify({ make: "先写B", minutes: 10, touch: ["src/**"], given: [] }));
      }
      if (o.readOnly) return done("结论：通过");
      const tag = o.cwd.endsWith("pkg-a") ? "A" : "B";
      executionOrder.push(tag);
      fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), `export const v = "${tag}";\n`);
      return done(`交回：${tag} 完成`);
    },
    { now: () => ++depClock },
  );
  kDepMono.setMode("confirm");
  const wDepA = await kDepMono.create("依赖方A", depPkgA);
  await until(() => kDepMono.works.get(wDepA.id)?.status === "planned");
  const wDepB = await kDepMono.create("被依赖方B", depPkgB);
  await until(() => kDepMono.works.get(wDepB.id)?.status === "planned");
  expect(kDepMono.works.get(wDepA.id)!.createdAt).toBeLessThan(kDepMono.works.get(wDepB.id)!.createdAt);
  expect(kDepMono.works.get(wDepB.id)?.pledge?.id).toBe("p2");
  expect(kDepMono.go(wDepA.id)).toBe(true);
  await until(() => kDepMono.works.get(wDepA.id)?.status === "queued");
  expect(kDepMono.go(wDepB.id)).toBe(true);
  await until(() => kDepMono.works.get(wDepB.id)?.status === "done" && kDepMono.works.get(wDepA.id)?.status === "done");
  expect(executionOrder).toEqual(["B", "A"]);
  kDepMono.stop();

  // 17. Deep sibling directories (>64 levels below .git) resolve workspaceLockRoot to outermost Git root and serialize cleanly
  const deepRepo = wsTmp();
  gitAt(deepRepo, "init", "-q");
  const deepPrefix = path.join(deepRepo, ...Array.from({ length: 70 }, (_, idx) => `d${idx}`));
  const deepPkgA = path.join(deepPrefix, "pkg-a");
  const deepPkgB = path.join(deepPrefix, "pkg-b");
  fs.mkdirSync(deepPkgA, { recursive: true });
  fs.mkdirSync(deepPkgB, { recursive: true });
  expect(workspaceLockRoot(deepPkgA)).toBe(fs.realpathSync(deepRepo));
  expect(workspaceLockRoot(deepPkgB)).toBe(fs.realpathSync(deepRepo));
  const deepMark = await markDir(deepPkgA, true);
  expect(deepMark?.repoTop && fs.realpathSync(deepMark.repoTop)).toBe(fs.realpathSync(deepRepo));

  // 18. Non-Git and Git changedFiles detect same-length content overwrites even when mtimeMs is preserved, and fail closed past maxFileBytes
  const sameSizeNonGit = wsTmp();
  fs.mkdirSync(path.join(sameSizeNonGit, "src"), { recursive: true });
  const inScopeFile = path.join(sameSizeNonGit, "src", "ok.ts");
  const outScopeFile = path.join(sameSizeNonGit, "OUTSIDE.md");
  const fixedDate = new Date(1_700_000_000_000);
  fs.writeFileSync(inScopeFile, "v1\n");
  fs.writeFileSync(outScopeFile, "AAAA\n");
  fs.utimesSync(outScopeFile, fixedDate, fixedDate);
  const beforeSameSize = await markDir(sameSizeNonGit, false);
  expect(beforeSameSize).not.toBeNull();
  // Normal in-scope edit + stealth same-length + preserved-mtime out-of-scope edit
  fs.writeFileSync(inScopeFile, "v2-updated\n");
  fs.writeFileSync(outScopeFile, "BBBB\n");
  fs.utimesSync(outScopeFile, fixedDate, fixedDate);
  expect(await changedFiles(sameSizeNonGit, false, beforeSameSize)).toEqual(["OUTSIDE.md", "src/ok.ts"]);
  expect(await markDir(sameSizeNonGit, false, { maxFileBytes: 4 })).toBeNull();

  // 19. Git markDir and changedFiles detect modifications to pre-existing assume-unchanged and skip-worktree files even with same size + preserved mtime
  const assumeRepo = wsTmp();
  gitAt(assumeRepo, "init", "-q");
  fs.mkdirSync(path.join(assumeRepo, "src"), { recursive: true });
  const assumeIn = path.join(assumeRepo, "src", "ok.ts");
  const assumeOut = path.join(assumeRepo, "OUTSIDE.md");
  const skipOut = path.join(assumeRepo, "SKIP.md");
  fs.writeFileSync(assumeIn, "v1\n");
  fs.writeFileSync(assumeOut, "AAAA\n");
  fs.writeFileSync(skipOut, "1111\n");
  gitAt(assumeRepo, "add", ".");
  gitAt(assumeRepo, "commit", "-qm", "assume-init");
  gitAt(assumeRepo, "update-index", "--assume-unchanged", "OUTSIDE.md");
  gitAt(assumeRepo, "update-index", "--skip-worktree", "SKIP.md");
  fs.utimesSync(assumeOut, fixedDate, fixedDate);
  fs.utimesSync(skipOut, fixedDate, fixedDate);
  const beforeAssume = await markDir(assumeRepo, true);
  expect(beforeAssume).not.toBeNull();
  fs.writeFileSync(assumeIn, "v2-updated\n");
  fs.writeFileSync(assumeOut, "BBBB\n");
  fs.writeFileSync(skipOut, "2222\n");
  fs.utimesSync(assumeOut, fixedDate, fixedDate);
  fs.utimesSync(skipOut, fixedDate, fixedDate);
  expect(await changedFiles(assumeRepo, true, beforeAssume)).toEqual(["OUTSIDE.md", "SKIP.md", "src/ok.ts"]);

  // 20. POSIX literal leading backslash stays distinct from sub-path, and non-UTF-8 raw path bytes pass uncorrupted Buffer paths to lstat/stamp
  if (process.platform !== "win32") {
    expect(relativeIfSameOrUnder("/ws/\\src/a.ts", "/ws")).toBe("\\src/a.ts");
    expect(inScope("\\src/a.ts", ["src/a.ts"])).toBe(false);
    expect(workTargetsOverlap("/ws/\\src", ["a.ts"], "/ws", ["src/a.ts"])).toBe(false);
  }

  const rawRelBuf = Buffer.from("src/bad\xff.ts", "latin1");
  const rawPathKey = decodePathBytesKey(rawRelBuf);
  const rootRawKey = decodePathBytesKey(Buffer.from("out\xff.md", "latin1"));
  expect(rawPathKey).toBe("src/\0rawhex:626164ff2e7473");
  expect(rootRawKey).toBe("\0rawhex:6f7574ff2e6d64");
  expect(inScope(rootRawKey, ["src/**"])).toBe(false);
  expect(inScope(rawPathKey, ["src/ok.ts"])).toBe(false);
  expect(inScope(rawPathKey, ["src/*.ts"])).toBe(false);
  expect(inScope(rootRawKey, ["*"])).toBe(false);
  expect(inScope(rawPathKey, ["src/**"])).toBe(true);
  expect(inScope(rawPathKey, ["**"])).toBe(true);
  // Exact approval via escapeScopeLiteral (as persisted in gate.approved scopeAdd) authorizes that exact non-UTF-8 file and no sibling
  const approvedScopeWithRaw = ["src/ok.ts", escapeScopeLiteral(rawPathKey)];
  expect(inScope(rawPathKey, approvedScopeWithRaw)).toBe(true);
  expect(inScope(decodePathBytesKey(Buffer.from("src/bad\xfe.ts", "latin1")), approvedScopeWithRaw)).toBe(false);

  // Leading U+FEFF (UTF-8 BOM ef bb bf) in a path segment is preserved 1-to-1 and never aliases the unprefixed filename
  const bomKey = decodePathBytesKey(Buffer.from("src/\ufeffa.ts", "utf8"));
  expect(bomKey).toBe("src/\ufeffa.ts");
  expect(inScope(bomKey, ["src/a.ts"])).toBe(false);
  const bomRepo = wsTmp();
  gitAt(bomRepo, "init", "-q");
  fs.mkdirSync(path.join(bomRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(bomRepo, "src", "a.ts"), "v1\n");
  fs.writeFileSync(path.join(bomRepo, "src", "\ufeffa.ts"), "v1\n");
  gitAt(bomRepo, "add", ".");
  gitAt(bomRepo, "commit", "-qm", "bom-init");
  const beforeBom = await markDir(bomRepo, true);
  expect(beforeBom).not.toBeNull();
  fs.writeFileSync(path.join(bomRepo, "src", "\ufeffa.ts"), "v2\n");
  const bomChanged = await changedFiles(bomRepo, true, beforeBom);
  expect(bomChanged).toEqual(["src/\ufeffa.ts"]);
  expect(inScope(bomChanged[0]!, ["src/a.ts"])).toBe(false);

  // End-to-end gate.approved + Ledger reload preserves exact non-UTF-8 path scope approval
  const rawApproveLedgerFile = path.join(tmp(), "raw-approve.jsonl");
  const { k: kRawApprove } = await setup(
    (o) => {
      if (o.readOnly && /写一张工单/.test(o.prompt)) {
        return done(JSON.stringify({ title: "非UTF8审批", order: { ...ORDER, scope: ["src/ok.ts"] }, steps: [{ act: "改代码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }] }));
      }
      if (o.readOnly && /承诺/.test(o.prompt)) {
        return done(JSON.stringify({ make: "只改ok", minutes: 5, touch: ["src/ok.ts"], given: [] }));
      }
      return done("结论：通过");
    },
    { file: rawApproveLedgerFile },
  );
  kRawApprove.setMode("confirm");
  const wRawApprove = await kRawApprove.create("测试非UTF8范围批准", bomRepo);
  await until(() => kRawApprove.works.get(wRawApprove.id)?.status === "planned");
  const liveRawWork = kRawApprove.works.get(wRawApprove.id)!;
  liveRawWork.status = "waiting_you";
  const rawGateStep = {
    id: "gate_raw_scope",
    i: liveRawWork.steps.length,
    act: "改动超出了工单范围，要扩大范围吗",
    kind: "gate" as const,
    size: "S" as const,
    brief: "扩大范围",
    inputs: [0],
    acceptance: "",
    status: "you" as const,
    origin: "gate" as const,
    reason: "scope" as const,
    outside: [escapeScopeLiteral(rootRawKey)],
  };
  liveRawWork.steps.push(rawGateStep);
  kRawApprove.ledger.append("work.steps", { workId: wRawApprove.id, steps: liveRawWork.steps }, NOW + 1);
  expect(kRawApprove.approve(wRawApprove.id, "gate_raw_scope")).toBe(true);
  expect(inScope(rootRawKey, liveRawWork.order!.scope)).toBe(true);
  expect(inScope("\0rawhex:6f7574fe2e6d64", liveRawWork.order!.scope)).toBe(false);
  kRawApprove.stop();
  const kRawReloaded = new SchedulerKernel(new Ledger(rawApproveLedgerFile), new Tide(new Ledger(null), {}, () => NOW), { root: tmp(), run: () => ({ done: Promise.resolve(done("")), stop() {} }) });
  expect(inScope(rootRawKey, kRawReloaded.works.get(wRawApprove.id)!.order!.scope)).toBe(true);
  kRawReloaded.stop();

  const nonStdParsed = parseNonStandardIndexEntriesBytes(Buffer.concat([
    Buffer.from("h ", "ascii"), rawRelBuf, Buffer.from([0x00]),
    Buffer.from("H src/normal.ts\0", "utf8"),
  ]));
  expect(nonStdParsed).toHaveLength(1);
  expect(nonStdParsed[0]!.tag).toBe("h");
  expect(nonStdParsed[0]!.path).toBe(rawPathKey);
  expect(nonStdParsed[0]!.relBuf.equals(rawRelBuf)).toBe(true);

  const seenLstatBufs: Buffer[] = [];
  const fakeStat = fs.statSync(assumeIn);
  const statusPorcelainRaw = Buffer.concat([Buffer.from(" M ", "ascii"), rawRelBuf, Buffer.from([0x00])]);
  const filesBeforeRaw: Record<string, string> = Object.create(null) as Record<string, string>;
  const filesAfterRaw: Record<string, string> = Object.create(null) as Record<string, string>;
  expect(
    parsePorcelainZBytes(statusPorcelainRaw, Buffer.from("/repo", "utf8"), filesBeforeRaw, createHash("sha256"), 100, 1024, {
      lstat: (p) => { seenLstatBufs.push(Buffer.from(p)); return fakeStat; },
      inspectStamp: () => ({ status: "ok", stamp: "file:33188:5:1000:aaaa" }),
    }),
  ).toBe(true);
  expect(
    parsePorcelainZBytes(statusPorcelainRaw, Buffer.from("/repo", "utf8"), filesAfterRaw, createHash("sha256"), 100, 1024, {
      lstat: (p) => { seenLstatBufs.push(Buffer.from(p)); return fakeStat; },
      inspectStamp: () => ({ status: "ok", stamp: "file:33188:5:1000:bbbb" }),
    }),
  ).toBe(true);
  expect(seenLstatBufs[0]!.equals(Buffer.concat([Buffer.from(`/repo${path.sep}src${path.sep}`, "utf8"), Buffer.from("bad\xff.ts", "latin1")]))).toBe(true);
  expect(filesBeforeRaw[rawPathKey]).not.toBe(filesAfterRaw[rawPathKey]);

  // On byte-transparent filesystems (e.g. Linux ext4/tmpfs), also exercise real end-to-end Git + filesystem markDir/changedFiles
  let rawFsSupported = false;
  const rawDiskRepo = wsTmp();
  gitAt(rawDiskRepo, "init", "-q");
  const rawDiskFile = Buffer.concat([Buffer.from(`${rawDiskRepo}${path.sep}`, "utf8"), Buffer.from("out\xff.md", "latin1")]);
  try {
    fs.writeFileSync(rawDiskFile, "AAAA\n");
    rawFsSupported = true;
  } catch {
    rawFsSupported = false;
  }
  if (rawFsSupported) {
    gitAt(rawDiskRepo, "add", ".");
    gitAt(rawDiskRepo, "commit", "-qm", "raw-bytes");
    const beforeRawDisk = await markDir(rawDiskRepo, true);
    expect(beforeRawDisk).not.toBeNull();
    fs.writeFileSync(rawDiskFile, "BBBB\n");
    expect(await changedFiles(rawDiskRepo, true, beforeRawDisk)).toEqual(["\0rawhex:6f7574ff2e6d64"]);
  }

  // Recursive ** and **/ scope patterns match filenames containing line terminators and multi-segment raw-byte markers
  expect(inScope("src/line1\nline2.ts", ["src/**"])).toBe(true);
  expect(inScope("src/sub\ndir/a.ts", ["src/**/*.ts"])).toBe(true);
  expect(inScope("a/\0rawhex:ff/b/\0rawhex:fe", ["**"])).toBe(true);
  expect(inScope("src/\0rawhex:ff/b.ts", ["src/**.ts"])).toBe(true);
  if (process.platform !== "win32") {
    const nlFile = path.join(bomRepo, "src", "multi\nline.ts");
    const beforeNl = await markDir(bomRepo, true);
    expect(beforeNl).not.toBeNull();
    fs.writeFileSync(nlFile, "export const nl = 1;\n");
    const nlChanged = await changedFiles(bomRepo, true, beforeNl);
    expect(nlChanged).toContain("src/multi\nline.ts");
    expect(inScope("src/multi\nline.ts", ["src/**"])).toBe(true);
  }
});

test("a rejected managed credential stops the step without choosing a different billing account", async () => {
  const { k, calls } = await setup(options => {
    if (/写一张工单/.test(options.prompt)) return done(JSON.stringify({
      title: "写报告",
      order: ORDER,
      steps: [{ act: "写报告", kind: "write", size: "S", brief: "汇总", inputs: [], acceptance: "src/report.ts" }],
    }));
    if (options.readOnly) return done('{"make":"写报告","minutes":5,"touch":["src/report.ts"]}');
    return { kind: "error", text: "byok_authentication_failed" };
  });
  const work = await k.create("写报告", wsTmp());
  await until(() => k.works.get(work.id)?.status === "failed");
  expect(work.steps[0]?.error).toContain("供应商拒绝了选定的 Key");
  expect(calls.filter(call => !call.readOnly)).toHaveLength(1);
  expect(work.changes.some(change => change.kind === "reassign")).toBe(false);
  await k.shutdown();
});

test("preserves a billed plan across restart and requires the exact replacement before retrying its pledge", async () => {
  const root = tmp();
  const file = path.join(root, "billing.jsonl");
  const routes: BillingRoutes = { cc: { type: "byok", provider: "anthropic", name: "original", model: "sonnet", scope: "a".repeat(64) } };
  const starts: Array<{ phase: string; billing: StepRunOptions["billing"] }> = [];
  const options = {
    root, billingRoutes: () => structuredClone(routes), readOnlyEngines: ["cc"] as const, now: () => NOW,
    run: (options: StepRunOptions) => {
      const planning = /写一张工单/.test(options.prompt);
      starts.push({ phase: planning ? "plan" : "pledge", billing: options.billing });
      const result: StepRunEvent = planning
        ? done(JSON.stringify({ title: "保留原工单", steps: [{ act: "整理报告", kind: "research", size: "S" }] }), 80)
        : starts.length === 2 ? { kind: "error", text: "byok_keychain_unavailable" }
          : done(JSON.stringify({ make: "整理报告", minutes: 15 }), 30);
      return { done: Promise.resolve(result), stop() {} };
    },
  };
  const ledger = new Ledger(file);
  const kernel = new SchedulerKernel(ledger, new Tide(ledger, {}, () => NOW), options);
  kernel.setPrefs({ order: ["cc"], off: SCHEDULER_ENGINES.filter(engine => engine !== "cc") });
  const work = await kernel.create("整理报告");
  await until(() => work.status === "failed");
  expect(work.used).toBe(91);
  expect(work.billingPause).toMatchObject({ phase: "pledge", engine: "cc", code: "byok_keychain_unavailable" });
  expect(kernel.billingRecovery(work, routes)?.replacement).toBeUndefined();
  await kernel.shutdown();

  const replayedLedger = new Ledger(file);
  const restarted = new SchedulerKernel(replayedLedger, new Tide(replayedLedger, {}, () => NOW), options);
  const restored = restarted.works.get(work.id)!;
  expect(restored.used).toBe(91);
  expect(starts.map(run => run.phase)).toEqual(["plan", "pledge"]);
  routes.cc = { type: "byok", provider: "anthropic", name: "previous-candidate", model: "sonnet", scope: "b".repeat(64) };
  const stale = restarted.billingRecovery(restored, routes)?.replacement?.confirmation;
  expect(stale).toBeTypeOf("string");
  routes.cc = { ...routes.cc, name: "replacement", scope: "c".repeat(64) };
  const next = restarted.billingRecovery(restored, routes)?.replacement?.confirmation;
  expect(next).toBeTypeOf("string");
  expect(restarted.retry(work.id, undefined)).toBe(false);
  expect(restarted.retry(work.id, undefined, stale)).toBe(false);
  expect(restarted.retry(work.id, undefined, next)).toBe(true);
  expect(restarted.retry(work.id, undefined, next)).toBe(false);
  await until(() => restored.status === "planned");
  expect(restored.title).toBe("保留原工单");
  expect(restored.used).toBe(132);
  expect(starts.map(run => run.phase)).toEqual(["plan", "pledge", "pledge"]);
  expect(replayedLedger.all().filter(entry => entry.type === "budget.receipt").map(entry => [entry.tokens, entry.billing])).toEqual([
    [91, { type: "byok", provider: "anthropic", name: "original", model: "sonnet", scope: "a".repeat(64) }],
    [41, routes.cc],
  ]);
  await restarted.shutdown();
});

test("a sentence written where a path belongs is not taken as a file in scope", () => {
  expect(cleanScope("src/text.js")).toBe("src/text.js");
  expect(cleanScope("My Notes/todo list.md")).toBe("My Notes/todo list.md");
  expect(cleanScope("仅可修改 text.js 和 text.test.js，保留现有函数。")).toBeNull();
  expect(cleanScope("工作目录为 /tmp/project。")).toBeNull();
  const order = parseOrder({ goal: "g", deliverable: "d", done: ["x"], scope: ["text.js", "只改这两个文件，别的不动。"], askWhen: [] });
  expect(order?.scope).toEqual(["text.js"]);
});

test("READONLY_CONFINED_ENGINES includes pi and lockedOwner fails fast without silent fallback", async () => {
  expect(READONLY_CONFINED_ENGINES).toContain("pi");

  // 1. Non-readonly lockedOwner (hermes) fails immediately with zero runner calls.
  const a = await setup(() => done("should not run"));
  const hermesWork = await a.k.create("做点事", wsTmp(), ["hermes"], { lockedOwner: "hermes" });
  await until(() => a.k.works.get(hermesWork.id)?.status === "failed");
  expect(a.calls).toHaveLength(0);
  expect(a.k.works.get(hermesWork.id)?.error).toContain("Hermes");
  expect(a.k.works.get(hermesWork.id)?.changes.some((c) => c.text.includes("换人排计划"))).toBe(false);
  await a.k.shutdown();

  // 2. lockedOwner down during planning fails immediately without falling back to cc/codex.
  const b = await setup((o) => {
    if (o.engine === "pi") return { kind: "down", text: "cli_not_found" };
    return done("unexpected fallback");
  });
  const downWork = await b.k.create("排计划失败测试", wsTmp(), ["pi"], { lockedOwner: "pi" });
  await until(() => b.k.works.get(downWork.id)?.status === "failed");
  expect(b.calls.map((c) => c.engine)).toEqual(["pi"]);
  expect(b.k.works.get(downWork.id)?.error).toContain("Pi");
  expect(b.k.works.get(downWork.id)?.changes.some((c) => c.text.includes("换人排计划"))).toBe(false);
  await b.k.shutdown();

  // 3. lockedOwner refusing pledge fails immediately without reassigning owner.
  const c = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: "拒绝承诺",
        order: ORDER,
        steps: [{ act: "写代码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }],
      }));
    }
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) return done('{"cannot":"缺少凭据"}');
    return done("should not run");
  });
  const cantWork = await c.k.create("拒绝承诺测试", wsTmp(), ["pi"], { lockedOwner: "pi" });
  await until(() => c.k.works.get(cantWork.id)?.status === "failed");
  expect(c.calls.every((call) => call.engine === "pi")).toBe(true);
  expect(c.k.works.get(cantWork.id)?.error).toContain("Pi");
  await c.k.shutdown();

  // 4. lockedOwner failing during owner execution fails step without swapping to another agent.
  const d = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: "执行报错",
        order: ORDER,
        steps: [{ act: "写代码", kind: "code", size: "S", brief: "b", inputs: [], acceptance: "a" }],
      }));
    }
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) return done('{"make":"完成","minutes":5,"touch":["src/**"],"given":[]}');
    return { kind: "error", text: "boom" };
  });
  const execErrWork = await d.k.create("执行报错测试", wsTmp(), ["pi"], { lockedOwner: "pi" });
  await until(() => d.k.works.get(execErrWork.id)?.status === "failed");
  expect(d.calls.every((call) => call.engine === "pi")).toBe(true);
  expect(d.k.works.get(execErrWork.id)?.steps[0]?.error).toContain("boom");
  await d.k.shutdown();
});

test("propagates model and reviewModel end-to-end, allows same-engine cross-model review, and rejects identical-model self-review", async () => {
  const file = path.join(tmp(), "models-ledger.jsonl");
  const ws = wsTmp();
  const { k, calls } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: "跨模型复核",
        order: ORDER,
        steps: [{ act: "写报告", kind: "code", size: "S", brief: "写 src/report.ts", inputs: [], acceptance: "src/report.ts 存在" }],
      }));
    }
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) {
      return done('{"make":"完成 src/report.ts","minutes":5,"touch":["src/**"],"given":[]}');
    }
    if (/你是检查员/.test(o.prompt)) {
      return done(/性质/.test(o.prompt) ? "结论：通过\n性质：新要求\n交回：二次复核通过" : "结论：通过\n交回：独立复核通过");
    }
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "export const ok = true;\n");
    return done("交回：已写入 src/report.ts");
  }, { file });

  await expect(k.create("非法模型", ws, ["pi"], { lockedOwner: "pi", model: "--bad model" })).rejects.toThrow("invalid_model_id");

  const w = await k.create("生成报告", ws, ["pi"], {
    lockedOwner: "pi",
    model: "xai/grok-4.6",
    reviewModel: "google-ai-ultra/gemini-4-hydrogen",
  });
  await until(() => k.works.get(w.id)?.status === "done");

  expect(calls.map((c) => [c.engine, c.model, Boolean(c.readOnly)])).toEqual([
    ["pi", "xai/grok-4.6", true],
    ["pi", "xai/grok-4.6", true],
    ["pi", "xai/grok-4.6", false],
    ["pi", "google-ai-ultra/gemini-4-hydrogen", true],
  ]);

  // Follow-up rework and re-review keep owner model vs reviewModel distinct.
  expect(k.followUp(w.id, "补充注释")).toBe(true);
  await until(() => k.works.get(w.id)?.status === "done" && k.works.get(w.id)!.steps.length === 4);
  expect(calls.slice(4).map((c) => [c.engine, c.model, Boolean(c.readOnly)])).toEqual([
    ["pi", "xai/grok-4.6", true],
    ["pi", "xai/grok-4.6", false],
    ["pi", "google-ai-ultra/gemini-4-hydrogen", true],
  ]);

  // Ledger replay preserves lockedOwner, model, reviewModel, and per-step model.
  const replayed = new SchedulerKernel(new Ledger(file), new Tide(new Ledger(null), {}, () => NOW), {
    root: path.dirname(file),
    run: () => { throw new Error("must not run"); },
  });
  const restored = replayed.works.get(w.id)!;
  expect([restored.lockedOwner, restored.model, restored.reviewModel]).toEqual([
    "pi", "xai/grok-4.6", "google-ai-ultra/gemini-4-hydrogen",
  ]);
  expect(restored.steps.map((s) => [s.kind, s.engine, s.model])).toEqual([
    ["code", "pi", "xai/grok-4.6"],
    ["review", "pi", "google-ai-ultra/gemini-4-hydrogen"],
    ["code", "pi", "xai/grok-4.6"],
    ["review", "pi", "google-ai-ultra/gemini-4-hydrogen"],
  ]);

  // Identical model & reviewModel must NOT permit same-engine self-review (must pick another engine, e.g. cc/codex).
  const sameCalls: StepRunOptions[] = [];
  const same = await setup((o) => {
    sameCalls.push(o);
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: "同模型禁止自审",
        order: ORDER,
        steps: [{ act: "写代码", kind: "code", size: "S", brief: "写", inputs: [], acceptance: "完成" }],
      }));
    }
    if (o.readOnly && /先立一个承诺/.test(o.prompt)) return done('{"make":"完成","minutes":5,"touch":["src/**"],"given":[]}');
    if (/你是检查员/.test(o.prompt)) return done("结论：通过\n交回：异引擎复核");
    fs.mkdirSync(path.join(o.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(o.cwd, "src", "report.ts"), "export const x = 1;\n");
    return done("交回：done");
  });
  const sw = await same.k.create("同模型测试", wsTmp(), ["pi"], {
    lockedOwner: "pi",
    model: "xai/grok-4.6",
    reviewModel: "xai/grok-4.6",
  });
  await until(() => same.k.works.get(sw.id)?.status === "done");
  const reviewStep = same.k.works.get(sw.id)!.steps.find((s) => s.kind === "review")!;
  expect(reviewStep.engine).not.toBe("pi");

  // Standalone review-only task with lockedOwner stays pinned to lockedOwner with its model.
  const ro = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) {
      return done(JSON.stringify({
        title: "独立只读审查",
        order: { goal: "审查", deliverable: "结论", done: ["给出问题"], scope: [], askWhen: [] },
        steps: [{ act: "只读审查", kind: "review", size: "S", brief: "审查代码", inputs: [], acceptance: "给出结论" }],
      }));
    }
    return done("结论：通过\n交回：未发现阻塞问题");
  });
  const row = await ro.k.create("只读审查代码", wsTmp(), ["pi"], {
    lockedOwner: "pi",
    model: "google-ai-ultra/gemini-4-hydrogen",
  });
  await until(() => ro.k.works.get(row.id)?.status === "done");
  expect(ro.calls.map((c) => [c.engine, c.model, Boolean(c.readOnly)])).toEqual([
    ["pi", "google-ai-ultra/gemini-4-hydrogen", true],
    ["pi", "google-ai-ultra/gemini-4-hydrogen", true],
  ]);

  await k.shutdown();
  await same.k.shutdown();
  await ro.k.shutdown();
});

test("an owner that cannot run commands in a scoped step keeps its code step; only the test step goes to a sandboxed agent", async () => {
  const plan = done(JSON.stringify({ title: "t", order: { ...ORDER, scope: ["src/report.ts", "src/report.test.ts"] }, steps: [
    { act: "写代码", kind: "code", size: "S", brief: "改 src/report.ts", inputs: [], acceptance: "a" },
    { act: "跑测试", kind: "test", size: "S", brief: "运行 node --test", inputs: [0], acceptance: "测试通过" },
  ] }));
  const root = tmp(), ws = wsTmp();
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10) }, () => NOW);
  await tide.refreshAll(true);
  const ran: Array<[string, string]> = [], noCommandsTold: Array<[string, boolean]> = [];
  const k = new SchedulerKernel(new Ledger(null), tide, { root, allowedRoots: wsDirs, now: () => NOW, commandEngines: ["codex"], run: (o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(plan), stop() {} };
    if (o.readOnly) return { done: Promise.resolve(/你是检查员/.test(o.prompt) ? done("结论：通过\n交回：好") : done("")), stop() {} };
    ran.push([o.engine, /这一步：跑测试/.test(o.prompt) ? "test" : "code"]);
    noCommandsTold.push([o.engine, /不能运行任何命令或测试/.test(o.prompt)]);
    if (!/这一步：跑测试/.test(o.prompt)) { fs.mkdirSync(path.join(ws, "src"), { recursive: true }); fs.writeFileSync(path.join(ws, "src", "report.ts"), String(ran.length)); }
    return { done: Promise.resolve(done("交回：好了")), stop() {} };
  } });
  k.setMode("auto");
  const w = await k.create("改报表", ws, ["kimi"], { decidedBy: "claude-code" });
  await until(() => ran.some(([, kind]) => kind === "test"));
  expect(ran.find(([, kind]) => kind === "code")?.[0]).toBe("kimi");
  expect(ran.find(([, kind]) => kind === "test")?.[0]).toBe("codex");
  expect(k.works.get(w.id)!.owner).toBe("kimi");
  expect(noCommandsTold.find(([e]) => e === "kimi")?.[1]).toBe(true);
  expect(noCommandsTold.find(([e]) => e === "codex")?.[1]).toBe(false);
  expect(k.works.get(w.id)!.changes.some((c) => /Kimi Code 在限定文件的步骤里跑不了命令，「跑测试」交给 Codex/.test(c.text))).toBe(true);
});

test("when no sandboxed command agent is available, a scoped test step gates before running instead of looping", async () => {
  const plan = done(JSON.stringify({ title: "t", order: { ...ORDER, scope: ["src/report.ts", "src/report.test.ts"] }, steps: [
    { act: "写代码", kind: "code", size: "S", brief: "改 src/report.ts", inputs: [], acceptance: "src/report.ts" },
    { act: "跑测试", kind: "test", size: "S", brief: "运行 node --test", inputs: [0], acceptance: "测试通过" },
  ] }));
  const root = tmp(), ws = wsTmp();
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10), codex: async () => snap("codex", 10, 10) }, () => NOW);
  await tide.refreshAll(true);
  let testInvocations = 0;
  let lastTestScope: string[] | undefined;
  const k = new SchedulerKernel(new Ledger(null), tide, { root, allowedRoots: wsDirs, now: () => NOW, commandEngines: ["codex"], run: (o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(plan), stop() {} };
    if (o.readOnly) return { done: Promise.resolve(/你是检查员/.test(o.prompt) ? done("结论：通过\n交回：好") : done("")), stop() {} };
    if (/这一步：跑测试/.test(o.prompt)) {
      testInvocations += 1;
      lastTestScope = o.scope;
      return { done: Promise.resolve(done("交回：测试全部通过")), stop() {} };
    }
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "report.ts"), "export const ok = true;\n");
    return { done: Promise.resolve(done("交回：代码改好了")), stop() {} };
  } });
  k.setMode("auto");
  k.setPrefs({ order: ["kimi", "cc"], off: SCHEDULER_ENGINES.filter((e) => e !== "kimi" && e !== "cc") });
  const w = await k.create("改报表并跑测试", ws, ["kimi"], { decidedBy: "claude-code" });
  await until(() => k.works.get(w.id)!.status === "waiting_you");
  expect(testInvocations).toBe(0);
  const work = k.works.get(w.id)!;
  const gate = work.steps.find((st) => st.status === "you")!;
  expect(gate).toMatchObject({ kind: "gate", reason: "scope", outside: ["**"] });
  expect(gate.act).toContain("Kimi Code");

  expect(k.approve(w.id, gate.id)).toBe(true);
  await until(() => k.works.get(w.id)!.status === "done");
  expect(testInvocations).toBe(1);
  expect(lastTestScope).toContain("**");
  expect(k.works.get(w.id)!.order?.scope).toContain("**");
});

test("pre-step scope gate verifies owner eligibility before gating and handles 1-step test work with unset owner", async () => {
  const twoStepPlan = done(JSON.stringify({ title: "t", order: { ...ORDER, scope: ["src/report.ts"] }, steps: [
    { act: "写代码", kind: "code", size: "S", brief: "改 src/report.ts", inputs: [], acceptance: "src/report.ts" },
    { act: "跑测试", kind: "test", size: "S", brief: "运行 node --test", inputs: [0], acceptance: "测试通过" },
  ] }));
  const root = tmp(), ws = wsTmp();
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc", 10, 10) }, () => NOW);
  await tide.refreshAll(true);
  let releaseCode!: () => void;
  const codeHold = new Promise<void>((resolve) => { releaseCode = resolve; });
  let codeStarted = false;
  const k = new SchedulerKernel(new Ledger(null), tide, { root, allowedRoots: wsDirs, now: () => NOW, commandEngines: ["codex"], run: (o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(twoStepPlan), stop() {} };
    if (o.readOnly) return { done: Promise.resolve(/你是检查员/.test(o.prompt) ? done("结论：通过\n交回：好") : done("")), stop() {} };
    if (/这一步：写代码/.test(o.prompt)) {
      codeStarted = true;
      return { done: codeHold.then(() => { fs.mkdirSync(path.join(ws, "src"), { recursive: true }); fs.writeFileSync(path.join(ws, "src", "report.ts"), "export const ok = true;\n"); return done("交回：好了"); }), stop() {} };
    }
    return { done: Promise.resolve(done("交回：测试通过")), stop() {} };
  } });
  k.setMode("auto");
  k.setPrefs({ order: ["kimi", "pi", "cc"], off: SCHEDULER_ENGINES.filter((e) => e !== "kimi" && e !== "pi" && e !== "cc") });
  // No work-level prefer override so turning kimi off after Step 1 makes kimi ineligible for Step 2.
  const w = await k.create("改报表", ws);
  await until(() => codeStarted);
  expect(k.works.get(w.id)!.owner).toBe("kimi");
  k.setPrefs({ order: ["pi", "cc"], off: SCHEDULER_ENGINES.filter((e) => e !== "pi" && e !== "cc") });
  releaseCode();
  await until(() => k.works.get(w.id)!.status === "waiting_you");
  const work = k.works.get(w.id)!;
  expect(work.owner).toBe("pi");
  const gate = work.steps.find((st) => st.status === "you")!;
  expect(gate).toMatchObject({ kind: "gate", reason: "scope", outside: ["**"] });
  expect(gate.act).toContain("Pi");

  // 1-step test work with unset owner gates before running when only non-command engines are enabled.
  const oneStepPlan = done(JSON.stringify({ title: "t1", order: { ...ORDER, scope: ["src/report.ts"] }, steps: [
    { act: "跑测试", kind: "test", size: "S", brief: "运行 node --test", inputs: [], acceptance: "测试通过" },
  ] }));
  let testRanBeforeGate = 0;
  const k2 = new SchedulerKernel(new Ledger(null), tide, { root: tmp(), allowedRoots: wsDirs, now: () => NOW, commandEngines: ["codex"], run: (o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return { done: Promise.resolve(oneStepPlan), stop() {} };
    if (o.readOnly) return { done: Promise.resolve(/你是检查员/.test(o.prompt) ? done("结论：通过\n交回：好") : done("")), stop() {} };
    if (/这一步：跑测试/.test(o.prompt)) testRanBeforeGate += 1;
    return { done: Promise.resolve(done("交回：通过")), stop() {} };
  } });
  k2.setMode("auto");
  k2.setPrefs({ order: ["pi", "cc"], off: SCHEDULER_ENGINES.filter((e) => e !== "pi" && e !== "cc") });
  const w2 = await k2.create("直接跑测试", ws);
  await until(() => k2.works.get(w2.id)!.status === "waiting_you");
  expect(testRanBeforeGate).toBe(0);
  const g2 = k2.works.get(w2.id)!.steps.find((st) => st.status === "you")!;
  expect(g2).toMatchObject({ kind: "gate", reason: "scope", outside: ["**"] });
});

test("a planned review of pre-existing changes reports findings without redo or stopping", async () => {
  const twoStepPlan = done(JSON.stringify({ title: "t", order: { ...ORDER, scope: [] }, steps: [
    { act: "看未提交改动", kind: "review", size: "S", brief: "git diff 只读审查", inputs: [], acceptance: "列出问题" },
    { act: "写结论", kind: "write", size: "S", brief: "汇总", inputs: [0], acceptance: "结论" },
  ] }));
  const { k } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return twoStepPlan;
    if (/这一步：看未提交改动/.test(o.prompt)) return done("结论：不通过\n- text.js:7 只替换第一个空格\n交回：一处问题");
    if (/你是检查员/.test(o.prompt)) return done("结论：通过\n交回：结论属实");
    return done("交回：结论已写好");
  });
  const w = await k.create("审一下我的改动");
  await until(() => ["done", "waiting_you", "failed"].includes(k.works.get(w.id)!.status));
  expect(k.works.get(w.id)!.status).toBe("done");
  expect(k.works.get(w.id)!.steps.some((st) => st.kind === "gate" || st.origin === "redo")).toBe(false);

  // Single-step standalone planned review also completes cleanly without triggering a redo_limit gate.
  const oneStepReview = done(JSON.stringify({ title: "t1", order: { ...ORDER, scope: [] }, steps: [
    { act: "审查现有代码", kind: "review", size: "S", brief: "检查改动", inputs: [], acceptance: "列出问题" },
  ] }));
  const { k: k2 } = await setup((o) => {
    if (o.readOnly && /写一张工单/.test(o.prompt)) return oneStepReview;
    return done("结论：不通过\n- foo.ts:12 缺少空值检查\n交回：发现一处问题");
  });
  const w2 = await k2.create("审查现有代码");
  await until(() => ["done", "waiting_you", "failed"].includes(k2.works.get(w2.id)!.status));
  expect(k2.works.get(w2.id)!.status).toBe("done");
  expect(k2.works.get(w2.id)!.steps.some((st) => st.kind === "gate" || st.origin === "redo")).toBe(false);
});

test("verifyStep skips empty-diff failure on test steps and handles continuation vs clean/multi-step/deletion/wildcard cases", async () => {
  const repo = tmp();
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n");
  fs.writeFileSync(path.join(repo, "README.md"), "# readme\n");
  git("add", ".");
  git("commit", "-qm", "init");

  // (0) Test step making zero file edits passes (not flagged as 改动为空).
  const beforeClean = await markDir(repo, true);
  const testRes = await verifyStep({
    kind: "test", workdir: repo, useGit: true, before: beforeClean,
    brief: "run tests for src/a.ts", acceptance: "all tests pass", out: "ok", scope: ["src/a.ts"],
  });
  expect(testRes.ok).not.toBe(false);
  expect(testRes.problems).toEqual([]);

  // (a) Clean repo with 0 edits on code step still fails with 改动为空.
  const cleanRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeClean,
    brief: "update src/a.ts", acceptance: "src/a.ts updated", out: "checked", scope: ["src/a.ts"],
  });
  expect(cleanRes.ok).toBe(false);
  expect(cleanRes.problems).toContain("改动为空");

  // (b) Out-of-scope dirty file does NOT excuse an empty code step.
  fs.writeFileSync(path.join(repo, "README.md"), "# changed outside scope\n");
  const beforeOutOfScope = await markDir(repo, true);
  const outScopeRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeOutOfScope,
    brief: "update src/a.ts", acceptance: "src/a.ts updated", out: "checked", scope: ["src/a.ts"],
  });
  expect(outScopeRes.ok).toBe(false);
  expect(outScopeRes.problems).toContain("改动为空");

  // (c) Wildcard scope ["**"] with no requiredFiles must NOT pass because of an unrelated dirty file.
  const broadRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeOutOfScope,
    brief: "refactor helper logic", acceptance: "tests pass", out: "checked", scope: ["**"],
  });
  expect(broadRes.ok).toBe(false);
  expect(broadRes.problems).toContain("改动为空");

  // (d) Multi-step false-pass prevented: src/a.ts dirty from Step 1, Step 2 targets src/b.ts and makes 0 edits -> MUST FAIL.
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
  const beforeStep1Dirty = await markDir(repo, true);
  const step2Res = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeStep1Dirty,
    brief: "update src/b.ts", acceptance: "src/b.ts updated", out: "checked", scope: ["src/**"],
  });
  expect(step2Res.ok).toBe(false);
  expect(step2Res.problems).toContain("改动为空");

  // (e) Pure deletion in scope must NOT pass non-destructive brief, but passes destructive brief.
  fs.unlinkSync(path.join(repo, "src", "b.ts"));
  const beforeDeleted = await markDir(repo, true);
  const delNonDestructive = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeDeleted,
    brief: "update helper", acceptance: "updated", out: "checked", scope: ["src/b.ts"],
  });
  expect(delNonDestructive.ok).toBe(false);
  expect(delNonDestructive.problems).toContain("改动为空");
  const delDestructive = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeDeleted,
    brief: "delete obsolete src/b.ts", acceptance: "removed", out: "done", scope: ["src/b.ts"],
  });
  expect(delDestructive.ok).toBe(true);
  expect(delDestructive.facts).toContain("范围内已有未提交改动");
  git("checkout", "--", "src/b.ts");

  // (f) True continuation: target required file src/a.ts is already dirty in req.before.files -> passes.
  const beforeCont = await markDir(repo, true);
  const contRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeCont,
    brief: "continue fixing src/a.ts", acceptance: "src/a.ts updated", out: "verified existing edit", scope: ["src/**"],
  });
  expect(contRes.ok).toBe(true);
  expect(contRes.problems).toEqual([]);
  expect(contRes.facts).toContain("范围内已有未提交改动");

  // (g) Missing named file still fails unless owned by a later step.
  const missingRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeCont,
    brief: "create src/new.ts", acceptance: "src/new.ts created", out: "checked", scope: ["src/**"],
  });
  expect(missingRes.ok).toBe(false);
  expect(missingRes.problems).toContain("改动为空");
  expect(missingRes.problems).toContain("src/new.ts 不存在");

  const laterOwnedRes = await verifyStep({
    kind: "code", workdir: repo, useGit: true, before: beforeCont,
    brief: "continue fixing src/a.ts", acceptance: "src/later.ts created later", out: "done", scope: ["src/**"],
    later: ["写测试\n创建 src/later.ts"],
  });
  expect(laterOwnedRes.ok).toBe(true);
  expect(laterOwnedRes.problems).toEqual([]);
});
