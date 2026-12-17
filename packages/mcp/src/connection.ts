import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultSchedulerHome, connectRunningScheduler, readSchedulerEndpoint, schedulerEndpointPath, type SchedulerLocalClient, type SchedulerLocalReply,
} from "../../bridge/cc-bridge/src/selfhost/scheduler-local-client.js";

// Finds the scheduler on this computer, or starts one. A paired bridge is used
// when it is running (so the phone shows the same work); otherwise a small
// host process is started and leaves by itself once nothing is in hand.

export type SchedulerConnectionOptions = {
  originSessionKey?: string;
  sharedProcess?: boolean;
  endpointFile?: string | null;
  /** Path of the scheduler host program; null never starts one (tests, or a host managed elsewhere). */
  hostProgram?: string | null;
  clientName?: string;
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
};

export class SchedulerUnavailableError extends Error {}

function bundledHostProgram(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.NEXTING_SCHEDULER_HOST?.trim();
  if (explicit) return explicit;
  const beside = path.join(path.dirname(fileURLToPath(import.meta.url)), "nexting-scheduler-host.mjs");
  return fs.existsSync(beside) ? beside : null;
}

function parentOf(pid: number): number | null {
  if (process.platform === "win32") return null;
  try {
    const parent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).trim());
    return Number.isInteger(parent) && parent > 1 ? parent : null;
  } catch {
    return null;
  }
}

export class SchedulerConnection {
  private client: SchedulerLocalClient | null = null;
  private connecting: Promise<SchedulerLocalClient> | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly endpointFile: string | null;
  private readonly hostProgram: string | null;

  constructor(private readonly options: SchedulerConnectionOptions = {}) {
    this.options = { ...options };
    this.env = { ...(options.env ?? process.env) };
    this.endpointFile = options.endpointFile === undefined ? schedulerEndpointPath(this.env) : options.endpointFile;
    this.hostProgram = options.hostProgram === undefined ? bundledHostProgram(this.env) : options.hostProgram;
  }

  get sharedProcess(): boolean {
    return this.options.sharedProcess === true || this.env.NEXTING_MCP_SHARED_PROCESS === "1";
  }

  originSessionKey(): string {
    const key = this.options.originSessionKey?.trim() || this.env.NEXTING_ORIGIN_SESSION_KEY?.trim();
    if (this.sharedProcess) throw Error("origin_session_required");
    if (key) return key;
    const thread = this.env.CODEX_THREAD_ID?.trim();
    const session = this.env.CLAUDE_SESSION_ID?.trim();
    const id = thread || session;
    if (!id) throw Error("origin_session_required");
    const namespace = [thread ? "codex" : "claude"];
    const digest = createHash("sha256").update(JSON.stringify([...namespace, id])).digest("hex");
    const dir = path.join(defaultSchedulerHome(this.env), "conversation-bindings");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, digest);
    if (!fs.existsSync(file)) {
      const temp = path.join(dir, randomUUID());
      fs.writeFileSync(temp, randomUUID(), { mode: 0o600, flag: "wx" });
      try { fs.linkSync(temp, file); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
      finally { fs.unlinkSync(temp); }
    }
    const origin = fs.readFileSync(file, "utf8");
    if (!/^[a-f0-9-]{36}$/.test(origin)) throw Error("invalid_origin_binding");
    return origin;
  }

  /** `bridge` when the paired computer bridge answers (phone sees the same work), `local` for the standalone host. */
  get owner(): "bridge" | "local" | null { return this.client && !this.client.closed ? this.client.owner : null; }

  /**
   * Whether this program runs inside a step the scheduler started. Such an agent does the work it was given;
   * it does not hand it on. Told by the mark the scheduler puts in the environment and, where the agent
   * program does not pass its environment on, by the scheduler being one of this process's ancestors.
   */
  insideDispatchedStep(): boolean {
    if (this.env.NEXTING_SCHEDULER_STEP === "1") return true;
    const scheduler = this.endpointFile ? readSchedulerEndpoint(this.endpointFile)?.pid : undefined;
    if (!scheduler) return false;
    let pid: number | null = process.ppid;
    for (let depth = 0; pid && depth < 16; depth++) {
      if (pid === scheduler) return true;
      pid = parentOf(pid);
    }
    return false;
  }

  private async open(): Promise<SchedulerLocalClient> {
    if (!this.endpointFile) throw new SchedulerUnavailableError("The local scheduler door is turned off (NEXTING_SCHEDULER_ENDPOINT=off).");
    const running = await connectRunningScheduler(this.endpointFile, this.options.clientName);
    if (running) return running;
    if (!this.hostProgram) {
      throw new SchedulerUnavailableError("No scheduler is running on this computer and no scheduler host program was found to start one.");
    }
    const child = spawn(process.execPath, [this.hostProgram], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...this.env, ...(this.options.endpointFile ? { NEXTING_SCHEDULER_ENDPOINT: this.options.endpointFile } : {}) },
    });
    child.on("error", () => {});
    child.unref();
    const deadline = Date.now() + (this.options.startTimeoutMs ?? 15_000);
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 150));
      const started = await connectRunningScheduler(this.endpointFile, this.options.clientName);
      if (started) return started;
      if (Date.now() > deadline) throw new SchedulerUnavailableError("The scheduler host did not start in time.");
    }
  }

  private async connected(): Promise<SchedulerLocalClient> {
    if (this.client && !this.client.closed) return this.client;
    this.connecting ??= this.open().then(
      client => { this.client = client; this.connecting = null; return client; },
      error => { this.connecting = null; throw error; },
    );
    return this.connecting;
  }

  /** One request; if the scheduler moved to another owner or its connection dropped, find it again and repeat once. */
  async request(op: string, fields: Record<string, unknown> = {}): Promise<SchedulerLocalReply> {
    for (let attempt = 0; ; attempt++) {
      const client = await this.connected();
      try {
        const reply = await client.request(op, fields);
        if (reply.error !== "scheduler_moved" || attempt > 0) return reply;
      } catch (error) {
        if (attempt > 0) throw new SchedulerUnavailableError(error instanceof Error ? error.message : "scheduler_connection_closed");
      }
      client.close();
      this.client = null;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  close(): void {
    this.client?.close();
    this.client = null;
  }
}
