import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isWorkBudget, ENGINE_NAME, isSchedulerEngine, SCHEDULER_ENGINES, type SchedulerEngineId } from "../scheduler/index.js";
import { CLI_FOR_ENGINE } from "../scheduler-runners/cli-runner.js";
import { resolveCli } from "../cli-paths.js";
import {
  processAlive, readSchedulerEndpoint, SCHEDULER_LOCAL_VERSION, type SchedulerEndpoint, type SchedulerLocalReply,
} from "./scheduler-local-client.js";
import { parseSchedulerInboundPayload, type SchedulerSnapshot } from "./scheduler-protocol.js";
import type { SchedulerGateExpectation, SchedulerRuntime } from "./scheduler-runtime.js";

// The local door into the scheduler: a socket only this user can reach, for
// programs on the same computer (the MCP server an agent starts, a CLI). It
// carries the same commands as the paired phone channel and answers with the
// same snapshot, so both doors always show one state.
//
// Wire format: one JSON object per line in each direction. The first line a
// client sends must be `hello` with the token from the endpoint file; every
// later request carries an `id` that the reply repeats.

const MAX_LINE_BYTES = 1_048_576;
const MAX_CLIENTS = 32;
const MAX_WAIT_MS = 120_000;





function privateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error("scheduler_local_requires_private_directory");
  }
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(directory, 0o700);
}

function socketAddress(endpointFile: string): string {
  const name = `s-${process.pid}-${randomBytes(4).toString("hex")}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\nexting-scheduler-${name}`;
  // Unix socket paths are limited to about 100 bytes; fall back to a private
  // directory under the temp root when the home path is too long.
  const preferred = path.join(path.dirname(endpointFile), "run");
  const directory = Buffer.byteLength(path.join(preferred, `${name}.sock`)) <= 100
    ? preferred
    : path.join(os.tmpdir(), `nexting-${process.getuid?.() ?? "user"}`);
  privateDirectory(directory);
  return path.join(directory, `${name}.sock`);
}



function writeEndpoint(file: string, endpoint: SchedulerEndpoint): void {
  privateDirectory(path.dirname(file));
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(endpoint)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const withoutClock = (snapshot: SchedulerSnapshot) => ({ ...snapshot, now: 0 });

/** A short fingerprint of what a client would see: the whole board, or one piece of work. */
export function schedulerStamp(snapshot: SchedulerSnapshot, workId?: string): string {
  const subject = workId === undefined
    ? withoutClock(snapshot)
    : { work: snapshot.works.find(work => work.id === workId) ?? null, pledges: snapshot.pledges.filter(pledge => pledge.workId === workId) };
  return createHash("sha256").update(JSON.stringify(subject)).digest("hex").slice(0, 24);
}

function normalizedGate(gate: SchedulerGateExpectation): string {
  return JSON.stringify({
    budget: gate.budget === undefined ? null : [gate.budget?.used, gate.budget?.current, gate.budget?.proposed],
    reason: gate.reason ?? null,
    outside: [...(gate.outside ?? [])],
    scope: [...(gate.scope ?? [])],
    toolBrief: gate.toolBrief ?? null,
  });
}

export type SchedulerAgentFact = { id: SchedulerEngineId; name: string; installed: boolean };

/** Which agent programs this computer has, found the same way a step would start them. */
export function schedulerAgentInstalled(id: SchedulerEngineId): boolean {
  try { resolveCli(CLI_FOR_ENGINE[id]); return true; } catch { return false; }
}

export function installedSchedulerAgents(): SchedulerAgentFact[] {
  return SCHEDULER_ENGINES.map(id => ({ id, name: ENGINE_NAME[id], installed: schedulerAgentInstalled(id) }));
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const stringList = (value: unknown, max: number): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, max) : undefined;

export type SchedulerLocalOptions = {
  endpointFile: string;
  owner: SchedulerEndpoint["owner"];
  now?: () => number;
  agents?: () => SchedulerAgentFact[];
};

export function serveSchedulerLocal(runtime: SchedulerRuntime, options: SchedulerLocalOptions) {
  const now = options.now ?? Date.now;
  const token = randomBytes(32).toString("hex");
  const address = socketAddress(options.endpointFile);
  const clients = new Set<net.Socket>();
  const waiters = new Set<() => void>();
  let retired = false;
  let closed = false;
  let requestCounter = 0;

  const unsubscribe = runtime.onChange(() => {
    for (const wake of [...waiters]) wake();
  });

  async function handle(request: Record<string, unknown>, signal: AbortSignal): Promise<SchedulerLocalReply> {
    const op = request.op;
    if (op === "snapshot") {
      if (request.verifyAccounts === true) await runtime.tide.verifyAccounts();
      const snapshot = runtime.buildSnapshot({ localDetails: true });
      return { ok: true, snapshot, stamp: schedulerStamp(snapshot, text(request.workId, 200)) };
    }
    if (op === "agents") {
      const agents = (options.agents ?? installedSchedulerAgents)();
      if (request.followUsage === true) runtime.watchUsage(agents.filter(a => a.installed).map(a => a.id));
      return { ok: true, agents: request.readiness === true ? agents.map(agent => {
        // Pi's standalone CLI can be available without the pi-acp adapter.
        const directRoute = runtime.directRoute(agent.id);
        return { ...agent, ...(agent.installed ? { routeReady: runtime.routeReady(agent.id) } : {}),
          ...(directRoute === "pi_loopback" ? { directRoute } : {}) };
      }) : agents };
    }
    if (op === "refresh_due") {
      const engines = request.engines;
      if (!Array.isArray(engines) || !engines.length || engines.length > SCHEDULER_ENGINES.length ||
          !engines.every((id): id is SchedulerEngineId => typeof id === "string" && isSchedulerEngine(id))) {
        return { ok: false, error: "invalid_engines" };
      }
      // Automatic reads share the kernel's cooldowns and pending polls. Never clear backoff.
      await Promise.all([...new Set(engines)].filter(id => !runtime.kernel.prefs.off.includes(id))
        .map(engine => runtime.tide.refresh(engine)));
      runtime.kernel.tick();
      return { ok: true };
    }
    if (op === "wait") {
      const workId = text(request.workId, 200);
      const since = text(request.stamp, 64);
      const limit = Math.min(MAX_WAIT_MS, Math.max(0, Number(request.timeoutMs) || 0));
      const deadline = now() + limit;
      for (;;) {
        const snapshot = runtime.buildSnapshot({ localDetails: true });
        const stamp = schedulerStamp(snapshot, workId);
        const remaining = deadline - now();
        if (stamp !== since || remaining <= 0 || signal.aborted || closed) {
          return { ok: true, snapshot, stamp, changed: stamp !== since };
        }
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            waiters.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(remaining, 5_000));
          waiters.add(done);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }
    if (retired) return { ok: false, error: "scheduler_moved" };
    if (op === "dispatch" || op === "dispatch_for_review" || op === "dispatch_named") {
      const named = op === "dispatch_named";
      if (named) {
        if (!Array.isArray(request.prefer) || request.prefer.length !== 1 || !isSchedulerEngine(request.prefer[0])) {
          return { ok: false, error: "one_owner_required" };
        }
        if ([request.direct, request.reviewPlanFirst].some(flag => flag !== undefined && typeof flag !== "boolean")) {
          return { ok: false, error: "invalid_dispatch_flags" };
        }
      } else if (request.direct !== undefined || request.strictOwner !== undefined) {
        return { ok: false, error: "named_dispatch_required" };
      }
      const task = text(request.text, 20_000);
      if (!task) return { ok: false, error: "text_required" };
      const prefer = stringList(request.prefer, 16)?.filter(isSchedulerEngine) as SchedulerEngineId[] | undefined;
      if (request.budget !== undefined && !isWorkBudget(request.budget)) return { ok: false, error: "invalid_budget" };
      const budget = request.budget as number | undefined;
      const decidedBy = text(request.decidedBy, 40);
      try {
        await runtime.prepareDispatch();
        const work = await runtime.kernel.create(task, text(request.cwd, 4096), prefer?.length ? prefer : undefined, {
          ...(named ? { strictOwner: true as const } : {}),
          ...(named && request.direct === true ? { direct: true as const } : {}),
          ...(op === "dispatch_for_review" || (named && request.reviewPlanFirst === true) ? { reviewPlanFirst: true } : {}),
          ...(budget !== undefined ? { budget } : {}),
          ...(decidedBy && prefer?.length ? { decidedBy } : {}),
        });
        return { ok: true, workId: work.id };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "work_create_failed" };
      }
    }
    if (op === "pledge_make") {
      const result = runtime.kernel.makePledge({
        who: String(request.who ?? ""),
        make: String(request.make ?? ""),
        minutes: Number(request.minutes),
        cwd: typeof request.cwd === "string" ? request.cwd : "",
        touch: request.touch,
        given: request.given,
      });
      return "error" in result ? { ok: false, error: result.error } : { ok: true, pledge: result.pledge, clashes: result.clashes };
    }
    if (op === "approve") {
      const workId = text(request.workId, 200);
      const stepId = text(request.stepId, 200);
      const expected = (request.expected && typeof request.expected === "object" ? request.expected : {}) as SchedulerGateExpectation;
      if (!workId || !stepId) return { ok: false, error: "work_and_step_required" };
      const result = await runtime.executeCommand(
        {
          type: "scheduler_work_approve", requestId: `local-${++requestCounter}`, workId, stepId, expectedRevision: 0,
          ...(request.decision === "deny" ? { decision: "deny" as const } : {}),
        },
        // The approver repeats the gate it was shown; anything that moved since is refused.
        (_command, live) => normalizedGate(expected) === normalizedGate(live),
      );
      return { ...result };
    }
    if (op === "command") {
      const command = request.command;
      if (!command || typeof command !== "object" || Array.isArray(command)) return { ok: false, error: "command_required" };
      let parsed;
      try {
        parsed = parseSchedulerInboundPayload({ ...command, requestId: `local-${++requestCounter}` });
      } catch {
        return { ok: false, error: "command_rejected" };
      }
      if (parsed.type === "scheduler_work_approve") return { ok: false, error: "use_approve" };
      const result = await runtime.executeCommand(parsed, () => false);
      return { ...result };
    }
    return { ok: false, error: "unknown_op" };
  }

  const server = net.createServer(socket => {
    if (closed || clients.size >= MAX_CLIENTS) {
      socket.destroy();
      return;
    }
    let greeted = false;
    let buffered = "";
    const lifetime = new AbortController();
    const greetingTimer = setTimeout(() => { if (!greeted) socket.destroy(); }, 5_000);
    greetingTimer.unref();
    const reply = (value: SchedulerLocalReply): void => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
    };
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(greetingTimer);
      lifetime.abort();
      clients.delete(socket);
    });
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      for (;;) {
        const end = buffered.indexOf("\n");
        if (end < 0) break;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        if (!line.trim()) continue;
        let request: Record<string, unknown>;
        try {
          const value: unknown = JSON.parse(line);
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not_an_object");
          request = value as Record<string, unknown>;
        } catch {
          socket.destroy();
          return;
        }
        if (!greeted) {
          if (request.op !== "hello" || !sameToken(request.token, token)) {
            socket.destroy();
            return;
          }
          greeted = true;
          clearTimeout(greetingTimer);
          clients.add(socket);
          reply({ ok: true, version: SCHEDULER_LOCAL_VERSION, owner: options.owner, pid: process.pid });
          continue;
        }
        const id = text(request.id, 64);
        void handle(request, lifetime.signal).then(
          result => reply({ ...result, ...(id ? { id } : {}) }),
          () => reply({ ok: false, error: "internal_error", ...(id ? { id } : {}) }),
        );
      }
    });
  });
  server.on("error", () => {});

  const listening = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      try {
        if (process.platform !== "win32") fs.chmodSync(address, 0o600);
        writeEndpoint(options.endpointFile, {
          version: SCHEDULER_LOCAL_VERSION, pid: process.pid, socket: address, token, owner: options.owner, startedAt: now(),
        });
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  listening.catch(() => {});

  return {
    listening,
    address,
    hasClients: (): boolean => clients.size > 0,
    /** Whether the endpoint file still names this process; another owner may have taken over. */
    isCurrent(): boolean {
      const current = readSchedulerEndpoint(options.endpointFile);
      return current?.pid === process.pid && current.socket === address;
    },
    /** Stop taking new work here; reads and waits keep answering until close. */
    retire(): void { retired = true; },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      unsubscribe();
      for (const wake of [...waiters]) wake();
      for (const socket of clients) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      try {
        const current = readSchedulerEndpoint(options.endpointFile);
        if (current?.pid === process.pid && current.socket === address) fs.rmSync(options.endpointFile, { force: true });
      } catch {
        // The endpoint file is advisory; a stale one is detected by its dead process.
      }
      if (process.platform !== "win32") fs.rmSync(address, { force: true });
    },
  };
}

export type SchedulerLocalServer = ReturnType<typeof serveSchedulerLocal>;

export * from "./scheduler-local-client.js";
