import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, onTestFinished, test, vi } from "vitest";
import type { QuotaSnapshot, QuotaSource, SchedulerEngineId, StepRunner } from "../../bridge/cc-bridge/src/scheduler/index.js";
import { serveSchedulerLocal } from "../../bridge/cc-bridge/src/selfhost/scheduler-local.js";
import { createSchedulerRuntime } from "../../bridge/cc-bridge/src/selfhost/scheduler-runtime.js";
import { observeSessions } from "../../harness/dist/observe/index.js";
import { SchedulerConnection } from "../src/connection.js";
import { boardView } from "../src/views.js";
import { teamBoard } from "../src/team.js";
import { createNextingMcpServer } from "../src/server.js";

function reading(engine: SchedulerEngineId, usedPercent = 20, now = Date.now()): QuotaSnapshot {
  return {
    engine, observedAt: now, sourceAt: now, sourceMode: "subscription", usageSource: "provider",
    windows: [{ id: "five_hour", label: "5h", usedPercent, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
  };
}

// Only the machine-specific inputs are synthetic. Exercise both the MCP transport and the local scheduler socket.
async function setup(
  quotaSources: Partial<Record<SchedulerEngineId, QuotaSource>> = {},
  stepRunner: StepRunner = () => { throw new Error("Unexpected model call"); },
  now = Date.now,
) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "board-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const endpointFile = path.join(root, "home", "endpoint.json");
  const runtime = createSchedulerRuntime(path.join(root, "state"), {
    stepRunner, quotaSources, now, allowedRoots: [folder],
  }, { canAskForTools: () => false });
  onTestFinished(() => runtime.stop());
  const door = serveSchedulerLocal({ ...runtime, routeReady: () => true }, {
    endpointFile, owner: "local",
    agents: () => [
      { id: "cc", name: "Claude Code", installed: true }, { id: "codex", name: "Codex", installed: true },
      { id: "cursor", name: "Cursor", installed: true }, { id: "grok", name: "Grok Build", installed: false },
    ],
  });
  onTestFinished(() => door.close());
  await door.listening;
  const connection = new SchedulerConnection({ endpointFile, hostProgram: null, env: {} });
  const server = createNextingMcpServer({ connection, observe: input => observeSessions({ ...input, home: root, env: {}, now: now() }) });
  const client = new Client({ name: "claude-code", version: "test" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => { await client.close(); await server.close(); connection.close(); });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  expect(await connection.request("command", { command: { type: "scheduler_set_prefs", off: ["cursor"] } })).toMatchObject({ ok: true });

  async function call(name: string, args: Record<string, unknown> = {}, error = false) {
    const reply = await client.callTool({ name, arguments: args });
    expect(!!reply.isError, JSON.stringify(reply.content)).toBe(error);
    const value = JSON.parse((reply.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
    expect(reply.structuredContent).toEqual(value);
    return value;
  }
  return { call, folder, root };
}

test("a direct status refresh reads exactly the installed, enabled targets even with a warm cache", async () => {
  const reads: Array<[SchedulerEngineId, boolean]> = [];
  const source = (id: SchedulerEngineId): QuotaSource => async request => {
    reads.push([id, !!request?.fresh]);
    return reading(id, reads.length);
  };
  const { call } = await setup({ cc: source("cc"), codex: source("codex"), cursor: source("cursor"), grok: source("grok") });
  const direct = { refresh: true, engine: "codex" };
  await call("nexting_status", { engine: "codex" }, true);
  await call("nexting_status", { ...direct, work_id: "example" }, true);
  for (const engine of ["cursor", "grok"]) {
    expect((await call("nexting_status", { refresh: true, engine })).quota_refresh).toBe("not_enabled_or_installed");
  }
  const first = await call("nexting_status", direct);
  expect(reads).toEqual([["codex", true]]);
  expect(first.agents[1]).toMatchObject({ id: "codex", quota: [{ used_percent: 1, remaining_percent: 99 }] });
  expect(first.agents[1]).not.toHaveProperty("renews_at");
  const all = await call("nexting_status", { refresh: true });
  expect(reads.slice(1).sort()).toEqual([["cc", true], ["codex", true]]);
  expect(all.agents[1].quota[0].used_percent).toBeGreaterThan(1);
  expect(all.agents[2].scheduling.blockers).toContain("disabled");
  expect(all.agents[3].scheduling.blockers).toContain("not_installed");
  await call("nexting_status");
  expect(reads).toHaveLength(3);
});

test("automatic, individual and all-agent refreshes respect the provider's retry time", async () => {
  let now = Date.now();
  const scope = "a".repeat(64);
  const read = vi.fn(async (): Promise<QuotaSnapshot> => ({ ...reading("codex", 23, now), accountScope: scope }));
  const { call } = await setup({ codex: Object.assign(read, { identifyAccount: async () => scope }) }, undefined, () => now);
  const direct = { refresh: true, engine: "codex" };
  await call("nexting_status", direct);
  now += 1_000;
  read.mockResolvedValueOnce({
    engine: "codex", accountScope: scope, observedAt: now, sourceAt: null,
    windows: [], error: "http_429", retryAfterMs: 180_000,
  });
  const retry = now + 180_000;
  for (const query of [direct, {}, { refresh: true }, direct]) {
    const { agents } = await call("nexting_status", query);
    expect(agents[1]).toMatchObject({
      quota_error: "http_429", quota_retry_at: retry, quota_freshness: "stale", quota: [{ used_percent: 23 }],
      scheduling: { quota_confirmed: false },
    });
    expect(read).toHaveBeenCalledTimes(2);
    now += 40_000;
  }
  now = retry + 1;
  const recovered = (await call("nexting_status", direct)).agents[1];
  expect(read).toHaveBeenCalledTimes(3);
  expect(recovered.quota_freshness).toBe("fresh");
  expect(recovered).not.toHaveProperty("quota_retry_at");
});

test.each([true, false])("a peer refresh hides the prior subscription after a login change (auto-renew %s)", async autoRenew => {
  const first = "a".repeat(64), second = "b".repeat(64);
  const renewal = Date.now() + 86_400_000;
  let scope: string | null = first;
  const read = vi.fn(async (): Promise<QuotaSnapshot> => ({
    ...reading("codex", scope === first ? 70 : 5), accountScope: scope,
    ...(scope === first ? {
      plan: "Pro", planSource: "account", purchaseChannel: "apple", autoRenew,
      subscriptionStatus: "active", renewsAt: renewal,
    } : {}),
  }));
  const { call } = await setup({ cc: async () => reading("cc"), codex: Object.assign(read, { identifyAccount: async () => scope }) });
  const direct = { refresh: true, engine: "codex" };
  const initial = await call("nexting_status", direct);
  expect(initial.agents[1]).toMatchObject({
    plan: "Pro", plan_source: "account", purchase_channel: "apple", auto_renew: autoRenew,
    subscription_status: "active", quota: [{ used_percent: 70 }],
  });
  expect(initial.agents[1].renews_at).toBe(autoRenew ? renewal : undefined);
  expect(JSON.stringify(initial)).not.toContain(first);
  for (scope of [null, second]) {
    const other = (await call("nexting_status", { refresh: true, engine: "cc" })).agents[1];
    expect(other.quota_freshness).toBe("unknown");
    for (const field of ["plan", "plan_source", "purchase_channel", "auto_renew", "subscription_status", "renews_at", "quota"]) {
      expect(other).not.toHaveProperty(field);
    }
    expect(read).toHaveBeenCalledTimes(1);
  }
  const current = (await call("nexting_status", direct)).agents[1];
  expect(current.quota[0].used_percent).toBe(5);
  expect(current).not.toHaveProperty("plan");
  expect(JSON.stringify(current)).not.toContain(second);
});

test("a stale native turn is unknown and a current one is active even without an assignment", async () => {
  const { call, root } = await setup();
  const dir = path.join(root, ".codex", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const journal = path.join(dir, "rollout-board.jsonl");
  const torn = path.join(dir, "rollout-torn.jsonl");
  const writeTurn = (timestamp: number) => fs.writeFileSync(journal, [
    { timestamp, type: "session_meta", payload: { id: "private-session", cwd: root } },
    { timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "private-turn" } },
  ].map(row => JSON.stringify(row)).join("\n"));
  writeTurn(Date.now() - 3_600_000);
  const stale = (await call("nexting_status")).agents[1];
  expect(stale.local_sessions).toMatchObject({ unknown: 1, working: 0 });
  expect(stale.scheduling.active_local_session).toBeUndefined();
  fs.writeFileSync(torn, "{");
  writeTurn(Date.now());
  const active = (await call("nexting_status")).agents[1];
  expect(active).toMatchObject({
    scheduler_activity: "no assigned work", local_sessions: { working: 1, unknown: 0, issue: "partial" },
    scheduling: { active_local_session: true },
  });
  expect(JSON.stringify(active)).not.toContain("private-");
  expect(JSON.stringify(active)).not.toContain(root);

  fs.appendFileSync(journal, "\n" + JSON.stringify({
    timestamp: Date.now(), type: "event_msg", payload: { type: "task_complete", turn_id: "private-turn" },
  }));
  const partial = (await call("nexting_status")).agents[1];
  expect(partial.local_sessions).toMatchObject({ issue: "partial", idle: 1, working: 0 });
  expect(partial.scheduling.active_local_session).toBeUndefined();
  fs.unlinkSync(torn);
  expect((await call("nexting_status")).agents[1].scheduling.active_local_session).toBe(false);
});

test("two budget stops bind each answer to the displayed proposal and credit only actual work and review", async () => {
  const executions: string[] = [], reviews: string[] = [];
  const done = (text: string, input: number) => ({
    kind: "done" as const, text, usage: { input, cacheRead: 0, cacheWrite: 0, output: 0 }, costUsd: null,
  });
  const runner: StepRunner = options => ({
    stop() {},
    done: (async () => {
      if (options.prompt.startsWith("你是规划员。")) {
        return done(JSON.stringify({
          title: "Report", order: { goal: "Write report", deliverable: "report.txt", done: ["file exists"], scope: ["report.txt"], askWhen: [] },
          steps: [{ act: "Write report", kind: "write", size: "S", brief: "Write report", inputs: [], acceptance: "file exists" }],
        }), 50);
      }
      if (!options.execution) {
        return done(JSON.stringify({ make: "Report ready", minutes: 5, touch: ["report.txt"], given: [] }), 60);
      }
      const report = path.join(options.cwd, "report.txt");
      if (options.readOnly) {
        reviews.push(options.engine);
        return done(fs.readFileSync(report, "utf8") === "ready" ? "结论：通过" : "结论：不通过", 10);
      }
      executions.push(options.engine);
      fs.writeFileSync(report, "ready");
      return done("交回：report.txt", 60);
    })(),
  });
  const { call, folder } = await setup({ cc: async () => reading("cc"), codex: async () => reading("codex") }, runner);
  const task = { task: "Write report", owner: "codex", folder };
  expect((await call("nexting_dispatch", { ...task, token_budget: 1_000_000_001 }, true)).error).toBe("invalid_budget");
  const plan = await call("nexting_dispatch", { ...task, token_budget: 100, review_plan_first: true });
  expect(plan).toMatchObject({
    status: "planned", started: false, dispatch: { preferred: ["codex"], owner: "codex", attempts: [], completedBy: [], reviewedBy: [] },
  });
  const id = { work_id: plan.work_id };
  const wait = () => call("nexting_wait", { ...id, seconds: 3 });
  await call("nexting_go", id);
  const first = await wait();
  expect(first).toMatchObject({
    status: "waiting_you", tokens: { used: 110, budget: 100 },
    waiting_for_you: [{ gate: { reason: "budget", scope: ["report.txt"], budget: { used: 110, current: 100, proposed: 160 } } }],
  });
  const one = first.waiting_for_you[0];
  const approve = { ...id, step_id: one.step_id, answer: "allow", gate: one.gate };
  const { budget, ...withoutProposal } = one.gate;
  for (const change of [undefined, { used: 109 }, { current: 99 }, { proposed: 161 }]) {
    const gate = change ? { ...one.gate, budget: { ...budget, ...change } } : withoutProposal;
    const rejected = await call("nexting_answer", { ...approve, gate }, true);
    expect(rejected.error).toBe("approval_snapshot_stale_or_truncated");
  }
  expect((await call("nexting_status", id)).waiting_for_you).toEqual(first.waiting_for_you);
  expect(executions).toEqual([]);
  expect(fs.existsSync(path.join(folder, "report.txt"))).toBe(false);

  await call("nexting_answer", approve);
  const second = await wait();
  expect(executions).toEqual(["codex"]);
  expect(second).toMatchObject({
    status: "waiting_you", tokens: { used: 170, budget: 160 },
    dispatch: { completedBy: executions, reviewedBy: [], running: null },
    waiting_for_you: [{ gate: { reason: "budget", budget: { used: 170, current: 160, proposed: 250 } } }],
  });
  const two = second.waiting_for_you[0];
  expect((await call("nexting_answer", approve, true)).error).toBe("step_not_waiting_approval");
  const stale = { ...approve, step_id: two.step_id, answer: "deny" };
  expect((await call("nexting_answer", stale, true)).error).toBe("approval_snapshot_stale_or_truncated");
  expect((await call("nexting_status", id)).waiting_for_you).toEqual(second.waiting_for_you);
  expect(reviews).toEqual([]);

  await call("nexting_answer", { ...approve, step_id: two.step_id, gate: two.gate });
  const finished = await wait();
  expect(reviews).toEqual(["cc"]);
  expect(finished).toMatchObject({
    status: "done", tokens: { used: 180, budget: 250 },
    dispatch: {
      completedBy: executions, reviewedBy: reviews, running: null, fallback: false,
      attempts: [
        { engine: executions[0], role: "execution", status: "done" },
        { engine: reviews[0], role: "review", status: "done" },
      ],
    },
  });
  const board = await call("nexting_status");
  expect(board.recently_finished[0]).toMatchObject({ ...id, dispatch: finished.dispatch });
});

test("a failed attempt, a running replacement and a cancelled turn never count as completed work", async () => {
  const attempts: string[] = [];
  const runner: StepRunner = options => {
    const done = (text: string) => ({ kind: "done" as const, text, usage: null, costUsd: null });
    if (!options.execution) {
      const text = options.prompt.startsWith("你是规划员。")
        ? { title: "Draft", steps: [{ act: "Draft", kind: "write", size: "S", brief: "Draft", inputs: [], acceptance: "Written" }] }
        : { make: "Draft", minutes: 5, touch: [], given: [] };
      return { stop() {}, done: Promise.resolve(done(JSON.stringify(text))) };
    }
    attempts.push(options.engine);
    if (options.engine === "codex") {
      return { stop() {}, done: Promise.resolve({ kind: "down", text: "offline" }) };
    }
    // This runner delivers a late success on cancellation.
    let stop!: () => void;
    const pending = new Promise<ReturnType<typeof done>>(resolve => { stop = () => resolve(done("Late")); });
    return { stop, done: pending };
  };
  const { call, folder } = await setup({ cc: async () => reading("cc"), codex: async () => reading("codex") }, runner);
  // A preference allows substitution. A required owner would stop on failure.
  const { work_id } = await call("nexting_dispatch", { task: "Draft", folder, consider: ["codex"] });
  await vi.waitFor(() => expect(attempts).toEqual(["codex", "cc"]), { interval: 5 });
  const live = (await call("nexting_status")).in_hand[0];
  expect(live).toMatchObject({
    work_id, owner: "cc", dispatch: {
      preferred: ["codex"], running: "cc", fallback: true, completedBy: [], reviewedBy: [],
      attempts: [{ engine: "codex", status: "retry" }, { engine: "cc", status: "running" }],
    },
  });
  await call("nexting_cancel", { work_id });
  const cancelled = await call("nexting_status", { work_id });
  expect(cancelled).toMatchObject({
    status: "cancelled", dispatch: {
      running: null, completedBy: [], reviewedBy: [],
      attempts: [{ engine: "codex", status: "retry" }, { engine: "cc", status: "cancelled" }],
    },
  });
});

test("status keeps account, plan and quota distinct and sends only a host-local account reference", async () => {
  const scope = "a".repeat(64);
  const { call } = await setup({
    cc: Object.assign(async (): Promise<QuotaSnapshot> => ({
      ...reading("cc"), accountScope: scope, identitySource: "cli", plan: "Pro", planSource: "cli",
      planTier: 0, billingModel: "unified", autoRenew: false,
    }), { identifyAccount: async () => scope, sessionOnly: true as const, displayOnly: true as const }),
    codex: async () => ({ ...reading("codex"), accountScope: scope }),
  });
  const board = await call("nexting_status", { refresh: true });
  expect(board.agents[0]).toMatchObject({
    account_state: "identified", account_source: "cli", account_ref: expect.stringMatching(/^acct-[0-9a-f]{8}$/),
    plan: "Pro", plan_source: "cli", subscription_state: "plan_known", plan_tier: 0,
    billing_model: "unified", auto_renew: false, quota_freshness: "fresh",
  });
  expect(board.agents[1]).toMatchObject({ account_state: "credential_only", subscription_state: "unknown" });
  expect(board.agents[1]).not.toHaveProperty("account_ref");
  expect(board.agents[3]).toMatchObject({ account_state: "not_checked", subscription_state: "not_checked" });
  expect(JSON.stringify(board)).not.toContain(scope);
});

test("OpenCode reports the model in its latest local session independently of the selected payer", () => {
  const board = boardView({ tide: [{ engine: "opencode", error: "no_active_provider", windows: [] }] },
    [{ id: "opencode" }], undefined, "local", {
      observedAt: 123, activeEvidenceMs: 100,
      engines: [{ engine: "opencode", sessions: [{
        sessionId: "private", workspaceDir: "/private", lastActivityAt: 120,
        state: "idle", evidence: "turn", model: "opencode/big-pickle",
      }] }],
    });
  expect(board.agents).toMatchObject([{
    quota_error: "no_active_provider", account_state: "unverified", subscription_state: "unknown",
    local_sessions: { latest_observed_model: "opencode/big-pickle", latest_session_at: 120 },
  }]);
  expect(JSON.stringify(board)).not.toMatch(/private|quota_provider|free_tier/);
});

test("Pi direct local capability keeps the regular network block and never claims the service is running", () => {
  const pi = { id: "pi", installed: true, routeReady: false, directRoute: "pi_loopback" };
  const agent = (row = pi, snapshot = {}) => (boardView(snapshot, [row], undefined, "local").agents as Array<Record<string, unknown>>)[0];
  expect(agent()).toMatchObject({
    scheduling: { status: "blocked", blockers: ["network_exit_required"], network_exit_confirmed: false },
    direct: { route: "pi_loopback", status: "needs_check", checks: ["local_service_unverified"], blockers: [] },
  });
  expect(agent(pi, { prefs: { off: ["pi"] } }).direct).toMatchObject({ status: "blocked", blockers: ["disabled"] });
  expect(agent({ ...pi, installed: false })).toMatchObject({
    installed: false,
    scheduling: { status: "blocked", blockers: ["not_installed", "network_exit_required"] },
    direct: { route: "pi_loopback", status: "needs_check", blockers: [] },
  });
  expect(agent({ ...pi, installed: false }, { prefs: { off: ["pi"] } }).direct).toMatchObject({ blockers: ["disabled"] });
  expect(agent({ ...pi, id: "kimi" })).not.toHaveProperty("direct");
  expect(agent({ ...pi, directRoute: "unknown" })).not.toHaveProperty("direct");
  const legacy = boardView({}, [{ id: "pi", installed: true, routeReady: false }], undefined, "local");
  expect(legacy.agents).toMatchObject([{ scheduling: { status: "blocked" } }]);
  expect(legacy.agents).not.toContainEqual(expect.objectContaining({ direct: expect.anything() }));
});

test("the board retains an idle OpenCode model without disclosing raw session details", async () => {
  const connection = new SchedulerConnection({ endpointFile: "", hostProgram: null, env: {} });
  vi.spyOn(connection, "request").mockImplementation(async op => op === "agents" ?
    { ok: true, agents: [{ id: "opencode", installed: false }] } : { ok: true, snapshot: { tide: [] } });
  const board = await teamBoard(connection, { observe: async input => ({
    observedAt: 123, activeEvidenceMs: 100,
    engines: [{ engine: "opencode", counts: { working: 0, waiting_user: 0, closed: 0, unknown: 0, idle: 1 },
      sessions: input?.activeOnly ? [] : [{
        sessionId: "private", workspaceDir: "/private", lastActivityAt: 120,
        state: "idle", evidence: "turn", model: "opencode/big-pickle",
      }] }],
  }) });
  expect(board).toMatchObject({ agents: [{ local_sessions: { latest_observed_model: "opencode/big-pickle", idle: 1 } }] });
  expect(JSON.stringify(board)).not.toContain("private");
});
