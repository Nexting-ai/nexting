import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { QuotaSource, StepRunner } from "../../bridge/cc-bridge/src/scheduler/index.js";
import type { StepRunnerDeps } from "../../bridge/cc-bridge/src/scheduler-runners/index.js";
import { SchedulerSnapshotSchema } from "../../bridge/cc-bridge/src/selfhost/scheduler-protocol.js";
import { serveSchedulerLocal } from "../../bridge/cc-bridge/src/selfhost/scheduler-local.js";
import { createSchedulerRuntime } from "../../bridge/cc-bridge/src/selfhost/scheduler-runtime.js";
import { SchedulerConnection } from "../src/connection.js";
import { agentFromClientName, createNextingMcpServer } from "../src/server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const windows = (now: number, used: number) => [
  { id: "five_hour", label: "5h", usedPercent: used, resetsAt: now + 3_600_000, lengthMinutes: 300 },
  { id: "seven_day", label: "week", usedPercent: used, resetsAt: now + 86_400_000, lengthMinutes: 10_080 },
];
function quotaSources(): Partial<Record<"cc" | "codex", QuotaSource>> {
  const now = Date.now();
  return {
    cc: async () => ({ engine: "cc", plan: "Max", sourceMode: "subscription", observedAt: now, sourceAt: now, windows: windows(now, 20) }),
    codex: async () => ({ engine: "codex", plan: "Plus", sourceMode: "subscription", observedAt: now, sourceAt: now, windows: windows(now, 25) }),
  };
}

// Stand-in agents: one planned step, a pledge, a write that asks permission when told to, a passing review.
const syntheticRunner = (askBeforeWrite: boolean, pledgeTouch: string[] = ["notes.txt"]) => (deps: StepRunnerDeps): StepRunner => options => {
  const lifetime = new AbortController();
  const usage = { input: 50, cacheRead: 0, cacheWrite: 0, output: 30 };
  const done = (async () => {
    if (options.prompt.startsWith("你是规划员。")) {
      return {
        kind: "done" as const, usage, costUsd: null,
        text: JSON.stringify({
          title: "Write the notes file",
          order: { goal: "write notes.txt", deliverable: "notes.txt", done: ["notes.txt exists"], scope: ["notes.txt"], askWhen: [] },
          steps: [{ act: "write notes.txt", kind: "code", size: "S", brief: "write notes.txt", inputs: [], acceptance: "notes.txt exists" }],
        }),
      };
    }
    if (options.prompt.includes("动手之前先立一个承诺")) {
      return { kind: "done" as const, usage, costUsd: null, text: JSON.stringify({ make: "notes.txt written", minutes: 10, touch: pledgeTouch, given: [] }) };
    }
    if (options.prompt.startsWith("你是检查员")) {
      return { kind: "done" as const, usage, costUsd: null, text: "结论：通过\n交回：notes.txt checked." };
    }
    if (askBeforeWrite) {
      const allowed = await deps.requestToolApproval?.(
        { engine: options.engine, cwd: options.cwd, tool: "Write", input: JSON.stringify({ path: "notes.txt" }) }, lifetime.signal);
      if (!allowed) return { kind: "error" as const, text: "write denied" };
    }
    fs.writeFileSync(path.join(options.cwd, "notes.txt"), "from the owner\n");
    return { kind: "done" as const, usage, costUsd: null, text: "交回：notes.txt written." };
  })();
  return { done, stop() { lifetime.abort(); } };
};

async function setup(options: { askBeforeWrite?: boolean; clientName?: string; pledgeTouch?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexting-mcp-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const endpointFile = path.join(root, "home", "scheduler-endpoint.json");
  let door: ReturnType<typeof serveSchedulerLocal> | undefined;
  const runtime = createSchedulerRuntime(path.join(root, "state"), {
    runnerFactory: syntheticRunner(options.askBeforeWrite ?? false, options.pledgeTouch), quotaSources: quotaSources(), allowedRoots: [folder],
  }, { canAskForTools: () => door?.hasClients() ?? false });
  door = serveSchedulerLocal(runtime, {
    endpointFile, owner: "local",
    agents: () => [{ id: "cc", name: "Claude Code", installed: true }, { id: "codex", name: "Codex", installed: true }, { id: "grok", name: "Grok Build", installed: false }],
  });
  await door.listening;
  cleanups.push(async () => { await door!.close(); await runtime.stop(); });

  const connection = new SchedulerConnection({ endpointFile, hostProgram: null });
  const server = createNextingMcpServer({ connection });
  const client = new Client({ name: options.clientName ?? "claude-code", version: "test" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanups.push(async () => { await client.close(); await server.close(); connection.close(); });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { value: JSON.parse(result.content[0]!.text) as Record<string, any>, isError: result.isError === true };
  };
  return { call, client, folder, runtime, connection };
}

describe("nexting MCP server", () => {
  it("names the tools an agent needs and nothing that changes scheduler settings", async () => {
    const { client } = await setup();
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    expect(names).toEqual([
      "nexting_answer", "nexting_cancel", "nexting_dispatch", "nexting_follow_up", "nexting_give",
      "nexting_go", "nexting_pledge", "nexting_rate", "nexting_retry", "nexting_status", "nexting_wait",
    ]);
  });

  it("shows the board with the calling agent marked", async () => {
    const { call } = await setup();
    const { value } = await call("nexting_status");
    expect(value.connected_to).toContain("local scheduler");
    const agents = Object.fromEntries(value.agents.map((agent: any) => [agent.id, agent]));
    expect(agents.cc.is_you).toBe(true);
    expect(agents.codex.scheduler_activity).toBe("no assigned work");
    expect(agents.codex.quota[0]).toMatchObject({ window: "5h", used_percent: 25 });
    expect(agents.grok.installed).toBe(false);
  });

  it("hands work to the named owner, shows its pledge, and returns the checked result", async () => {
    const { call, folder } = await setup();
    const dispatched = await call("nexting_dispatch", { task: "Write a notes file", folder, owner: "codex" });
    expect(dispatched.isError).toBe(false);
    expect(dispatched.value.owner).toBe("codex");
    expect(dispatched.value.decided_by).toBe("claude-code");
    expect(dispatched.value.pledge).toMatchObject({ who: "codex", make: "notes.txt written", touches: ["notes.txt"] });
    expect(dispatched.value.agreed.may_touch).toEqual(["notes.txt"]);

    const workId = dispatched.value.work_id as string;
    let finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(finished.value.status).toBe("done");
    expect(finished.value.steps.some((step: any) => step.kind === "review" && step.by === "cc")).toBe(true);
    expect(finished.value.pledge.status).toBe("kept");
    expect(finished.value.result.text).toContain("notes.txt written");
    expect(fs.readFileSync(path.join(folder, "notes.txt"), "utf8")).toBe("from the owner\n");

    const board = await call("nexting_status");
    expect(board.value.recently_finished[0]).toMatchObject({ work_id: workId, status: "done" });
    const codexRow = board.value.agents.find((agent: any) => agent.id === "codex");
    expect(codexRow.performance.by_kind.code).toEqual({ total: 1, done: 1, first_pass: 1, first_pass_rate: 1 });
    expect(codexRow.performance.end_to_end.completed_works).toBe(1);
    expect(codexRow.performance.end_to_end.reworked_works).toBe(0);
    expect(codexRow.performance.end_to_end.avg_total_tokens).toBeGreaterThan(codexRow.performance.end_to_end.avg_work_only_tokens);
    expect((await call("nexting_rate", { work_id: workId, rating: "up" })).isError).toBe(false);
  });

  it("never retries a plan review as ordinary work on an old host", async () => {
    const { call, folder, connection } = await setup();
    const operations: string[] = [];
    connection.request = async op => {
      operations.push(op);
      return { ok: false, error: "unknown_op" };
    };
    const reply = await call("nexting_dispatch", { task: "Write notes", folder, owner: "codex", review_plan_first: true });
    expect(reply.isError).toBe(true);
    expect(reply.value.error).toContain("No work was dispatched");
    expect(operations).toEqual(["dispatch_for_review"]);
  });

  it.each(["confirm", "auto"] as const)("waits for explicit go in %s mode when plan review was requested", async mode => {
    const { call, folder, runtime } = await setup();
    runtime.kernel.setMode(mode);
    const planned = await call("nexting_dispatch", { task: "Write a notes file", folder, owner: "codex", review_plan_first: true });
    expect(planned.value.status).toBe("planned");
    expect(planned.value.started).toBe(false);
    expect(fs.existsSync(path.join(folder, "notes.txt"))).toBe(false);
    const board = await call("nexting_status");
    expect(board.value.agents.find((agent: { id: string }) => agent.id === "codex").scheduler_activity).toBe("assigned");
    const started = await call("nexting_go", { work_id: planned.value.work_id });
    expect(started.isError).toBe(false);
    let finished = await call("nexting_wait", { work_id: planned.value.work_id, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) finished = await call("nexting_wait", { work_id: planned.value.work_id, seconds: 20 });
    expect(finished.value.status).toBe("done");
  });

  it("passes on an answer only for the request that was shown", async () => {
    const { call, folder } = await setup({ askBeforeWrite: true });
    const dispatched = await call("nexting_dispatch", { task: "Write a notes file", folder, owner: "codex" });
    const workId = dispatched.value.work_id as string;
    let waiting = await call("nexting_wait", { work_id: workId, seconds: 20 });
    for (let i = 0; i < 5 && waiting.value.status !== "waiting_you"; i++) waiting = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(waiting.value.status).toBe("waiting_you");
    const request = waiting.value.waiting_for_you[0];
    expect(request.details).toContain("notes.txt");

    const stale = await call("nexting_answer", { work_id: workId, step_id: request.step_id, answer: "allow", gate: { ...request.gate, toolBrief: "something else" } });
    expect(stale.isError).toBe(true);
    expect(fs.existsSync(path.join(folder, "notes.txt"))).toBe(false);

    const allowed = await call("nexting_answer", { work_id: workId, step_id: request.step_id, answer: "allow", gate: request.gate });
    expect(allowed.isError).toBe(false);
    let finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(finished.value.status).toBe("done");
  });

  it("passes on an answer to a gate the scheduler raised when the owner wants more files than agreed", async () => {
    const { call, folder } = await setup({ pledgeTouch: ["notes.txt", "extra.txt"] });
    const dispatched = await call("nexting_dispatch", { task: "Write a notes file", folder, owner: "codex" });
    const workId = dispatched.value.work_id as string;
    let waiting = dispatched;
    for (let i = 0; i < 5 && waiting.value.status !== "waiting_you"; i++) waiting = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(waiting.value.status).toBe("waiting_you");
    const request = waiting.value.waiting_for_you[0];
    expect(request.reason).toBe("scope");
    expect(request.outside_agreed_files).toEqual(["extra.txt"]);
    expect(request.gate).toEqual({ reason: "scope", outside: ["extra.txt"], scope: ["notes.txt"] });
    expect(fs.existsSync(path.join(folder, "notes.txt"))).toBe(false);

    const wrong = await call("nexting_answer", { work_id: workId, step_id: request.step_id, answer: "allow", gate: { ...request.gate, outside: [] } });
    expect(wrong.isError).toBe(true);
    const allowed = await call("nexting_answer", { work_id: workId, step_id: request.step_id, answer: "allow", gate: request.gate });
    expect(allowed.isError).toBe(false);
    let finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(finished.value.status).toBe("done");
  });

  it("denies only the current scope request and does not start the work", async () => {
    const { call, folder } = await setup({ pledgeTouch: ["notes.txt", "extra.txt"] });
    const { value } = await call("nexting_dispatch", { task: "Write notes", folder, owner: "codex" });
    const waiting = value.status === "waiting_you" ? value : (await call("nexting_wait", { work_id: value.work_id, seconds: 3 })).value;
    const request = waiting.waiting_for_you[0];
    const answer = { work_id: value.work_id, step_id: request.step_id, answer: "deny", gate: request.gate };
    expect((await call("nexting_answer", { ...answer, gate: { ...request.gate, outside: [] } })).isError).toBe(true);
    expect((await call("nexting_answer", answer)).value.status).toBe("cancelled");
    expect((await call("nexting_answer", answer)).isError).toBe(true);
    expect(fs.existsSync(path.join(folder, "notes.txt"))).toBe(false);
  });

  it("records this agent's own pledge, reports a clash, and closes it", async () => {
    const { call, folder } = await setup({ clientName: "codex-mcp-client" });
    const mine = await call("nexting_pledge", { action: "make", make: "README rewritten", minutes: 20, folder, touches: ["README.md"] });
    expect(mine.value.pledge.who).toBe("codex-mcp-client");
    expect(mine.value.touches_the_same_files_as).toBeUndefined();
    const other = await call("nexting_pledge", { action: "make", make: "README title fixed", minutes: 5, folder, touches: ["README.md"] });
    expect(other.value.touches_the_same_files_as).toHaveLength(1);

    expect((await call("nexting_pledge", { action: "revise", pledge_id: mine.value.pledge.id, minutes: 40 })).isError).toBe(true);
    expect((await call("nexting_pledge", { action: "revise", pledge_id: mine.value.pledge.id, minutes: 40, why: "bigger than expected" })).isError).toBe(false);
    expect((await call("nexting_pledge", { action: "keep", pledge_id: mine.value.pledge.id })).isError).toBe(false);
    const board = await call("nexting_status");
    expect(board.value.live_pledges.map((pledge: any) => pledge.id)).toEqual([other.value.pledge.id]);
    expect(board.value.agents.find((agent: any) => agent.id === "codex").is_you).toBe(true);
  });

  it("says plainly when no scheduler can be reached", async () => {
    const connection = new SchedulerConnection({ endpointFile: path.join(os.tmpdir(), "nexting-missing", "endpoint.json"), hostProgram: null });
    const server = createNextingMcpServer({ connection, approvals: false });
    const client = new Client({ name: "claude-code", version: "test" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(async () => { await client.close(); await server.close(); });
    expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain("nexting_answer");
    const result = await client.callTool({ name: "nexting_status", arguments: {} }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No scheduler is running");
  });

  it("does not let an agent the scheduler started hand work on", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexting-mcp-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const connection = new SchedulerConnection({ endpointFile: path.join(root, "endpoint.json"), hostProgram: null, env: { NEXTING_SCHEDULER_STEP: "1" } });
    expect(connection.insideDispatchedStep()).toBe(true);
    const server = createNextingMcpServer({ connection });
    const client = new Client({ name: "codex-mcp-client", version: "test" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(async () => { await client.close(); await server.close(); });
    const result = await client.callTool({ name: "nexting_dispatch", arguments: { task: "hand this on" } }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("cannot hand it on");
    const retryResult = await client.callTool({ name: "nexting_retry", arguments: { work_id: "w1" } }) as { content: Array<{ text: string }>; isError?: boolean };
    expect(retryResult.isError).toBe(true);
    expect(retryResult.content[0]!.text).toContain("only the lead agent retries work");

    // Without the mark, a scheduler that is one of this process's ancestors counts too.
    fs.writeFileSync(path.join(root, "endpoint.json"), JSON.stringify({ version: 1, pid: process.ppid, socket: "/nowhere", token: "0".repeat(64), owner: "local", startedAt: 0 }));
    expect(new SchedulerConnection({ endpointFile: path.join(root, "endpoint.json"), hostProgram: null, env: {} }).insideDispatchedStep()).toBe(true);
    fs.writeFileSync(path.join(root, "endpoint.json"), JSON.stringify({ version: 1, pid: 999_999_999, socket: "/nowhere", token: "0".repeat(64), owner: "local", startedAt: 0 }));
    expect(new SchedulerConnection({ endpointFile: path.join(root, "endpoint.json"), hostProgram: null, env: {} }).insideDispatchedStep()).toBe(false);
  });

  it("retries a failed step through nexting_retry without re-dispatching from scratch", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexting-mcp-retry-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, "project");
    fs.mkdirSync(folder);
    const endpointFile = path.join(root, "home", "scheduler-endpoint.json");
    let shouldFail = true;
    const flakyOnceRunner = (): StepRunner => options => {
      const usage = { input: 50, cacheRead: 0, cacheWrite: 0, output: 30 };
      const done = (async () => {
        if (options.prompt.startsWith("你是规划员。")) {
          return {
            kind: "done" as const, usage, costUsd: null,
            text: JSON.stringify({
              title: "Write retry file",
              order: { goal: "write notes.txt", deliverable: "notes.txt", done: ["notes.txt exists"], scope: ["notes.txt"], askWhen: [] },
              steps: [{ act: "write notes.txt", kind: "code", size: "S", brief: "write notes.txt", inputs: [], acceptance: "notes.txt exists" }],
            }),
          };
        }
        if (options.prompt.includes("动手之前先立一个承诺")) {
          return { kind: "done" as const, usage, costUsd: null, text: JSON.stringify({ make: "notes.txt written", minutes: 10, touch: ["notes.txt"], given: [] }) };
        }
        if (options.prompt.startsWith("你是检查员")) {
          return { kind: "done" as const, usage, costUsd: null, text: "结论：通过\n交回：notes.txt checked." };
        }
        if (shouldFail) return { kind: "error" as const, text: "transient failure" };
        fs.writeFileSync(path.join(options.cwd, "notes.txt"), "retried ok\n");
        return { kind: "done" as const, usage, costUsd: null, text: "交回：notes.txt written on retry." };
      })();
      return { done, stop() {} };
    };
    const runtime = createSchedulerRuntime(path.join(root, "state"), {
      runnerFactory: flakyOnceRunner, quotaSources: quotaSources(), allowedRoots: [folder],
    });
    const door = serveSchedulerLocal(runtime, {
      endpointFile, owner: "local",
      agents: () => [{ id: "cc", name: "Claude Code", installed: true }, { id: "codex", name: "Codex", installed: true }],
    });
    await door.listening;
    cleanups.push(async () => { await door.close(); await runtime.stop(); });
    const connection = new SchedulerConnection({ endpointFile, hostProgram: null });
    const server = createNextingMcpServer({ connection });
    const client = new Client({ name: "claude-code", version: "test" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(async () => { await client.close(); await server.close(); connection.close(); });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
      return { value: JSON.parse(result.content[0]!.text) as Record<string, any>, isError: result.isError === true };
    };

    const dispatched = await call("nexting_dispatch", { task: "Write retry file", folder, owner: "codex" });
    const workId = dispatched.value.work_id as string;
    let failed = dispatched;
    for (let i = 0; i < 5 && failed.value.status !== "failed"; i++) failed = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(failed.value.status).toBe("failed");

    shouldFail = false;
    const retried = await call("nexting_retry", { work_id: workId });
    expect(retried.isError).toBe(false);
    let finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) finished = await call("nexting_wait", { work_id: workId, seconds: 20 });
    expect(finished.value.status).toBe("done");
    expect(fs.readFileSync(path.join(folder, "notes.txt"), "utf8")).toBe("retried ok\n");

    // Retrying already-done work returns an error cleanly.
    expect((await call("nexting_retry", { work_id: workId })).isError).toBe(true);
  });

  it("recognises the calling agent from its client name", () => {
    expect(agentFromClientName("claude-code")).toBe("cc");
    expect(agentFromClientName("codex-mcp-client")).toBe("codex");
    expect(agentFromClientName("pi")).toBe("pi");
    expect(agentFromClientName("pi-coding-agent")).toBe("pi");
    expect(agentFromClientName("copilot")).toBeUndefined();
    expect(agentFromClientName("some-editor")).toBeUndefined();
  });

  it("supports Pi owner with explicit model and cross-model review_model, and fails fast for unavailable locked owner", async () => {
    const observedRuns: Array<{ engine: string; model?: string; readOnly?: boolean }> = [];
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexting-mcp-pi-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, "project");
    fs.mkdirSync(folder);
    const endpointFile = path.join(root, "home", "scheduler-endpoint.json");
    let door: ReturnType<typeof serveSchedulerLocal> | undefined;
    const runtime = createSchedulerRuntime(path.join(root, "state"), {
      runnerFactory: (): StepRunner => options => {
        observedRuns.push({ engine: options.engine, model: options.model, readOnly: Boolean(options.readOnly) });
        const usage = { input: 40, cacheRead: 0, cacheWrite: 0, output: 20 };
        if (options.prompt.startsWith("你是规划员。")) {
          return {
            done: Promise.resolve({
              kind: "done" as const, usage, costUsd: null,
              text: JSON.stringify({
                title: "Pi cross-model task",
                order: { goal: "write notes.txt", deliverable: "notes.txt", done: ["notes.txt exists"], scope: ["notes.txt"], askWhen: [] },
                steps: [{ act: "write notes.txt", kind: "code", size: "S", brief: "write notes.txt", inputs: [], acceptance: "notes.txt exists" }],
              }),
            }),
            stop() {},
          };
        }
        if (options.prompt.includes("动手之前先立一个承诺")) {
          return { done: Promise.resolve({ kind: "done" as const, usage, costUsd: null, text: JSON.stringify({ make: "notes.txt written", minutes: 5, touch: ["notes.txt"], given: [] }) }), stop() {} };
        }
        if (options.prompt.startsWith("你是检查员")) {
          return { done: Promise.resolve({ kind: "done" as const, usage, costUsd: null, text: "结论：通过\n交回：cross-model check ok." }), stop() {} };
        }
        fs.writeFileSync(path.join(options.cwd, "notes.txt"), "written by pi\n");
        return { done: Promise.resolve({ kind: "done" as const, usage, costUsd: null, text: "交回：notes.txt written." }), stop() {} };
      },
      quotaSources: quotaSources(),
      allowedRoots: [folder],
    }, { canAskForTools: () => door?.hasClients() ?? false });
    door = serveSchedulerLocal(runtime, {
      endpointFile, owner: "local",
      agents: () => [{ id: "pi", name: "Pi", installed: true }, { id: "cc", name: "Claude Code", installed: true }],
    });
    await door.listening;
    cleanups.push(async () => { await door!.close(); await runtime.stop(); });

    const connection = new SchedulerConnection({ endpointFile, hostProgram: null });
    const server = createNextingMcpServer({ connection });
    const client = new Client({ name: "pi-coding-agent", version: "test" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(async () => { await client.close(); await server.close(); connection.close(); });

    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
      return { value: JSON.parse(result.content[0]!.text) as Record<string, any>, isError: result.isError === true };
    };

    // Strict locked owner fail-fast for an agent without read-only planning support (hermes).
    const failed = await call("nexting_dispatch", { task: "Do something", folder, owner: "hermes" });
    expect(failed.isError).toBe(false);
    expect(failed.value.status).toBe("failed");
    expect(failed.value.error).toContain("Hermes");
    expect(observedRuns).toHaveLength(0);

    // Full Pi dispatch with distinct model + review_model.
    const dispatched = await call("nexting_dispatch", {
      task: "Write notes.txt",
      folder,
      owner: "pi",
      model: "xai/grok-4.6",
      review_model: "google-ai-ultra/gemini-4-hydrogen",
    });
    expect(dispatched.isError).toBe(false);
    expect(dispatched.value.model).toBe("xai/grok-4.6");
    expect(dispatched.value.review_model).toBe("google-ai-ultra/gemini-4-hydrogen");

    let finished = await call("nexting_wait", { work_id: dispatched.value.work_id, seconds: 20 });
    for (let i = 0; i < 5 && finished.value.status !== "done"; i++) {
      finished = await call("nexting_wait", { work_id: dispatched.value.work_id, seconds: 20 });
    }
    expect(finished.value.status).toBe("done");
    expect(finished.value.steps.map((s: any) => [s.kind, s.by, s.model])).toEqual([
      ["code", "pi", "xai/grok-4.6"],
      ["review", "pi", "google-ai-ultra/gemini-4-hydrogen"],
    ]);
    expect(observedRuns).toEqual([
      { engine: "pi", model: "xai/grok-4.6", readOnly: true },
      { engine: "pi", model: "xai/grok-4.6", readOnly: true },
      { engine: "pi", model: "xai/grok-4.6", readOnly: false },
      { engine: "pi", model: "google-ai-ultra/gemini-4-hydrogen", readOnly: true },
    ]);
    // Ensure SchedulerSnapshot strictly conforms to protocol schema with model/reviewModel fields.
    expect(() => SchedulerSnapshotSchema.parse(runtime.buildSnapshot())).not.toThrow();
  });
});
