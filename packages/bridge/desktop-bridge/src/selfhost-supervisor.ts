import type { ChildProcess } from "node:child_process";
import { restartDelayMs } from "./restart-backoff.js";

export const SELF_HOSTED_ENGINES = ["cc", "codex", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
export const SCHEDULER_CHANNEL = "scheduler" as const;
export const SELF_HOSTED_CHANNELS = [...SELF_HOSTED_ENGINES, SCHEDULER_CHANNEL] as const;
export const CHILD_SHUTDOWN_UNCONFIRMED_EXIT_CODE = 75;
export type SelfHostedEngine = typeof SELF_HOSTED_ENGINES[number];
export type SelfHostedChannel = typeof SELF_HOSTED_CHANNELS[number];
export type GuardianState = "starting" | "process_running" | "backoff" | "blocked" | "stopped";
export type GuardianEvent = { engine: SelfHostedChannel; state: GuardianState; failures: number; delayMs?: number };
export type GuardianChild = Pick<ChildProcess, "once" | "kill" | "pid" | "exitCode" | "signalCode">;
type Slot = {
  state: GuardianState;
  failures: number;
  child?: GuardianChild;
  generation: number;
  timer?: unknown;
  exited?: Promise<void>;
  unconfirmedShutdown?: boolean;
};
export type SelfHostedSupervisorOptions = {
  engines: readonly SelfHostedChannel[];
  spawnChild: (engine: SelfHostedChannel) => GuardianChild;
  releaseLock: () => Promise<void>;
  onState?: (event: GuardianEvent) => void;
  onExhausted?: () => void;
  maxRestarts?: number;
  stableWindowMs?: number;
  stopTimeoutMs?: number;
  killTimeoutMs?: number;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

/** Foreground child ownership only. Never probes or restarts a living bridge
 * for a network fault: native runtime reconnect remains the single owner. */
export class SelfHostedSupervisor {
  private readonly slots = new Map<SelfHostedChannel, Slot>();
  private running = false;
  private started = false;
  private stopping?: Promise<void>;
  private readonly maxRestarts: number;
  constructor(private readonly options: SelfHostedSupervisorOptions) {
    this.maxRestarts = options.maxRestarts ?? 5;
    if (!Number.isInteger(this.maxRestarts) || this.maxRestarts < 0 || this.maxRestarts > 20 ||
        !options.engines.length || new Set(options.engines).size !== options.engines.length ||
        options.engines.some(engine => !SELF_HOSTED_CHANNELS.includes(engine))) throw new Error("selfhost_supervisor_options_invalid");
    for (const engine of options.engines) this.slots.set(engine, { state: "stopped", failures: 0, generation: 0 });
  }
  private timer(fn: () => void, ms: number): unknown { return this.options.setTimer ? this.options.setTimer(fn, ms) : setTimeout(fn, ms); }
  private clear(handle: unknown): void { if (this.options.clearTimer) this.options.clearTimer(handle); else clearTimeout(handle as NodeJS.Timeout); }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private publish(engine: SelfHostedChannel, state: GuardianState, delayMs?: number): void {
    const slot = this.slots.get(engine)!; slot.state = state;
    try { this.options.onState?.({ engine, state, failures: slot.failures, ...(delayMs === undefined ? {} : { delayMs }) }); }
    catch { /* Observation cannot change child ownership. */ }
  }
  snapshot(): GuardianEvent[] { return [...this.slots].map(([engine, slot]) => ({ engine, state: slot.state, failures: slot.failures })); }
  start(): void {
    if (this.started || this.stopping) throw new Error("selfhost_supervisor_already_started");
    this.started = this.running = true;
    for (const engine of this.slots.keys()) this.launch(engine);
  }
  private launch(engine: SelfHostedChannel): void {
    const slot = this.slots.get(engine)!;
    if (!this.running || slot.child) return;
    slot.timer = undefined;
    const generation = ++slot.generation;
    let spawned = false;
    let startedAt = this.now();
    let settled = false;
    let resolveExit!: () => void;
    slot.exited = new Promise<void>(resolve => { resolveExit = resolve; });
    const finish = (): void => {
      if (settled) return;
      settled = true; resolveExit();
      if (slot.generation !== generation) return;
      const exitedChild = slot.child;
      slot.child = undefined;
      if (!this.running) { this.publish(engine, "stopped"); return; }
      // Never restart over an unconfirmed subtree: exit code 75 on any channel,
      // or ANY unsolicited exit of the scheduler channel before stop(), marks
      // shutdown unconfirmed, blocks restart, and retains lock ownership.
      if (exitedChild?.exitCode === CHILD_SHUTDOWN_UNCONFIRMED_EXIT_CODE || engine === SCHEDULER_CHANNEL) {
        slot.failures++;
        slot.unconfirmedShutdown = true;
        this.publish(engine, "blocked");
        if ([...this.slots.values()].every(value => value.state === "blocked")) this.options.onExhausted?.();
        return;
      }
      if (spawned && this.now() - startedAt >= (this.options.stableWindowMs ?? 60_000)) slot.failures = 0;
      slot.failures++;
      if (slot.failures > this.maxRestarts) {
        this.publish(engine, "blocked");
        if ([...this.slots.values()].every(value => value.state === "blocked")) this.options.onExhausted?.();
        return;
      }
      const jitter = Math.max(0, Math.min(1, this.options.random?.() ?? Math.random()));
      const delayMs = Math.round(Math.min(30_000, restartDelayMs(slot.failures)) * (0.8 + 0.2 * jitter));
      this.publish(engine, "backoff", delayMs);
      slot.timer = this.timer(() => {
        if (this.running && slot.generation === generation && !slot.child) this.launch(engine);
      }, delayMs);
    };
    this.publish(engine, "starting");
    try {
      const child = this.options.spawnChild(engine); slot.child = child;
      child.once("spawn", () => {
        if (settled || !this.running || slot.generation !== generation) return;
        spawned = true; startedAt = this.now(); this.publish(engine, "process_running");
      });
      child.once("error", () => { if (!spawned) finish(); });
      child.once("exit", finish);
      if (child.exitCode !== null || child.signalCode !== null) finish();
    } catch { finish(); }
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.running = false;
    this.stopping = (async () => {
      const stopping: Promise<void>[] = [];
      for (const [engine, slot] of this.slots) {
        if (slot.timer !== undefined) { this.clear(slot.timer); slot.timer = undefined; }
        if (slot.unconfirmedShutdown) {
          this.publish(engine, "stopped");
          stopping.push(Promise.reject(new Error("selfhost_child_shutdown_unconfirmed")));
          continue;
        }
        const child = slot.child;
        if (!child) { this.publish(engine, "stopped"); continue; }
        const exited = slot.exited!;
        stopping.push(new Promise<void>((resolve, reject) => {
          let complete = false; let escalatedToKill = false; let forceTimer: unknown; let deadline: unknown;
          const finish = (error?: Error): void => {
            if (complete) return; complete = true;
            if (forceTimer !== undefined) this.clear(forceTimer);
            if (deadline !== undefined) this.clear(deadline);
            error ? reject(error) : resolve();
          };
          void exited.then(() => {
            const unconfirmedExit =
              child.exitCode === CHILD_SHUTDOWN_UNCONFIRMED_EXIT_CODE ||
              (engine === SCHEDULER_CHANNEL && (escalatedToKill || child.signalCode !== null || child.exitCode !== 0));
            if (unconfirmedExit) {
              finish(new Error("selfhost_child_shutdown_unconfirmed"));
              return;
            }
            finish();
          });
          forceTimer = this.timer(() => {
            if (slot.child !== child) return;
            escalatedToKill = true;
            // Kill only the ChildProcess we own, never a process-group or a
            // rediscovered PID. Do not release ownership before confirmed exit.
            try { child.kill("SIGKILL"); } catch { /* exit/deadline decides */ }
            deadline = this.timer(() => finish(new Error("selfhost_child_shutdown_unconfirmed")), this.options.killTimeoutMs ?? 5000);
          }, this.options.stopTimeoutMs ?? 5000);
          try { child.kill("SIGTERM"); } catch { /* bounded escalation above */ }
        }));
      }
      const results = await Promise.allSettled(stopping);
      if (results.some(result => result.status === "rejected")) throw new Error("selfhost_child_shutdown_unconfirmed");
      await this.options.releaseLock();
    })();
    return this.stopping;
  }
}
