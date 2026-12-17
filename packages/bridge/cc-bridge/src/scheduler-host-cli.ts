#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SELF_HOSTED_STATE_ENV } from "./bridge-profile.js";
import {
  defaultSchedulerHome, processAlive, readSchedulerEndpoint, schedulerEndpointPath,
} from "./selfhost/scheduler-local-client.js";
import type { SchedulerLocalServer } from "./selfhost/scheduler-local.js";
import type { SchedulerRuntime, SchedulerRuntimeOptions } from "./selfhost/scheduler-runtime.js";

// The scheduler on its own, for a computer with no paired phone: one process
// per user that owns the ledger and answers on the local door. An agent's MCP
// server starts it on demand; it leaves by itself once nothing is in hand and
// nobody is connected.

export const SCHEDULER_HOST_ALREADY_RUNNING_EXIT_CODE = 3;
const ACTIVE_WORK = new Set(["planning", "planned", "running", "queued", "waiting_you"]);

export type SchedulerHostOptions = {
  home?: string;
  endpointFile?: string;
  idleExitMs?: number;
  tickMs?: number;
  runtime?: SchedulerRuntimeOptions;
  now?: () => number;
};

function claimOwnership(lockFile: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(fs.readFileSync(lockFile, "utf8").trim());
      if (holder !== process.pid && processAlive(holder)) return false;
      fs.rmSync(lockFile, { force: true });
    }
  }
  return false;
}

/**
 * Point every state path at the scheduler's own folder before any runtime module loads. Without this
 * the shared bridge code falls back to the folder of an installed Nexting product and would read its
 * settings; the standalone host must never touch that product's state, sockets or credentials.
 */
export function isolateSchedulerHostEnvironment(root: string, env: NodeJS.ProcessEnv = process.env): void {
  env[SELF_HOSTED_STATE_ENV] = root;
  env.NEXTING_CODEX_HOME = path.join(root, "codex-home");
  for (const name of ["NEXTING_CC_TOKEN", "NEXTING_CODEX_TOKEN", "NEXTING_CURSOR_TOKEN", "NEXTING_GROK_TOKEN",
    "NEXTING_KIMI_TOKEN", "NEXTING_OPENCODE_TOKEN", "NEXTING_DSH_TOKEN", "NEXTING_PI_TOKEN",
    "NEXTING_SECRETS_FD", "NEXTING_ACCOUNT_DEVICE_ID", "NEXTING_BRIDGE_DISTRIBUTION", "NEXTING_LINK_TASK_ID",
    "NEXTING_CODEX_APP_SERVER_SOCKET", "CODEX_APP_SERVER_CONTROL_SOCKET"]) delete env[name];
}

export async function startSchedulerHost(options: SchedulerHostOptions = {}) {
  const now = options.now ?? Date.now;
  const home = options.home ?? defaultSchedulerHome();
  const endpointFile = options.endpointFile ?? schedulerEndpointPath();
  if (!endpointFile) throw new Error("scheduler_local_disabled");
  const root = path.join(home, "scheduler");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });

  // A paired bridge already serves this user: clients should go there.
  const existing = readSchedulerEndpoint(endpointFile);
  if (existing && existing.pid !== process.pid && processAlive(existing.pid)) return null;

  const lockFile = path.join(root, "owner.lock");
  if (!claimOwnership(lockFile)) return null;

  let server: SchedulerLocalServer | undefined;
  let runtime: SchedulerRuntime;
  try {
    // Loaded here, after the caller has set the environment these modules read.
    const [{ createSchedulerRuntime }, { serveSchedulerLocal }, { ByokStore }] = await Promise.all([
      import("./selfhost/scheduler-runtime.js"), import("./selfhost/scheduler-local.js"), import("./scheduler/index.js"),
    ]);
    runtime = createSchedulerRuntime(root, { schedulerInbox: true, ...(options.runtime ?? { byok: new ByokStore(), planningMode: "v2" }) }, {
      canAskForTools: () => server?.hasClients() ?? false,
    });
    server = serveSchedulerLocal(runtime, { endpointFile, owner: "local", now });
    await server.listening;
  } catch (error) {
    fs.rmSync(lockFile, { force: true });
    throw error;
  }

  const idleExitMs = options.idleExitMs ?? 10 * 60_000;
  let idleSince = now();
  let stopping: Promise<void> | undefined;
  let resolveStopped!: () => void;
  const stopped = new Promise<void>(resolve => { resolveStopped = resolve; });

  const busy = (): boolean =>
    server!.hasClients() || [...runtime.kernel.works.values()].some(work => ACTIVE_WORK.has(work.status));

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearInterval(timer);
      try {
        await server!.close();
        await runtime.stop();
      } finally {
        fs.rmSync(lockFile, { force: true });
        resolveStopped();
      }
    })();
    return stopping;
  };

  const timer = setInterval(() => {
    runtime.kernel.tick();
    // Another owner (a paired bridge) took the endpoint: finish what is in hand, take nothing new.
    if (!server!.isCurrent()) server!.retire();
    if (busy()) {
      idleSince = now();
    } else if (now() - idleSince >= idleExitMs || !server!.isCurrent()) {
      void stop().catch(() => {});
    }
  }, options.tickMs ?? 15_000);

  return { runtime, server, stop, stopped, root };
}

export async function schedulerHostMain(): Promise<void> {
  isolateSchedulerHostEnvironment(path.join(defaultSchedulerHome(), "scheduler"));
  const host = await startSchedulerHost();
  if (!host) {
    process.exitCode = SCHEDULER_HOST_ALREADY_RUNNING_EXIT_CODE;
    return;
  }
  const leave = () => { void host.stop().catch(() => { process.exitCode = 1; }); };
  process.once("SIGINT", leave);
  process.once("SIGTERM", leave);
  await host.stopped;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  schedulerHostMain().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
