// Acceptance checklist for "dispatch decision v1" (B1–B8). Each test name starts with the checklist id.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_CACHE_TTL_MS, DISPATCH_PROVENANCE_LABEL, DispatchDecisionEngine, estimateDispatchCost, formatDispatchReason, Ledger,
  MAX_DISPATCH_CANDIDATES, SessionSnapshotStore, TaskBudgetController, validateUsageTokens,
  type DeliveryOutcome, type DispatchReasonInput, type DispatchRecord, type DispatchRequest, type SessionCard, type SessionSnapshotReader,
} from "../src/index.js";

const T0 = 1_780_000_000_000, WS = "/work/app", tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

type Delivery = Parameters<NonNullable<DispatchRequest["deliver"]>>[0];
function harness(opts: { computers?: Record<string, boolean>; engines?: Record<string, boolean>; ledgerFile?: string; budget?: TaskBudgetController; locale?: "en" | "zh" } = {}) {
  const clock = { now: T0 };
  const store = new SessionSnapshotStore({ now: () => clock.now });
  const deliveries: Delivery[] = [];
  const outcome: { next: DeliveryOutcome } = { next: { status: "delivered" } };
  const deliver = (t: Delivery): DeliveryOutcome => { deliveries.push(t); return outcome.next.status === "delivered" ? { ...outcome.next, sessionId: t.sessionId ?? "created", computerId: t.computerId ?? "mac-1" } : outcome.next; };
  const make = (snapshots: SessionSnapshotReader = store) => new DispatchDecisionEngine({
    snapshots, now: () => clock.now, ...(opts.budget ? { budget: opts.budget } : {}),
    ...(opts.ledgerFile ? { ledger: new Ledger(opts.ledgerFile) } : {}), ...(opts.locale ? { reasonLocale: opts.locale } : {}),
    ...(opts.computers ? { isComputerReady: (id: string) => opts.computers![id] !== false } : {}),
    ...(opts.engines ? { isEngineReady: (id: string) => opts.engines![id] !== false } : {}),
  });
  const seedIdle = (sessionId: string, o: { engine?: "cc" | "codex" | "cursor"; computerId?: string; files?: string[]; ctx?: number; msg?: string; dir?: string } = {}) => {
    store.apply({ type: "turn_started", sessionId, engine: o.engine ?? "cc", computerId: o.computerId ?? "mac-1", workspaceDir: o.dir ?? WS, at: clock.now, humanMessage: o.msg ?? `work on ${sessionId}` });
    store.apply({ type: "turn_completed", sessionId, at: clock.now, toolEditedFiles: o.files ?? [], contextTokens: o.ctx ?? 20_000 });
  };
  const startTurn = (sessionId: string) => store.apply({ type: "turn_started", sessionId, at: ++clock.now });
  const finishTurn = (sessionId: string) => store.apply({ type: "turn_completed", sessionId, at: ++clock.now });
  return { clock, store, deliveries, outcome, deliver, make, seedIdle, startTurn, finishTurn };
}

const tmpLedger = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-acc-")); tmpDirs.push(dir); return path.join(dir, "dispatch.jsonl"); };
const RECORD_FIELDS = [
  "dispatchId", "taskId", "createdAt", "snapshotDigest", "candidates", "requestedSessionId", "requestedEngine", "selectedSessionId", "computerId",
  "engine", "action", "admission", "status", "reasonCode", "reason", "estimatedTokens", "estimate", "actualTokens", "estimateRelativeError", "provenanceBanner",
] as const;

describe("B1 idle only", () => {
  test("B1-working-waiting-queued: working and waiting_user targets queue without delivery", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_busy");
    h.startTurn("s_busy");
    const q1 = engine.decide({ taskId: "t1", prompt: "first", workspaceDir: WS, targetSessionId: "s_busy", deliver: h.deliver });
    h.store.apply({ type: "waiting_user", sessionId: "s_busy", at: ++h.clock.now });
    const q2 = engine.decide({ taskId: "t1", prompt: "second", workspaceDir: WS, targetSessionId: "s_busy", deliver: h.deliver });
    expect([q1.status, q1.admission, q2.status, q2.admission]).toEqual(["queued", "enqueue", "queued", "enqueue"]);
    expect(engine.queuedForSession("s_busy").map(i => i.prompt)).toEqual(["first", "second"]);
    expect(engine.drainNextIfIdle("s_busy", h.deliver)).toBeNull();
    expect(h.deliveries).toHaveLength(0);
  });

  test("B1-drain-exactly-once: idle drain delivers each queued item once, including twice-fired and re-entrant drains", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1"); h.startTurn("s_1");
    engine.decide({ dispatchId: "dA", taskId: "t1", prompt: "A", workspaceDir: WS, targetSessionId: "s_1" });
    engine.decide({ dispatchId: "dB", taskId: "t1", prompt: "B", workspaceDir: WS, targetSessionId: "s_1" });
    h.finishTurn("s_1");

    let reentrant: unknown = "not-called";
    const first = engine.drainNextIfIdle("s_1", t => { reentrant = engine.drainNextIfIdle("s_1", h.deliver); return h.deliver(t); })!;
    const firedAgain = engine.drainNextIfIdle("s_1", h.deliver);
    expect([first.status, first.item.dispatchId, reentrant, firedAgain]).toEqual(["dispatched", "dA", null, null]);
    expect(h.deliveries.map(d => d.decoratedPrompt.endsWith("\n\nA"))).toEqual([true]);
    expect(engine.queuedForSession("s_1").map(i => i.dispatchId)).toEqual(["dB"]);

    // Session picks A up and finishes; only then is B delivered — once.
    h.startTurn("s_1");
    expect(engine.drainNextIfIdle("s_1", h.deliver)).toBeNull();
    h.finishTurn("s_1");
    expect(engine.drainNextIfIdle("s_1", h.deliver)?.item.dispatchId).toBe("dB");
    expect(engine.drainNextIfIdle("s_1", h.deliver)).toBeNull();
    expect(h.deliveries.map(d => d.decoratedPrompt.split("\n\n")[1])).toEqual(["A", "B"]);
    expect([engine.getRecord("dA")?.status, engine.getRecord("dB")?.status]).toEqual(["dispatched", "dispatched"]);
  });

  test("B1-pending-after-delivery: a session that just received a dispatch is not sent a second one before it starts", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1", { files: ["src/a.ts"] }); h.seedIdle("s_2", { files: ["src/b.ts"] });
    const d1 = engine.decide({ taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetFiles: ["src/a.ts"], deliver: h.deliver });
    const pinned = engine.decide({ taskId: "t2", prompt: "also src/a.ts", workspaceDir: WS, targetSessionId: "s_1", deliver: h.deliver });
    const auto = engine.decide({ taskId: "t3", prompt: "edit src/a.ts again", workspaceDir: WS, targetFiles: ["src/a.ts"], deliver: h.deliver });
    expect([d1.status, d1.record.selectedSessionId, pinned.status, pinned.record.reasonCode, auto.record.selectedSessionId]).toEqual(["dispatched", "s_1", "queued", "queued", "s_2"]);
    expect(h.deliveries.map(d => d.sessionId)).toEqual(["s_1", "s_2"]);
  });
});

describe("B2 provenance", () => {
  test("B2-banner-delivered: the text handed to deliver carries the Dispatched by Next banner (immediate, new session, drained)", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1", { files: ["src/a.ts"] });
    engine.decide({ dispatchId: "d_now", taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetFiles: ["src/a.ts"], deliver: h.deliver });
    engine.decide({ dispatchId: "d_new", taskId: "t1", prompt: "new thing", workspaceDir: "/work/elsewhere", engine: "codex", deliver: h.deliver });
    h.startTurn("s_1");
    engine.decide({ dispatchId: "d_q", taskId: "t1", prompt: "later", workspaceDir: WS, targetSessionId: "s_1" });
    h.finishTurn("s_1");
    engine.drainNextIfIdle("s_1", h.deliver);
    expect(h.deliveries).toHaveLength(3);
    for (const [i, id] of ["d_now", "d_new", "d_q"].entries()) {
      const banner = h.deliveries[i]!.decoratedPrompt.split("\n\n")[0]!;
      expect(banner.startsWith(`[${DISPATCH_PROVENANCE_LABEL} | id=${id} | task=t1 |`)).toBe(true);
      expect(banner).toBe(engine.getRecord(id)!.provenanceBanner);
    }
    expect(h.deliveries.map(d => d.decoratedPrompt.match(/target=([^\]]+)\]/)?.[1])).toEqual(["s_1", "new", "s_1"]);
  });
});

describe("B3 no silent substitution", () => {
  test("B3-engine-unavailable: requested engine down -> explicit target_unavailable, target kept, nothing delivered anywhere", () => {
    const h = harness({ engines: { cursor: false } }); const engine = h.make();
    h.seedIdle("s_cc", { files: ["src/a.ts"] });
    const d = engine.decide({ taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetFiles: ["src/a.ts"], engine: "cursor", deliver: h.deliver });
    expect([d.status, d.record.engine, d.record.requestedEngine, d.record.selectedSessionId, d.record.reasonCode]).toEqual(["target_unavailable", "cursor", "cursor", null, "target_unavailable"]);
    expect(d.reason).toMatch(/will not switch to another session, engine, or computer/);
    expect(h.deliveries).toHaveLength(0);
  });

  test("B3-computer-offline: pinned session on an offline computer stays the target and another computer is never used", () => {
    const h = harness({ computers: { "mac-2": false } }); const engine = h.make();
    h.seedIdle("s_off", { computerId: "mac-2", files: ["src/a.ts"] });
    h.seedIdle("s_on", { computerId: "mac-1", files: ["src/a.ts"] });
    const d = engine.decide({ taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetSessionId: "s_off", deliver: h.deliver });
    const missing = engine.decide({ taskId: "t1", prompt: "x", workspaceDir: WS, targetSessionId: "s_gone", deliver: h.deliver });
    expect([d.status, d.record.selectedSessionId, d.record.requestedSessionId, d.record.computerId]).toEqual(["target_unavailable", "s_off", "s_off", "mac-2"]);
    expect(d.reason).toMatch(/computer offline/);
    expect([missing.status, missing.record.selectedSessionId]).toEqual(["target_unavailable", "s_gone"]);
    expect(h.deliveries).toHaveLength(0);
    // Auto ranking simply does not offer the offline computer's session (no target was pinned).
    expect(engine.selectCandidates({ taskId: "t1", prompt: "edit", workspaceDir: WS, targetFiles: ["src/a.ts"] }).map(c => c.session.sessionId)).toEqual(["s_on"]);
  });

  test("B3-delivery-failure: unavailable or uncertain delivery keeps the record target and makes exactly one delivery attempt", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1", { files: ["src/a.ts"] }); h.seedIdle("s_2", { files: ["src/a.ts"] });
    h.outcome.next = { status: "target_unavailable", detail: "bridge offline" };
    const off = engine.decide({ taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetSessionId: "s_1", deliver: h.deliver });
    h.outcome.next = { status: "delivery_uncertain", detail: "socket closed" };
    const unsure = engine.decide({ taskId: "t1", prompt: "edit src/a.ts", workspaceDir: WS, targetSessionId: "s_2", deliver: h.deliver });
    expect([off.status, off.record.selectedSessionId, unsure.status, unsure.record.selectedSessionId]).toEqual(["target_unavailable", "s_1", "delivery_uncertain", "s_2"]);
    expect([off.reason, unsure.reason]).toEqual([
      expect.stringContaining("(bridge offline)"), expect.stringContaining("will not resend or switch targets"),
    ]);
    expect(h.deliveries.map(d => [d.sessionId, d.engine])).toEqual([["s_1", "cc"], ["s_2", "cc"]]);
  });

  test("B3-queued-target-offline: a queued target that goes offline before drain is reported, not redirected", () => {
    const computers: Record<string, boolean> = { "mac-1": true };
    const h = harness({ computers }); const engine = h.make();
    h.seedIdle("s_1"); h.seedIdle("s_2"); h.startTurn("s_1");
    engine.decide({ dispatchId: "dq", taskId: "t1", prompt: "queued", workspaceDir: WS, targetSessionId: "s_1" });
    h.finishTurn("s_1"); computers["mac-1"] = false;
    const drained = engine.drainNextIfIdle("s_1", h.deliver)!;
    expect([drained.status, drained.record.selectedSessionId, drained.record.reasonCode, h.deliveries.length]).toEqual(["target_unavailable", "s_1", "target_unavailable", 0]);
  });
});

describe("B4 no duplicate dispatch", () => {
  test("B4-replay-same-id: replaying a request id (delivered or uncertain/reconnect retry) never re-delivers", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1"); h.seedIdle("s_2");
    const req = { dispatchId: "req-1", taskId: "t1", prompt: "go", workspaceDir: WS, targetSessionId: "s_1", deliver: h.deliver };
    const first = engine.decide(req), replay = engine.decide(req);
    h.outcome.next = { status: "delivery_uncertain", detail: "connection reset" };
    const dropped = engine.decide({ ...req, dispatchId: "req-2", targetSessionId: "s_2" });
    h.outcome.next = { status: "delivered" };
    const retryAfterReconnect = engine.decide({ ...req, dispatchId: "req-2", targetSessionId: "s_2" });
    expect([first.status, replay.record, dropped.status, retryAfterReconnect.record]).toEqual(["dispatched", first.record, "delivery_uncertain", dropped.record]);
    expect(h.deliveries.map(d => d.sessionId)).toEqual(["s_1", "s_2"]);
  });

  // Transport-level reconnect replay (relay + bridge deliver a native send strictly once) is covered by
  // tests/integration/continuation-reconnect-dedup.test.ts; scheduler restart replay by
  // tests/integration/scheduler-bridge.test.ts. This test covers the dispatch engine's own restart.
  test("B4-restart: an engine re-created from the JSONL ledger keeps records, reservations and queues, and delivers once", () => {
    const file = tmpLedger();
    const h = harness({ ledgerFile: file }); const engine1 = h.make();
    h.seedIdle("s_1"); h.seedIdle("s_2"); h.startTurn("s_2");
    engine1.decide({ dispatchId: "dX", taskId: "t1", prompt: "X", workspaceDir: WS, targetSessionId: "s_1", deliver: h.deliver });
    engine1.decide({ dispatchId: "dY", taskId: "t1", prompt: "Y", workspaceDir: WS, targetSessionId: "s_2" });

    // Crash while delivering Z: the reservation is already durable, so a restarted engine refuses to resend.
    let duringCrash: DispatchRecord | undefined;
    h.seedIdle("s_3");
    engine1.decide({
      dispatchId: "dZ", taskId: "t1", prompt: "Z", workspaceDir: WS, targetSessionId: "s_3",
      deliver: t => { h.deliveries.push(t); duringCrash = h.make().decide({ dispatchId: "dZ", taskId: "t1", prompt: "Z", workspaceDir: WS, deliver: h.deliver }).record; return { status: "delivered", sessionId: t.sessionId ?? "created", computerId: "mac-1" }; },
    });
    expect(duringCrash?.status).toBe("delivery_uncertain");

    const engine2 = h.make();
    expect(engine2.decide({ dispatchId: "dX", taskId: "t1", prompt: "X", workspaceDir: WS, targetSessionId: "s_1", deliver: h.deliver }).status).toBe("dispatched");
    expect(engine2.queuedForSession("s_2").map(i => i.dispatchId)).toEqual(["dY"]);
    h.finishTurn("s_2");
    expect(engine2.drainNextIfIdle("s_2", h.deliver)?.status).toBe("dispatched");

    const engine3 = h.make();
    expect([engine3.queuedForSession("s_2"), engine3.getRecord("dY")?.status, engine3.drainNextIfIdle("s_2", h.deliver)]).toEqual([[], "dispatched", null]);
    expect(h.deliveries.map(d => d.decoratedPrompt.split("\n\n")[1])).toEqual(["X", "Z", "Y"]);
  });
});

describe("B5 dispatch record", () => {
  test("B5-fields-every-outcome: dispatched/queued/unavailable/uncertain/budget_exceeded records carry snapshot, candidates, target, reason, costs; queryable by task", () => {
    const budget = new TaskBudgetController({ defaultMaxTokens: 1_000_000, now: () => T0 });
    const h = harness({ budget, computers: { "mac-9": false } }); const engine = h.make();
    h.seedIdle("s_1", { files: ["src/a.ts"] }); h.seedIdle("s_2", { files: ["src/b.ts"] }); h.seedIdle("s_off", { computerId: "mac-9" });
    const base = { taskId: "t_b5", prompt: "edit src/a.ts", workspaceDir: WS, targetFiles: ["src/a.ts"] };
    const dispatched = engine.decide({ ...base, deliver: h.deliver });
    h.startTurn("s_2");
    const queued = engine.decide({ ...base, targetSessionId: "s_2" });
    const unavailable = engine.decide({ ...base, targetSessionId: "s_off" });
    h.outcome.next = { status: "delivery_uncertain" };
    h.store.apply({ type: "process_exited", sessionId: "s_1", at: ++h.clock.now });
    const uncertain = engine.decide({ ...base, targetSessionId: "s_1", deliver: h.deliver });
    budget.configureTask("t_b5", 10);
    const over = engine.decide({ ...base, targetSessionId: "s_1" });
    engine.decide({ taskId: "t_other", prompt: "unrelated", workspaceDir: "/work/other" });

    const byStatus = Object.fromEntries(engine.listRecordsForTask("t_b5").map(r => [r.status, r]));
    expect(Object.keys(byStatus).sort()).toEqual(["budget_exceeded", "delivery_uncertain", "dispatched", "queued", "target_unavailable"]);
    for (const r of Object.values(byStatus)) {
      for (const f of RECORD_FIELDS) expect(r).toHaveProperty(f);
      expect(r.snapshotDigest).toMatch(/^[0-9a-f]{16}$/);
      expect(Array.isArray(r.candidates)).toBe(true);
      expect(r.candidates.length).toBeLessThanOrEqual(MAX_DISPATCH_CANDIDATES);
      for (const c of r.candidates) expect(c).toMatchObject({ sessionId: expect.any(String), lifecycle: expect.any(String), estimatedTokens: expect.any(Number), score: expect.any(Number) });
      expect(r.reason.length).toBeGreaterThan(0);
      expect(typeof r.estimatedTokens).toBe("number");
      expect(r.actualTokens).toBeNull();
    }
    expect([dispatched.record.selectedSessionId, queued.record.selectedSessionId, unavailable.record.selectedSessionId, uncertain.record.selectedSessionId, over.record.selectedSessionId])
      .toEqual(["s_1", "s_2", "s_off", "s_1", "s_1"]);
    expect(dispatched.record.candidates.map(c => c.sessionId)).toContain("s_1");
    // Pinned s_off: s_1 is pending its dispatch, s_2 is working, s_off's computer is offline -> no eligible candidate, digest still recorded.
    expect(unavailable.record.candidates).toEqual([]);
    expect(dispatched.record.estimate?.estimatedTokens).toBe(dispatched.record.estimatedTokens);
    expect(over.record.estimatedTokens).toBeGreaterThan(10);
    expect(engine.reconcileTokens(dispatched.record.dispatchId, 2_500)?.actualTokens).toBe(2_500);
    expect(engine.listRecordsForTask("t_other")).toHaveLength(1);
  });
});

describe("B6 price estimate", () => {
  test("B6-cache-rule-ordering: hot reads cached context, cold re-reads it, new pays a fresh prompt", () => {
    const hot = estimateDispatchCost("resume_hot", 40_000, "p", { promptTokens: 100, expectedOutputTokens: 600 });
    const cold = estimateDispatchCost("resume_cold", 40_000, "p", { promptTokens: 100, expectedOutputTokens: 600 });
    const fresh = estimateDispatchCost("open_new", 40_000, "p", { promptTokens: 100, expectedOutputTokens: 600 });
    expect([hot.contextReadTokens, cold.contextReadTokens, fresh.contextReadTokens]).toEqual([4_000, 40_000, 1_200]);
    expect(hot.estimatedTokens).toBeLessThan(cold.estimatedTokens);
    expect(fresh.estimatedTokens).toBeLessThan(cold.estimatedTokens);
    const smallHot = estimateDispatchCost("resume_hot", 5_000, "p"), smallNew = estimateDispatchCost("open_new", 5_000, "p"), smallCold = estimateDispatchCost("resume_cold", 5_000, "p");
    expect(smallHot.estimatedTokens < smallNew.estimatedTokens && smallNew.estimatedTokens < smallCold.estimatedTokens).toBe(true);
  });

  test("B6-decision-uses-context-and-cache: decision estimate follows the target's context size and cache warmth", () => {
    const h = harness(); const engine = h.make();
    h.seedIdle("s_1", { ctx: 30_000 });
    const hot = engine.decide({ taskId: "t1", prompt: "go", workspaceDir: WS, targetSessionId: "s_1", promptTokens: 50 });
    h.startTurn("s_1"); h.finishTurn("s_1");
    h.clock.now += DEFAULT_CACHE_TTL_MS + 1;
    const cold = engine.decide({ taskId: "t1", prompt: "go", workspaceDir: WS, targetSessionId: "s_1", promptTokens: 50 });
    expect([hot.action, hot.record.estimatedTokens, cold.action, cold.record.estimatedTokens]).toEqual([
      "resume_hot", estimateDispatchCost("resume_hot", 30_000, "go", { promptTokens: 50 }).estimatedTokens,
      "resume_cold", estimateDispatchCost("resume_cold", 30_000, "go", { promptTokens: 50 }).estimatedTokens,
    ]);
  });

  test("B6-reconcile-error: reconcileTokens stores actual tokens and relative error (no pass threshold), durably", () => {
    const file = tmpLedger();
    const h = harness({ ledgerFile: file }); const engine = h.make();
    h.seedIdle("s_1", { ctx: 30_000 });
    const d = engine.decide({ taskId: "t1", prompt: "go", workspaceDir: WS, targetSessionId: "s_1", promptTokens: 50 });
    const est = d.record.estimatedTokens;
    const usage = { input: 400, cacheRead: 3_000, cacheWrite: 0, output: 900 }, actual = validateUsageTokens(usage);
    const r = engine.reconcileTokens(d.record.dispatchId, usage)!;
    expect([r.actualTokens, r.estimateRelativeError]).toEqual([actual, (est - actual) / actual]);
    const wild = engine.reconcileTokens(d.record.dispatchId, 1)!;
    expect(wild.estimateRelativeError).toBe(est - 1); // huge error is recorded, not rejected
    expect(engine.reconcileTokens(d.record.dispatchId, 0)?.estimateRelativeError).toBeNull();
    engine.reconcileTokens(d.record.dispatchId, 4_300);
    expect(h.make().getRecord(d.record.dispatchId)).toMatchObject({ actualTokens: 4_300, estimateRelativeError: (est - 4_300) / 4_300 });
  });
});

describe("B7 reason sentence", () => {
  const T = { sessionId: "s_1", engine: "cc" as const };
  const inputs: DispatchReasonInput[] = [
    { code: "resume", target: T, evidence: { kind: "files", items: ["src/auth.ts"] }, cache: "hot", tokens: 2_400 },
    { code: "resume", target: T, evidence: { kind: "explicit" }, cache: "cold", tokens: 21_000, substitutedFrom: "codex" },
    { code: "queued", target: T, busy: "waiting_user", tokens: 2_400 },
    { code: "drained", target: T, cache: "hot", tokens: 2_400 },
    { code: "open_new", target: { sessionId: null, engine: "codex" }, tokens: 1_900 },
    { code: "target_unavailable", target: T, cause: "computer" },
    { code: "target_unavailable", target: { sessionId: null, engine: "cc" }, cause: "no_engine" },
    { code: "delivery_uncertain", target: T, cause: "unconfirmed", detail: "socket closed. retry later" },
    { code: "budget_exceeded", target: T, taskId: "t1", maxTokens: 10_000, usedTokens: 9_000, tokens: 2_400 },
  ];

  test("B7-template-every-outcome: every outcome has a non-empty single sentence in both locales", () => {
    for (const input of inputs) {
      const en = formatDispatchReason(input, "en"), zh = formatDispatchReason(input, "zh");
      expect(en.length).toBeGreaterThan(10); expect(zh.length).toBeGreaterThan(5);
      expect(en.endsWith(".") && !/[.!?]\s/.test(en.slice(0, -1))).toBe(true);
      expect(zh.endsWith("。") && !/[。！？]/.test(zh.slice(0, -1))).toBe(true);
    }
    expect(formatDispatchReason(inputs[0]!, "zh")).toBe("接 s_1（Claude Code）：它刚改过 src/auth.ts，缓存还热，预计约 2,400 Token。");
    expect(formatDispatchReason(inputs[0]!, "en")).toBe("Resume s_1 on Claude Code: it recently touched src/auth.ts, its cache is still hot, about 2,400 tokens.");
  });

  test("B7-engine-records: real decisions carry the template sentence and its code for every status", () => {
    const budget = new TaskBudgetController({ defaultMaxTokens: 1_000_000, now: () => T0 });
    const h = harness({ budget, locale: "zh" }); const engine = h.make();
    h.seedIdle("s_1", { files: ["src/auth.ts"], ctx: 20_000 }); h.seedIdle("s_2");
    const d = engine.decide({ taskId: "t1", prompt: "fix src/auth.ts", workspaceDir: WS, targetFiles: ["src/auth.ts"], promptTokens: 100 });
    h.startTurn("s_2");
    const q = engine.decide({ taskId: "t1", prompt: "x", workspaceDir: WS, targetSessionId: "s_2" });
    const n = engine.decide({ taskId: "t1", prompt: "x", workspaceDir: "/elsewhere", engine: "codex", deliver: () => ({ status: "delivery_uncertain" }) });
    const u = engine.decide({ taskId: "t1", prompt: "x", workspaceDir: WS, targetSessionId: "nope" });
    budget.configureTask("t9", 1);
    const b = engine.decide({ taskId: "t9", prompt: "x", workspaceDir: "/elsewhere" });
    expect(d.reason).toBe("接 s_1（Claude Code）：它刚改过 src/auth.ts，缓存还热，预计约 2,700 Token。");
    expect([q, n, u, b].map(x => [x.record.reasonCode, x.reason.length > 0, x.reason.endsWith("。")])).toEqual([
      ["queued", true, true], ["delivery_uncertain", true, true], ["target_unavailable", true, true], ["budget_exceeded", true, true],
    ]);
  });
});

describe("B8 candidates", () => {
  test("B8-at-most-five: seven matching idle sessions yield exactly five ranked candidates", () => {
    const h = harness(); const engine = h.make();
    for (let i = 1; i <= 7; i++) h.seedIdle(`s_${i}`, { files: [`src/m${i}.ts`] });
    const d = engine.decide({ taskId: "t1", prompt: "work", workspaceDir: WS });
    expect([d.candidates.length, d.record.candidates.length]).toEqual([MAX_DISPATCH_CANDIDATES, MAX_DISPATCH_CANDIDATES]);
  });

  test("B8-excluded-states: working, waiting_user, archived and synthetic sessions are never immediate candidates", () => {
    const h = harness(); const engine = h.make();
    for (const id of ["s_work", "s_wait", "s_arch", "s_idle"]) h.seedIdle(id, { files: ["src/a.ts"], msg: id === "s_idle" ? "unrelated" : "src/a.ts auth" });
    h.startTurn("s_work");
    h.startTurn("s_wait"); h.store.apply({ type: "waiting_user", sessionId: "s_wait", at: ++h.clock.now });
    h.store.apply({ type: "archived", sessionId: "s_arch", at: ++h.clock.now });
    const synthetic: SessionCard = { ...h.store.get("s_idle")!, sessionId: "synthetic-probe", lastHumanMessage: "src/a.ts auth" };
    const reader: SessionSnapshotReader = {
      get: id => (id === synthetic.sessionId ? synthetic : h.store.get(id)),
      list: f => [...h.store.list(f), synthetic],
      stateEpoch: () => h.store.stateEpoch(),
    };
    const engineWithSynthetic = h.make(reader);
    const req = { taskId: "t1", prompt: "fix src/a.ts auth", workspaceDir: WS, targetFiles: ["src/a.ts"], deliver: h.deliver };
    expect(engineWithSynthetic.selectCandidates(req).map(c => c.session.sessionId)).toEqual(["s_idle"]);
    const auto = engineWithSynthetic.decide(req);
    expect([auto.status, auto.record.selectedSessionId]).toEqual(["dispatched", "s_idle"]);
    // Explicitly pinned busy session: queued behind its turn (never interrupted), per the idle-only rule.
    const pinned = engine.decide({ ...req, targetSessionId: "s_work" });
    expect([pinned.status, pinned.record.selectedSessionId]).toEqual(["queued", "s_work"]);
    expect(h.deliveries.map(d => d.sessionId)).toEqual(["s_idle"]);
  });
});
