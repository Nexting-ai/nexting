import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SchedulerConnection, SchedulerUnavailableError } from "./connection.js";
import { boardView, pledgeView, SETTLED, workDetail, workSummary } from "./views.js";

// The tools an agent gets. The agent that calls them stays in charge: it reads
// the facts, decides who does a piece of work, and checks what comes back. The
// scheduler keeps the record (who promised what, by when, touching which
// files) and enforces the limits that code can enforce.

type Json = Record<string, unknown>;

const AGENT_IDS = ["cc", "codex", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
const agentId = z.enum(AGENT_IDS);
const modelId = z.string().trim().min(1).max(192).regex(/^[a-zA-Z0-9@][a-zA-Z0-9._:/@+~-]{0,191}$/, "Invalid model identifier");
const AGENT_LIST = "cc (Claude Code), codex, cursor, grok (Grok Build), opencode, kimi (Kimi Code), hermes, openclaw, dsh (DeepSeek Harness), pi, antigravity";

/** Which scheduler agent the calling program is, from the name it gave when it connected. */
export function agentFromClientName(name: string | undefined): (typeof AGENT_IDS)[number] | undefined {
  const value = (name ?? "").toLowerCase();
  if (value.includes("claude")) return "cc";
  if (value.includes("codex")) return "codex";
  if (value.includes("cursor")) return "cursor";
  if (value.includes("grok")) return "grok";
  if (value.includes("opencode")) return "opencode";
  if (value.includes("kimi")) return "kimi";
  if (value === "pi" || value.startsWith("pi-") || value.startsWith("pi_")) return "pi";
  if (value.includes("antigravity") || value.includes("gemini")) return "antigravity";
  return undefined;
}

export type NextingMcpOptions = {
  connection: SchedulerConnection;
  /** The name this agent signs decisions and pledges with; defaults to the name the MCP client reports. */
  agentName?: string;
  /** Leave out the tool that answers approval requests (the person then answers on the phone or the scheduler page). */
  approvals?: boolean;
  version?: string;
};

const say = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }] });
const fail = (message: string) => ({ ...say({ error: message }), isError: true });

export function createNextingMcpServer(options: NextingMcpOptions): McpServer {
  const { connection } = options;
  const server = new McpServer(
    { name: "nexting", version: options.version ?? "0.1.0" },
    {
      instructions: [
        "Nexting lets you hand work to the other coding agents installed on this computer and keeps a record of it.",
        "You stay in charge: read nexting_status, decide who does the work, and check what comes back before you tell the user it is done.",
        "Whoever takes a piece of work states a pledge first (what will be true, in how many minutes, which files it touches). No news means the pledge holds.",
        "Use these tools when the user asks for another agent or model, or when a separable piece of work would be better done elsewhere. Do not hand over work the user wants you to do yourself.",
      ].join(" "),
    },
  );

  const clientName = (): string | undefined => server.server.getClientVersion()?.name;
  const selfAgent = () => agentFromClientName(options.agentName ?? clientName());
  const signature = (): string => (options.agentName ?? clientName() ?? "agent").slice(0, 40);

  async function ask(op: string, fields: Json = {}): Promise<Json> {
    const reply = await connection.request(op, fields);
    if (op === "dispatch_for_review" && reply.error === "unknown_op") {
      throw new Error("This scheduler cannot guarantee plan review. Update and restart the scheduler before trying again. No work was dispatched.");
    }
    if (!reply.ok) throw new Error(typeof reply.error === "string" ? reply.error : "request_refused");
    return reply as Json;
  }
  const command = (type: string, fields: Json = {}) => ask("command", { command: { type, ...fields } });
  let quotaAsked = false;

  async function readWork(workId: string): Promise<{ work: Json | undefined; now: number; stamp: string }> {
    const reply = await ask("snapshot", { workId });
    const snapshot = reply.snapshot as Json;
    const work = (snapshot.works as Json[]).find(item => item.id === workId);
    return { work, now: snapshot.now as number, stamp: reply.stamp as string };
  }

  /** Holds until the work needs attention (finished, failed, waiting for a person, or planned and not started) or time runs out. */
  async function waitForAttention(workId: string, timeoutMs: number, stopAtPlanned: boolean): Promise<{ work: Json | undefined; now: number }> {
    const deadline = Date.now() + timeoutMs;
    let { work, now, stamp } = await readWork(workId);
    for (;;) {
      if (!work) return { work, now };
      const status = work.status as string;
      const plannedIdle = status === "planned" && work.go !== true;
      if (SETTLED.has(status) || status === "waiting_you" || (stopAtPlanned && plannedIdle)) return { work, now };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { work, now };
      const reply = await ask("wait", { workId, stamp, timeoutMs: Math.min(remaining, 60_000) });
      const snapshot = reply.snapshot as Json;
      work = (snapshot.works as Json[]).find(item => item.id === workId);
      now = snapshot.now as number;
      stamp = reply.stamp as string;
    }
  }

  function guarded<Args>(run: (args: Args) => Promise<ReturnType<typeof say>>) {
    return async (args: Args) => {
      try {
        return await run(args);
      } catch (error) {
        if (error instanceof SchedulerUnavailableError) return fail(error.message);
        return fail(error instanceof Error ? error.message : String(error));
      }
    };
  }

  server.registerTool("nexting_status", {
    title: "See agents, quota and work in hand",
    description: "Without work_id: the agents on this computer (installed, quota left, pledge record), work in hand and live pledges. scheduler_activity covers only this scheduler, not unrelated CLI sessions. Read this before deciding who should do something. With work_id: one piece of work in full, including the owner's pledge, each step, what was handed back and anything waiting for a person.",
    inputSchema: { work_id: z.string().max(200).optional().describe("A piece of work to show in full") },
  }, guarded(async ({ work_id }) => {
    if (work_id) {
      const { work, now } = await readWork(work_id);
      return work ? say(workDetail(work, now)) : fail("work_not_found");
    }
    let [{ snapshot }, { agents }] = await Promise.all([ask("snapshot"), ask("agents")]);
    // A scheduler that has just started has read no quota yet: ask for one reading, briefly, the first time.
    const unread = ((snapshot as Json).tide as Json[]).every(row => row.freshness === "unknown" && !row.error);
    if (unread && !quotaAsked) {
      quotaAsked = true;
      const installed = (agents as Json[]).filter(agent => agent.installed).map(agent => agent.id);
      await Promise.race([
        command("scheduler_tide_refresh", installed.length ? { engines: installed } : {}).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 8_000)),
      ]);
      ({ snapshot } = await ask("snapshot"));
    }
    return say(boardView(snapshot as Json, agents as Json[], selfAgent(), connection.owner));
  }));

  server.registerTool("nexting_dispatch", {
    title: "Hand a piece of work to another agent",
    description: `Give a self-contained task to another agent on this computer. Name the owner you chose (one of: ${AGENT_LIST}); leave it out to let the scheduler pick from quota and availability. The owner plans the work and states a pledge before it starts; the reply shows that plan and pledge. Write the task so it stands alone: the goal and why, what must not change, what has been ruled out, and how to tell it is done. The work runs in the background; use nexting_wait to collect the result, then check it yourself.`,
    inputSchema: {
      task: z.string().min(1).max(20_000).describe("The whole task, self-contained"),
      folder: z.string().max(4096).optional().describe("Absolute path of the project folder to work in. Without it the work happens in an empty scratch folder."),
      owner: agentId.optional().describe("The agent you decided should do it (strictly honored: fails fast instead of silently switching to another agent if unavailable)"),
      consider: z.array(agentId).max(11).optional().describe("Instead of one owner: the agents the scheduler may choose from"),
      model: modelId.optional().describe("Optional model identifier for the owner (for example 'xai/grok-4.6' on Pi or 'sonnet' on Claude Code)"),
      review_model: modelId.optional().describe("Optional model identifier for the independent read-only review step; when different from `model`, enables same-agent cross-model review"),
      token_budget: z.number().int().positive().optional().describe("Stop and ask once the work has used this many tokens"),
      review_plan_first: z.boolean().optional().describe("True: stop after the plan and pledge so you (or the user) can look before it starts; start it with nexting_go. Default false: start as soon as it is planned."),
    },
  }, guarded(async ({ task, folder, owner, consider, model, review_model, token_budget, review_plan_first }) => {
    if (connection.insideDispatchedStep()) {
      return fail("You were given this work by the scheduler, so you cannot hand it on. Do it yourself, and say in what you hand back if part of it should go to someone else.");
    }
    const prefer = owner ? [owner] : consider;
    // A separate operation lets older hosts refuse the request instead of silently auto-starting it.
    const created = await ask(review_plan_first ? "dispatch_for_review" : "dispatch", {
      text: task, cwd: folder, prefer, budget: token_budget,
      // Only a named owner is this agent's decision; a pick among several is the scheduler's.
      ...(owner ? { lockedOwner: owner, decidedBy: signature() } : {}),
      ...(model ? { model } : {}),
      ...(review_model ? { reviewModel: review_model } : {}),
    });
    const workId = created.workId as string;
    let { work, now } = await waitForAttention(workId, 90_000, true);
    if (work && work.status === "planned" && work.go !== true && !review_plan_first) {
      await command("scheduler_work_go", { workId });
      ({ work, now } = await readWork(workId));
    }
    if (!work) return fail("work_not_found");
    const detail = workDetail(work, now);
    const next = work.status === "planning"
      ? "Still planning. Call nexting_wait."
      : work.status === "planned" && work.go !== true
        ? "Planned and waiting. Look at the plan and pledge, then call nexting_go to start it or nexting_cancel."
        : SETTLED.has(work.status as string)
          ? "Already settled; see status and error."
          : "Started. Call nexting_wait to collect the result; you can do other things meanwhile.";
    return say({ ...detail, next });
  }));

  server.registerTool("nexting_go", {
    title: "Start planned work",
    description: "Start a piece of work that was planned with review_plan_first, after its plan and pledge were looked at.",
    inputSchema: { work_id: z.string().max(200) },
  }, guarded(async ({ work_id }) => {
    await command("scheduler_work_go", { workId: work_id });
    const { work, now } = await readWork(work_id);
    return say(work ? workSummary(work, now) : { ok: true });
  }));

  server.registerTool("nexting_retry", {
    title: "Run a failed step again",
    description: "For work that failed: run the step that failed again, keeping the steps already done (cheaper than dispatching the whole task again). Use it when the failure was not about the work itself, for example the scheduler restarted or an agent was briefly unavailable, or when the user says to try again. Then collect with nexting_wait.",
    inputSchema: { work_id: z.string().max(200) },
  }, guarded(async ({ work_id }) => {
    if (connection.insideDispatchedStep()) return fail("You were given work by the scheduler; only the lead agent retries work.");
    await command("scheduler_work_retry", { workId: work_id });
    const { work, now } = await readWork(work_id);
    return say(work ? workSummary(work, now) : { ok: true });
  }));

  server.registerTool("nexting_wait", {
    title: "Wait for work to need attention",
    description: "Hold until the work is done, failed, cancelled or waiting for a person, or until the time is up. If time runs out the reply shows what it is doing now; call again, or go on with something else and come back. When it is done, read what was handed back and check it yourself (look at the changed files, rerun the checks) before reporting to the user.",
    inputSchema: {
      work_id: z.string().max(200),
      seconds: z.number().int().min(1).max(100).optional().describe("How long to hold, default 45"),
    },
  }, guarded(async ({ work_id, seconds }) => {
    const { work, now } = await waitForAttention(work_id, (seconds ?? 45) * 1_000, true);
    if (!work) return fail("work_not_found");
    const status = work.status as string;
    return say(SETTLED.has(status) || status === "waiting_you" ? workDetail(work, now) : { ...workSummary(work, now), next: "Not finished yet. Call nexting_wait again later." });
  }));

  server.registerTool("nexting_follow_up", {
    title: "Say something more about finished work",
    description: "Tell the owner what is still wrong or what to add after a piece of work finished. The owner pledges again and continues from its own result; a different agent re-checks it.",
    inputSchema: { work_id: z.string().max(200), text: z.string().min(1).max(8_000) },
  }, guarded(async ({ work_id, text }) => {
    await command("scheduler_work_followup", { workId: work_id, text });
    const { work, now } = await readWork(work_id);
    return say(work ? workSummary(work, now) : { ok: true });
  }));

  server.registerTool("nexting_cancel", {
    title: "Cancel work",
    description: "Stop a piece of work and whatever is running for it.",
    inputSchema: { work_id: z.string().max(200) },
  }, guarded(async ({ work_id }) => {
    await command("scheduler_work_cancel", { workId: work_id });
    return say({ work_id, status: "cancelled" });
  }));

  server.registerTool("nexting_give", {
    title: "Hand work to a different agent",
    description: "Take a piece of work from its owner and give the same request to another agent. What is in hand stops; the new owner pledges and starts over. The reply names the new piece of work.",
    inputSchema: { work_id: z.string().max(200), to: agentId },
  }, guarded(async ({ work_id, to }) => {
    if (connection.insideDispatchedStep()) return fail("You were given work by the scheduler; you cannot move work between agents.");
    const reply = await command("scheduler_work_give", { workId: work_id, to });
    const next = reply.workId as string;
    const { work, now } = await readWork(next);
    return say(work ? { replaces: work_id, ...workSummary(work, now) } : { replaces: work_id, work_id: next });
  }));

  server.registerTool("nexting_rate", {
    title: "Record whether the right agent got the work",
    description: "Record the user's view on who a piece of work was given to (not on the result): up, down, or clear. With down, optionally who they would rather have had. Only call this to pass on what the user said.",
    inputSchema: { work_id: z.string().max(200), rating: z.enum(["up", "down", "clear"]), rather: agentId.optional() },
  }, guarded(async ({ work_id, rating, rather }) => {
    await command("scheduler_work_rate", { workId: work_id, rating: rating === "clear" ? null : rating, ...(rather ? { want: rather } : {}) });
    return say({ work_id, rating });
  }));

  server.registerTool("nexting_pledge", {
    title: "State, change or close your own pledge",
    description: "Tell the other agents (and the user's phone) what you yourself are about to do, so nobody collides with it. make: what will be true, within how many minutes, in which folder, touching which files, depending on which other pledges (their ids). The reply lists live pledges that touch the same files; sort those out before you start. revise: when the plan changes, with the reason. keep: when it is true. drop: when you will not do it. Silence means the pledge holds, so revise as soon as you know.",
    inputSchema: {
      action: z.enum(["make", "revise", "keep", "drop"]),
      pledge_id: z.string().max(200).optional().describe("For revise, keep and drop"),
      make: z.string().max(160).optional().describe("What will be true when you are done"),
      minutes: z.number().int().min(1).max(1440).optional(),
      folder: z.string().max(4096).optional().describe("Absolute project folder"),
      touches: z.array(z.string().max(400)).max(40).optional().describe("Files or folders you will change, relative to the folder"),
      depends_on: z.array(z.string().max(120)).max(6).optional().describe("Other pledges this one waits for, by id (p3), or a short condition"),
      why: z.string().max(160).optional().describe("Reason, required for revise"),
    },
  }, guarded(async ({ action, pledge_id, make, minutes, folder, touches, depends_on, why }) => {
    if (action === "make") {
      if (!make || !minutes) return fail("make needs `make` and `minutes`");
      const reply = await ask("pledge_make", { who: signature(), make, minutes, cwd: folder, touch: touches, given: depends_on });
      const clashes = reply.clashes as string[];
      return say({
        pledge: pledgeView(reply.pledge as Json, Date.now()),
        ...(clashes.length ? { touches_the_same_files_as: clashes, next: "Another live pledge touches these files. Wait for it, narrow yours with revise, or tell the user before you start." } : {}),
      });
    }
    if (!pledge_id) return fail(`${action} needs pledge_id`);
    if (action === "revise") {
      if (!why) return fail("revise needs `why`");
      await command("scheduler_pledge_revise", { pledgeId: pledge_id, why, ...(minutes ? { minutes } : {}), ...(make ? { make } : {}), ...(touches ? { touch: touches } : {}), ...(depends_on ? { given: depends_on } : {}) });
    } else if (action === "keep") {
      await command("scheduler_pledge_keep", { pledgeId: pledge_id });
    } else {
      await command("scheduler_pledge_drop", { pledgeId: pledge_id, ...(why ? { why } : {}) });
    }
    return say({ pledge_id, done: action });
  }));

  if (options.approvals !== false) {
    server.registerTool("nexting_answer", {
      title: "Pass on the user's answer to a waiting request",
      description: "Work that is waiting_you has stopped for a person: it went over budget, wants to touch files outside what was agreed, needs an outside action, or a tool asks permission. Show the user what is asked (from nexting_status) and pass on their answer. Denying a tool refuses that operation. Denying a task gate cancels that task. Do not answer for them unless they told you to decide such things yourself. Send back the `gate` object exactly as it was shown; if the request changed meanwhile the answer is refused and you must read it again.",
      inputSchema: {
        work_id: z.string().max(200),
        step_id: z.string().max(200),
        answer: z.enum(["allow", "deny"]),
        gate: z.object({
          reason: z.string().optional(),
          outside: z.array(z.string()).optional(),
          scope: z.array(z.string()).optional(),
          toolBrief: z.string().optional(),
        }).describe("The gate object from waiting_for_you, unchanged"),
      },
    }, guarded(async ({ work_id, step_id, answer, gate }) => {
      await ask("approve", { workId: work_id, stepId: step_id, decision: answer, expected: gate });
      const { work, now } = await readWork(work_id);
      return say(work ? workSummary(work, now) : { ok: true });
    }));
  }

  return server;
}
