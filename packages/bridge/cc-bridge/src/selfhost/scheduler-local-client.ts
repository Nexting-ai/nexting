import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// The client side of the scheduler's local door. It depends on nothing but
// Node, so a small program (an MCP server, a CLI) can bundle it alone.
// The wire format is described in scheduler-local.ts.

export const SCHEDULER_LOCAL_VERSION = 1;


export type SchedulerEndpoint = {
  version: number;
  pid: number;
  socket: string;
  token: string;
  owner: "bridge" | "local";
  startedAt: number;
};

export type SchedulerLocalReply = { id?: string; ok: boolean; error?: string } & Record<string, unknown>;

export function defaultSchedulerHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.NEXTING_SCHEDULER_HOME?.trim() || path.join(os.homedir(), ".nexting-harness");
}

/** Where a client finds the running scheduler. `off` disables the local door. */
export function schedulerEndpointPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.NEXTING_SCHEDULER_ENDPOINT?.trim();
  if (explicit === "off") return null;
  return explicit || path.join(defaultSchedulerHome(env), "scheduler-endpoint.json");
}

export function readSchedulerEndpoint(file: string): SchedulerEndpoint | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SchedulerEndpoint>;
    if (value.version !== SCHEDULER_LOCAL_VERSION || typeof value.pid !== "number" || typeof value.socket !== "string"
      || typeof value.token !== "string" || value.token.length < 32 || (value.owner !== "bridge" && value.owner !== "local")) {
      return null;
    }
    return value as SchedulerEndpoint;
  } catch {
    return null;
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class SchedulerLocalClient {
  private buffered = "";
  private nextId = 0;
  private readonly pending = new Map<string, { resolve: (reply: SchedulerLocalReply) => void; reject: (error: Error) => void }>();
  private closedError: Error | null = null;

  private constructor(private readonly socket: net.Socket, readonly owner: SchedulerEndpoint["owner"]) {
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", () => {});
    socket.on("close", () => this.fail(new Error("scheduler_connection_closed")));
  }

  static async connect(endpoint: SchedulerEndpoint, client = "client", timeoutMs = 5_000): Promise<SchedulerLocalClient> {
    const socket = net.createConnection(endpoint.socket);
    socket.setEncoding("utf8");
    return new Promise((resolve, reject) => {
      let buffered = "";
      const timer = setTimeout(() => finish(new Error("scheduler_connect_timeout")), timeoutMs);
      const finish = (error: Error | null, owner?: SchedulerEndpoint["owner"]) => {
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        if (error) {
          socket.destroy();
          reject(error);
        } else {
          resolve(new SchedulerLocalClient(socket, owner!));
        }
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error("scheduler_hello_refused"));
      const onData = (chunk: string) => {
        buffered += chunk;
        const end = buffered.indexOf("\n");
        if (end < 0) return;
        try {
          const reply = JSON.parse(buffered.slice(0, end)) as SchedulerLocalReply;
          if (!reply.ok || reply.version !== SCHEDULER_LOCAL_VERSION) throw new Error("scheduler_hello_refused");
          finish(null, reply.owner === "bridge" ? "bridge" : "local");
        } catch (error) {
          finish(error instanceof Error ? error : new Error("scheduler_hello_refused"));
        }
      };
      socket.on("data", onData);
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.once("connect", () => socket.write(`${JSON.stringify({ op: "hello", token: endpoint.token, client })}\n`));
    });
  }

  private receive(chunk: string): void {
    this.buffered += chunk;
    for (;;) {
      const end = this.buffered.indexOf("\n");
      if (end < 0) return;
      const line = this.buffered.slice(0, end);
      this.buffered = this.buffered.slice(end + 1);
      if (!line.trim()) continue;
      try {
        const reply = JSON.parse(line) as SchedulerLocalReply;
        const waiting = typeof reply.id === "string" ? this.pending.get(reply.id) : undefined;
        if (waiting) {
          this.pending.delete(reply.id as string);
          waiting.resolve(reply);
        }
      } catch {
        this.socket.destroy();
        return;
      }
    }
  }

  private fail(error: Error): void {
    this.closedError ??= error;
    for (const waiting of this.pending.values()) waiting.reject(this.closedError);
    this.pending.clear();
  }

  get closed(): boolean { return this.closedError !== null; }

  request(op: string, fields: Record<string, unknown> = {}): Promise<SchedulerLocalReply> {
    if (this.closedError) return Promise.reject(this.closedError);
    if ((op === "dispatch" || op === "dispatch_for_review") && fields.requestId === undefined) fields = { ...fields, requestId: randomUUID() };
    const id = `r${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(`${JSON.stringify({ ...fields, op, id })}\n`);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Connect to the scheduler the endpoint file names, if one is running. */
export async function connectRunningScheduler(endpointFile: string, client?: string): Promise<SchedulerLocalClient | null> {
  const endpoint = readSchedulerEndpoint(endpointFile);
  if (!endpoint || !processAlive(endpoint.pid)) return null;
  try {
    return await SchedulerLocalClient.connect(endpoint, client);
  } catch {
    return null;
  }
}
