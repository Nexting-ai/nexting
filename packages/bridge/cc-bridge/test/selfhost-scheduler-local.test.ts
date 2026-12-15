import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger, type QuotaSource, type StepRunner } from "../src/scheduler/index.js";
import { isolateSchedulerHostEnvironment, startSchedulerHost } from "../src/scheduler-host-cli.js";
import {
  connectRunningScheduler, readSchedulerEndpoint, SchedulerLocalClient, serveSchedulerLocal,
} from "../src/selfhost/scheduler-local.js";
import type { SchedulerSnapshot } from "../src/selfhost/scheduler-protocol.js";
import { createSchedulerRuntime } from "../src/selfhost/scheduler-runtime.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sched-local-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const window = (now: number, used: number) => [
  { id: "five_hour", label: "5h", usedPercent: used, resetsAt: now + 3_600_000, lengthMinutes: 300 },
  { id: "seven_day", label: "week", usedPercent: used, resetsAt: now + 86_400_000, lengthMinutes: 10_080 },
];
const quotaSources = (): Partial<Record<"cc" | "codex", QuotaSource>> => {
  const now = Date.now();
  return {
    cc: async () => ({ engine: "cc", plan: "Max", sourceMode: "subscription", observedAt: now, sourceAt: now, windows: window(now, 20) }),
    codex: async () => ({ engine: "codex", plan: "Plus", sourceMode: "subscription", observedAt: now, sourceAt: now, windows: window(now, 25) }),
  };
};

// A deterministic stand-in for the agents: plans one step, pledges, writes the file, passes review.
const syntheticRunner = (seen: Array<{ engine: string; prompt: string }>): StepRunner => options => {
  seen.push({ engine: options.engine, prompt: options.prompt });
  const usage = { input: 50, cacheRead: 0, cacheWrite: 0, output: 30 };
  const done = (async () => {
    if (options.prompt.startsWith("你是规划员。")) {
      return {
        kind: "done" as const, usage, costUsd: null,
        text: JSON.stringify({
          title: "写说明文件",
          order: { goal: "写出 notes.txt", deliverable: "notes.txt", done: ["notes.txt 已写入"], scope: ["notes.txt"], askWhen: [] },
          steps: [{ act: "写出 notes.txt", kind: "code", size: "S", brief: "写入 notes.txt", inputs: [], acceptance: "notes.txt 存在" }],
        }),
      };
    }
    if (options.prompt.includes("动手之前先立一个承诺")) {
      return { kind: "done" as const, usage, costUsd: null, text: JSON.stringify({ make: "写出 notes.txt", minutes: 10, touch: ["notes.txt"], given: [] }) };
    }
    if (options.prompt.startsWith("你是检查员")) {
      return { kind: "done" as const, usage, costUsd: null, text: "结论：通过\n交回：已核对 notes.txt。" };
    }
    fs.writeFileSync(path.join(options.cwd, "notes.txt"), "local door\n");
    return { kind: "done" as const, usage, costUsd: null, text: "交回：已写入 notes.txt。" };
  })();
  return { done, stop() {} };
};

async function until<T>(read: () => Promise<T | undefined | false>, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function startRuntime(root: string, seen: Array<{ engine: string; prompt: string }> = []) {
  const workdir = path.join(root, "project");
  fs.mkdirSync(workdir, { recursive: true });
  const endpointFile = path.join(root, "home", "scheduler-endpoint.json");
  let server: ReturnType<typeof serveSchedulerLocal> | undefined;
  const runtime = createSchedulerRuntime(path.join(root, "state"), {
    stepRunner: syntheticRunner(seen), quotaSources: quotaSources(), allowedRoots: [workdir],
  }, { canAskForTools: () => server?.hasClients() ?? false });
  server = serveSchedulerLocal(runtime, { endpointFile, owner: "local" });
  cleanups.push(async () => { await server!.close(); await runtime.stop(); });
  return { runtime, server, endpointFile, workdir };
}

describe("scheduler local door", () => {
  it("takes work from a local program, shows the owner's pledge and runs it to done", async () => {
    const root = temporaryRoot();
    const seen: Array<{ engine: string; prompt: string }> = [];
    const { server, endpointFile, workdir } = startRuntime(root, seen);
    await server.listening;

    const endpoint = readSchedulerEndpoint(endpointFile)!;
    expect(endpoint.owner).toBe("local");
    if (process.platform !== "win32") {
      expect(fs.statSync(endpointFile).mode & 0o777).toBe(0o600);
      expect(fs.statSync(endpoint.socket).mode & 0o777).toBe(0o600);
    }

    const client = (await connectRunningScheduler(endpointFile, "test"))!;
    cleanups.push(() => client.close());
    expect(client.owner).toBe("local");

    const created = await client.request("dispatch", { text: "写一个说明文件", cwd: workdir, prefer: ["codex"], decidedBy: "Claude Code" });
    expect(created.ok).toBe(true);
    const workId = created.workId as string;

    const planned = await until(async () => {
      const { snapshot } = await client.request("snapshot") as unknown as { snapshot: SchedulerSnapshot };
      const work = snapshot.works.find(item => item.id === workId);
      return work?.status === "planned" ? work : undefined;
    }, "plan");
    expect(planned.owner).toBe("codex");
    expect(planned.decidedBy).toBe("Claude Code");
    expect(planned.pledge?.make).toBe("写出 notes.txt");

    // A wait with the current stamp holds until something moves.
    const before = await client.request("snapshot", { workId });
    const waiting = client.request("wait", { workId, stamp: before.stamp, timeoutMs: 10_000 });
    expect((await client.request("command", { command: { type: "scheduler_work_go", workId } })).ok).toBe(true);
    const moved = await waiting;
    expect(moved.changed).toBe(true);

    const done = await until(async () => {
      const { snapshot } = await client.request("snapshot") as unknown as { snapshot: SchedulerSnapshot };
      const work = snapshot.works.find(item => item.id === workId);
      return work?.status === "done" ? work : undefined;
    }, "done");
    expect(done.steps.some(step => step.kind === "review")).toBe(true);
    expect(fs.readFileSync(path.join(workdir, "notes.txt"), "utf8")).toBe("local door\n");
    expect(seen.some(run => run.engine === "codex" && run.prompt.includes("写出 notes.txt"))).toBe(true);
  });

  it("records a session's own pledge, reports clashes and lets only its maker close it", async () => {
    const root = temporaryRoot();
    const { server, endpointFile, workdir } = startRuntime(root);
    await server.listening;
    const client = (await connectRunningScheduler(endpointFile))!;
    cleanups.push(() => client.close());

    const first = await client.request("pledge_make", { who: "Claude Code", make: "重写 README", minutes: 20, cwd: workdir, touch: ["README.md"] });
    expect(first.ok).toBe(true);
    expect(first.clashes).toEqual([]);
    const second = await client.request("pledge_make", { who: "Codex", make: "改 README 标题", minutes: 5, cwd: workdir, touch: ["README.md"] });
    expect((second.clashes as string[]).length).toBe(1);

    const pledgeId = (first.pledge as { id: string }).id;
    expect((await client.request("command", { command: { type: "scheduler_pledge_revise", pledgeId, why: "范围变大", minutes: 40 } })).ok).toBe(true);
    expect((await client.request("command", { command: { type: "scheduler_pledge_keep", pledgeId } })).ok).toBe(true);
    expect((await client.request("command", { command: { type: "scheduler_pledge_keep", pledgeId } })).ok).toBe(false);
  });

  it("refuses a wrong token, malformed commands and approvals that do not repeat the live gate", async () => {
    const root = temporaryRoot();
    const { server, endpointFile } = startRuntime(root);
    await server.listening;
    const endpoint = readSchedulerEndpoint(endpointFile)!;

    await expect(SchedulerLocalClient.connect({ ...endpoint, token: "0".repeat(64) }, "intruder", 1_000)).rejects.toThrow();
    expect(server.hasClients()).toBe(false);

    const client = await SchedulerLocalClient.connect(endpoint);
    cleanups.push(() => client.close());
    expect((await client.request("command", { command: { type: "scheduler_set_mode", mode: "everything" } })).error).toBe("command_rejected");
    expect((await client.request("command", { command: { type: "scheduler_work_approve", workId: "w", stepId: "s", expectedRevision: 0 } })).error).toBe("use_approve");
    expect((await client.request("approve", { workId: "missing", stepId: "s1", expected: {} })).ok).toBe(false);
    expect((await client.request("nonsense")).error).toBe("unknown_op");

    // A request sent before the greeting ends the connection.
    const raw = net.createConnection(endpoint.socket);
    const closed = new Promise<void>(resolve => raw.once("close", () => resolve()));
    raw.write(`${JSON.stringify({ op: "snapshot", id: "x" })}\n`);
    await closed;
  });

  it("stops taking new work after it retires and removes its endpoint on close", async () => {
    const root = temporaryRoot();
    const { server, endpointFile, workdir } = startRuntime(root);
    await server.listening;
    const client = (await connectRunningScheduler(endpointFile))!;
    cleanups.push(() => client.close());
    expect(server.isCurrent()).toBe(true);
    server.retire();
    expect((await client.request("dispatch", { text: "新任务", cwd: workdir })).error).toBe("scheduler_moved");
    expect((await client.request("snapshot")).ok).toBe(true);
    await server.close();
    expect(fs.existsSync(endpointFile)).toBe(false);
    expect(await connectRunningScheduler(endpointFile)).toBeNull();
  });
});

describe("scheduler host", () => {
  it("is the only owner of its ledger and leaves when idle", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const endpointFile = path.join(home, "scheduler-endpoint.json");
    const options = {
      home, endpointFile, idleExitMs: 60, tickMs: 20,
      runtime: { stepRunner: syntheticRunner([]), quotaSources: quotaSources() },
    };
    const host = (await startSchedulerHost(options))!;
    expect(host).not.toBeNull();
    cleanups.push(() => host.stop());
    expect(readSchedulerEndpoint(endpointFile)?.pid).toBe(process.pid);
    expect(fs.existsSync(path.join(host.root, "owner.lock"))).toBe(true);

    await host.stopped;
    expect(fs.existsSync(endpointFile)).toBe(false);
    expect(fs.existsSync(path.join(host.root, "owner.lock"))).toBe(false);

    // A lock left by a dead process does not block the next start.
    fs.writeFileSync(path.join(host.root, "owner.lock"), "999999999\n");
    const next = (await startSchedulerHost({ ...options, idleExitMs: 60_000 }))!;
    expect(next).not.toBeNull();
    await next.stop();
  });

  it("keeps its state apart from an installed Nexting product", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/home/someone", NEXTING_CODEX_TOKEN: "product-token", NEXTING_SECRETS_FD: "3", CODEX_APP_SERVER_CONTROL_SOCKET: "/product.sock" };
    isolateSchedulerHostEnvironment("/home/someone/.nexting-harness/scheduler", env);
    expect(env.NEXTING_SELF_HOSTED_STATE_DIR).toBe("/home/someone/.nexting-harness/scheduler");
    expect(env.NEXTING_CODEX_HOME).toBe("/home/someone/.nexting-harness/scheduler/codex-home");
    expect(env.NEXTING_CODEX_TOKEN).toBeUndefined();
    expect(env.NEXTING_SECRETS_FD).toBeUndefined();
    expect(env.CODEX_APP_SERVER_CONTROL_SOCKET).toBeUndefined();
  });

  it("shares one ledger when a paired bridge takes over after a standalone host", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const workdir = path.join(root, "project");
    fs.mkdirSync(workdir, { recursive: true });
    const endpointFile = path.join(home, "scheduler-endpoint.json");
    const host = (await startSchedulerHost({
      home, endpointFile, idleExitMs: 60_000,
      runtime: { stepRunner: syntheticRunner([]), quotaSources: quotaSources(), allowedRoots: [workdir] },
    }))!;
    expect(host).not.toBeNull();
    const client = (await connectRunningScheduler(endpointFile))!;
    const made = await client.request("pledge_make", { who: "Claude Code", make: "shared board check", minutes: 15, cwd: workdir, touch: ["README.md"] });
    expect(made.ok).toBe(true);
    client.close();
    await host.stop();

    // Reopening the exact same runtime directory (as a paired bridge does via schedulerRuntimeDir)
    // immediately surfaces the pledge recorded while standalone.
    const pairedRuntime = createSchedulerRuntime(host.root, {
      stepRunner: syntheticRunner([]), quotaSources: quotaSources(), allowedRoots: [workdir],
    }, { canAskForTools: () => false });
    cleanups.push(() => pairedRuntime.stop());
    const snap = pairedRuntime.buildSnapshot();
    expect(snap.pledges.some(p => p.make === "shared board check")).toBe(true);
  });
});

it.each(["allow", "deny"] as const)("local host V2 approval %s", async decision => {
  const root = temporaryRoot(), home = path.join(root, "home"), endpointFile = path.join(home, "scheduler-endpoint.json");
  let sends = 0;
  const delivered = new Map<string, NonNullable<import("../src/scheduler/index.js").Work["report"]>>();
  const host = (await startSchedulerHost({ home, endpointFile, idleExitMs: 60000, runtime: {
    planningMode: "v2", quotaSources: quotaSources(), originSessionKey: "local-test",
    reportSink: {
      async writeOnce(report) { delivered.set(report.reportId, report); },
      async read(key, id) { return [...delivered.values()].filter(m => m.reportId === id && m.originSessionKey === key); },
    },
    runnerFactory: () => run => {
      run.beforeSend!();
      sends++;
      fs.writeFileSync(path.join(run.cwd, "notes.txt"), "ok");
      return { done: Promise.resolve({ kind: "done", nativeSessionId: "fixture-session", nativeTurnId: "fixture-turn", text: "交回：notes.txt", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null }), stop() {} };
    },
  } }))!;
  cleanups.push(() => host.stop());
  const client = (await connectRunningScheduler(endpointFile))!;
  cleanups.push(() => client.close());
  const origin = { originSessionKey: "local-test" };
  const body = { ...origin, requestId: "notes-request", text: "确认后写入 notes.txt" };
  const made = await client.request("dispatch_for_review", body);
  expect((await client.request("dispatch_for_review", body)).workId).toBe(made.workId);
  expect(made.ok).toBe(true);
  const read = async () => ((await client.request("snapshot", origin)).snapshot as SchedulerSnapshot).works.find(w => w.id === made.workId);
  const work = await until(async () => { const w = await read(); return w?.status === "waiting_you" && w; }, "approval");
  expect(sends).toBe(0);
  expect(work.order?.scope).toEqual(["notes.txt"]);
  for (const originSessionKey of [undefined, "another"]) {
    const foreign = { workId: work.id, stepId: work.steps[0].id, originSessionKey };
    for (const op of ["snapshot", "wait", "approve", "approve_budget_resume", "read_acceptance", "poll_origin_reports"])
      expect((await client.request(op, foreign)).error).toBe("origin_mismatch");
    for (const command of [{ type: "scheduler_work_cancel" }, { type: "scheduler_work_go" },
      { type: "scheduler_work_followup", text: "new" }, { type: "scheduler_budget_approve", decision: "allow",
        oldMaxTokens: 10, newMaxTokens: 20, budgetGeneration: 1 }])
      expect((await client.request("command", { originSessionKey, command: { ...command, workId: work.id } })).error).toBe("origin_mismatch");
    expect(((await client.request("snapshot", { originSessionKey })).snapshot as SchedulerSnapshot).works).toHaveLength(0);
  }
  expect((await client.request("list_works", origin)).workIds).toEqual([work.id]);
  const gate = { ...origin, workId: work.id, stepId: work.steps[0].id, expected: { scope: work.order?.scope, reason: "scope", acceptanceDigest: work.steps[0].acceptanceDigest, matterRevision: work.matterRevision } };
  for (const invalid of [undefined, "approve", true]) {
    expect((await client.request("approve", { ...gate, decision: invalid })).ok).toBe(false);
    expect(sends).toBe(0);
  }
  for (const confirmation_token of [undefined, "fake"]) {
    expect((await client.request("approve", { ...gate, confirmation_token, decision })).error).toBe("missing_user_confirmation");
  }
  const confirmation_token = host.runtime.issueInteractiveConfirmation(work.id, gate.stepId, decision, gate.expected.acceptanceDigest!);
  for (const change of [{ originSessionKey: "foreign" }, { stepId: "wrong" }, { decision: decision === "allow" ? "deny" : "allow" }])
    expect((await client.request("approve", { ...gate, decision, confirmation_token, ...change })).ok).toBe(false);
  const result = await client.request("approve", { ...gate, decision, confirmation_token });
  expect((await client.request("approve", { ...gate, decision, confirmation_token })).ok).toBe(false);
  expect(result.ok).toBe(true);
  if (decision === "allow") {
    expect((await read())?.status).toBe("planned");
    expect(sends).toBe(0);
    expect((await client.request("command", { ...origin, command: { type: "scheduler_work_go", workId: work.id } })).ok).toBe(true);
  }
  await until(async () => (await read())?.status === (decision === "allow" ? "done" : "cancelled"), "terminal");
  expect(sends).toBe(decision === "allow" ? 1 : 0);
}, 20000);

it("production host refuses creation without an independent receiver", async () => {
  const home = temporaryRoot();
  const host = (await startSchedulerHost({ home, endpointFile: path.join(home, "endpoint.json"), runtime: {
    planningMode: "v2", quotaSources: {}, stepRunner: run => {
      run.beforeSend!();
      return { stop() {}, done: Promise.resolve({ kind: "done", text: "42", nativeSessionId: "s", nativeTurnId: "t",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null }) };
    },
  } }))!;
  cleanups.push(() => host.stop());
  host.runtime.kernel.setMode("auto");
  const client = (await connectRunningScheduler(path.join(home, "endpoint.json")))!;
  cleanups.push(() => client.close());
  const originSessionKey = "local-client";
  await expect(host.runtime.kernel.create("6*7", undefined, [], { originSessionKey })).rejects.toThrow("origin_report_sink_unavailable");
  expect((await client.request("dispatch", { text: "6*7" })).error).toBe("origin_session_required");
  expect(host.runtime.kernel.works.size).toBe(0);
  const fields = { who: "owner", make: "private-plan", minutes: 10 };
  expect((await client.request("command", { originSessionKey, command: { type: "scheduler_pledge_make", ...fields } })).error).toBe("use_pledge_make");
  expect((await client.request("pledge_make", fields)).ok).toBe(false);
  expect((await client.request("pledge_make", { originSessionKey, ...fields })).ok).toBe(true);
  expect(((await client.request("snapshot", { originSessionKey: "other" })).snapshot as SchedulerSnapshot).pledges).toEqual([]);
  expect(new Ledger(path.join(host.root, "ledger.jsonl")).all().some(e => e.ownerOriginSessionKey === originSessionKey)).toBe(true);
});
