import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindGuardianParent } from "../src/selfhost-child.js";
import { guardianChildEnvironment, parseGuardianArguments, watchLauncher } from "../src/selfhost-cli.js";
import { restartDelayMs } from "../src/restart-backoff.js";
import { SelfHostedSupervisor, type GuardianChild, type GuardianEvent, type SelfHostedChannel } from "../src/selfhost-supervisor.js";

it("stops after losing an IPC launcher but leaves a foreground CLI running", () => {
  const host = Object.assign(new EventEmitter(),{connected:true, send:vi.fn()});
  const stop = vi.fn();
  watchLauncher(host as unknown as NodeJS.Process,stop);
  expect(stop).not.toHaveBeenCalled();
  host.emit("disconnect"); host.emit("disconnect");
  expect(stop).toHaveBeenCalledTimes(1);
  host.connected = false;
  watchLauncher(host as unknown as NodeJS.Process,stop);
  expect(stop).toHaveBeenCalledTimes(2);
  watchLauncher(new EventEmitter() as unknown as NodeJS.Process,stop);
  expect(stop).toHaveBeenCalledTimes(2);
});

class FakeChild extends EventEmitter {
  pid = 12345;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((_signal?: NodeJS.Signals | number) => true);
  spawn(): void { this.emit("spawn"); }
  exit(code = 1): void { this.exitCode = code; this.emit("exit", code, null); }
}
function fixture(engines: SelfHostedChannel[] = ["cc"], settings: Partial<ConstructorParameters<typeof SelfHostedSupervisor>[0]> = {}) {
  vi.useFakeTimers();
  const children = new Map<SelfHostedChannel, FakeChild[]>();
  const events: GuardianEvent[] = [];
  const releaseLock = vi.fn(async () => {});
  const exhausted = vi.fn();
  const spawnChild = vi.fn((engine: SelfHostedChannel): GuardianChild => {
    const child = new FakeChild();
    children.set(engine, [...(children.get(engine) ?? []), child]);
    return child;
  });
  const supervisor = new SelfHostedSupervisor({ engines, spawnChild, releaseLock, random: () => 1, onState: event => events.push(event), onExhausted: exhausted, ...settings });
  const child = (engine: SelfHostedChannel = "cc") => children.get(engine)!.at(-1)!;
  return { supervisor, children, events, releaseLock, exhausted, spawnChild, child };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("independent foreground guardian", () => {
  it("owns only the selected engines, never starts twice, and releases after every child exits", async () => {
    const f = fixture(["cc", "codex", "cursor", "grok"]);
    f.supervisor.start();
    expect(f.spawnChild.mock.calls.flat()).toEqual(["cc", "codex", "cursor", "grok"]);
    for (const engine of f.children.keys()) f.child(engine).spawn();
    expect(f.supervisor.snapshot().map(event => event.state)).toEqual(Array(4).fill("process_running"));
    expect(() => f.supervisor.start()).toThrow("already_started");
    const stopping = f.supervisor.stop();
    expect(f.supervisor.stop()).toBe(stopping);
    for (const engine of f.children.keys()) expect(f.child(engine).kill).toHaveBeenCalledWith("SIGTERM");
    f.child("cc").exit(0); f.child("codex").exit(0); f.child("cursor").exit(0);
    await Promise.resolve(); expect(f.releaseLock).not.toHaveBeenCalled();
    f.child("grok").exit(0); await stopping;
    expect(f.releaseLock).toHaveBeenCalledTimes(1);
    expect(f.supervisor.snapshot().every(event => event.state === "stopped")).toBe(true);
  });

  it("restarts only the crashed child after backoff and ignores stale exit events", async () => {
    const f = fixture(["cc", "grok"]); f.supervisor.start();
    const old = f.child(); old.spawn(); f.child("grok").spawn(); old.exit();
    expect(f.events.at(-1)).toMatchObject({ engine: "cc", state: "backoff", delayMs: 250 });
    await vi.advanceTimersByTimeAsync(249); expect(f.spawnChild).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); expect(f.spawnChild).toHaveBeenCalledTimes(3);
    f.child().spawn(); old.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.spawnChild).toHaveBeenCalledTimes(3);
    expect(f.child("grok").kill).not.toHaveBeenCalled();
    const stop = f.supervisor.stop(); f.child().exit(); f.child("grok").exit(); await stop;
  });

  it("bounds consecutive failures and requires explicit restart after exhaustion", async () => {
    const f = fixture(["cc"], { maxRestarts: 2 }); f.supervisor.start();
    f.child().spawn(); f.child().exit(); await vi.advanceTimersByTimeAsync(250);
    f.child().spawn(); f.child().exit(); await vi.advanceTimersByTimeAsync(500);
    f.child().spawn(); f.child().exit(); await vi.advanceTimersByTimeAsync(300_000);
    expect(f.spawnChild).toHaveBeenCalledTimes(3);
    expect(f.exhausted).toHaveBeenCalledTimes(1);
    expect(f.supervisor.snapshot()).toEqual([{ engine: "cc", state: "blocked", failures: 3 }]);
    await f.supervisor.stop(); expect(f.releaseLock).toHaveBeenCalledOnce();
  });

  it("resets the failure budget after sustained process uptime, not after spawn", async () => {
    const f = fixture(["cc"], { maxRestarts: 1 }); f.supervisor.start();
    f.child().spawn(); f.child().exit(); await vi.advanceTimersByTimeAsync(250);
    f.child().spawn(); await vi.advanceTimersByTimeAsync(60_000); f.child().exit();
    expect(f.events.at(-1)).toMatchObject({ state: "backoff", failures: 1, delayMs: 250 });
    await f.supervisor.stop(); await vi.advanceTimersByTimeAsync(30_000);
    expect(f.spawnChild).toHaveBeenCalledTimes(2);
  });

  it("bounds synchronous spawn failure and pre-spawn errors without overlapping ownership", async () => {
    const f = fixture(["cc"], { maxRestarts: 2 });
    f.spawnChild.mockImplementationOnce(() => { throw new Error("synthetic"); });
    f.supervisor.start(); await vi.advanceTimersByTimeAsync(250);
    const failed = f.child(); failed.emit("error", new Error("synthetic"));
    failed.emit("exit", -1, null); await vi.advanceTimersByTimeAsync(500);
    f.child().spawn();
    expect(f.spawnChild).toHaveBeenCalledTimes(3);
    const stop = f.supervisor.stop(); f.child().exit(); await stop;
  });

  it("escalates only its owned process and releases the lock after confirmed kill", async () => {
    const f = fixture(); f.supervisor.start(); f.child().spawn();
    const stop = f.supervisor.stop();
    await vi.advanceTimersByTimeAsync(4999); expect(f.child().kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1); expect(f.child().kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(f.releaseLock).not.toHaveBeenCalled(); f.child().exit(); await stop;
    expect(f.releaseLock).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });

  it("retains lock ownership if shutdown cannot be confirmed", async () => {
    const f = fixture(); f.supervisor.start(); f.child().spawn();
    const stopped = expect(f.supervisor.stop()).rejects.toThrow("shutdown_unconfirmed");
    await vi.advanceTimersByTimeAsync(10_000); await stopped;
    expect(f.releaseLock).not.toHaveBeenCalled();

    const fChildLinger = fixture(["scheduler"]);
    fChildLinger.supervisor.start();
    fChildLinger.child("scheduler").spawn();
    const stopLinger = fChildLinger.supervisor.stop();
    const lingerRejected = expect(stopLinger).rejects.toThrow("shutdown_unconfirmed");
    fChildLinger.child("scheduler").exit(75);
    await lingerRejected;
    expect(fChildLinger.releaseLock).not.toHaveBeenCalled();

    const fForcedKill = fixture(["scheduler"]);
    fForcedKill.supervisor.start();
    const schedChild = fForcedKill.child("scheduler");
    schedChild.spawn();
    const stopForced = fForcedKill.supervisor.stop();
    const forcedRejected = expect(stopForced).rejects.toThrow("shutdown_unconfirmed");
    await vi.advanceTimersByTimeAsync(5000);
    schedChild.exitCode = null;
    schedChild.signalCode = "SIGKILL";
    schedChild.emit("exit", null, "SIGKILL");
    await forcedRejected;
    expect(fForcedKill.releaseLock).not.toHaveBeenCalled();

    // Unsolicited scheduler crash BEFORE stop() never schedules a restart and still rejects stop() without releasing lock!
    const fEarlyCrash = fixture(["cc", "scheduler"]);
    fEarlyCrash.supervisor.start();
    fEarlyCrash.child("cc").spawn();
    fEarlyCrash.child("scheduler").spawn();
    fEarlyCrash.child("scheduler").exit(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fEarlyCrash.children.get("scheduler")).toHaveLength(1);
    expect(fEarlyCrash.supervisor.snapshot().find(s => s.engine === "scheduler")?.state).toBe("blocked");
    const stopAfterCrash = fEarlyCrash.supervisor.stop();
    const crashRejected = expect(stopAfterCrash).rejects.toThrow("shutdown_unconfirmed");
    fEarlyCrash.child("cc").exit(0);
    await crashRejected;
    expect(fEarlyCrash.releaseLock).not.toHaveBeenCalled();
  });

  it("caps restart delay and supports deterministic jitter", async () => {
    const f = fixture(["cc"], { maxRestarts: 7, random: () => 0 }); f.supervisor.start();
    for (let index = 0; index < 6; index++) { f.child().spawn(); f.child().exit(); await vi.runOnlyPendingTimersAsync(); }
    const delays = f.events.filter(event => event.state === "backoff").map(event => event.delayMs);
    expect(delays).toEqual([200, 400, 800, 1600, 24000, 24000]);
    const stop = f.supervisor.stop(); f.child().exit(); await stop;
    expect([1, 4, 5, 6, 20].map(restartDelayMs)).toEqual([250, 2000, 60000, 120000, 300000]);
  });
});

describe("standalone entry boundary", () => {
  it("requires explicit private config and a valid unique engine selection", () => {
    expect(parseGuardianArguments(["--config", "bundle.json"]).engines).toEqual(["cc", "codex", "cursor", "grok"]);
    const root = path.parse(process.cwd()).root;
    const config = path.join(root, "private", "bundle.json");
    const stateRoot = path.join(root, "private", "state");
    expect(parseGuardianArguments([
      "--config", config, "--engines", "grok,cc,scheduler", "--state-dir", stateRoot,
    ])).toEqual({ config, stateRoot, engines: ["grok", "cc", "scheduler"] });
    for (const args of [[], ["--engine", "cc"], ["--config", "x", "--engines", "cc,cc"], ["--config", "x", "--engines", "scheduler,scheduler"], ["--config", "x", "--engines", "unknown"], ["--config", "x", "--token", "secret"], ["--config", "x", "--config", "y"]]) expect(() => parseGuardianArguments(args)).toThrow();
    expect(path.isAbsolute(parseGuardianArguments(["--config", "relative"]).config)).toBe(true);
  });

  it("removes official bridge credentials and attachment channels but preserves engine egress", () => {
    const env = { PATH: "/bin", HTTPS_PROXY: "http://proxy", ANTHROPIC_API_KEY: "model-secret", NEXTING_CC_TOKEN: "bridge-secret", NEXTING_GROK_TOKEN: "bridge-secret", NEXTING_SECRETS_FD: "3", NEXTING_ACCOUNT_DEVICE_ID: "old-device", NEXTING_CODEX_APP_SERVER_SOCKET: "/official.sock", CODEX_APP_SERVER_CONTROL_SOCKET: "/official-other.sock" };
    expect(guardianChildEnvironment(env)).toEqual({ PATH: "/bin", HTTPS_PROXY: "http://proxy", ANTHROPIC_API_KEY: "model-secret" });
    expect(env.NEXTING_CC_TOKEN).toBe("bridge-secret");
  });

  it("requires an owning IPC parent and terminates itself with a deadline when parent disappears", async () => {
    vi.useFakeTimers();
    const host = Object.assign(new EventEmitter(), { pid: 23456, connected: true, send: vi.fn(), kill: vi.fn() });
    const unbind = bindGuardianParent(host as unknown as Parameters<typeof bindGuardianParent>[0]);
    host.emit("disconnect"); host.emit("disconnect");
    expect(host.kill.mock.calls).toEqual([[23456, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(host.kill.mock.calls).toEqual([[23456, "SIGTERM"], [23456, "SIGKILL"]]);
    unbind();
    const other = Object.assign(new EventEmitter(), { ...host, kill: vi.fn() });
    const cleanup = bindGuardianParent(other as unknown as Parameters<typeof bindGuardianParent>[0]); cleanup(); other.emit("disconnect");
    expect(other.kill).not.toHaveBeenCalled();
    expect(() => bindGuardianParent({ connected: false } as Parameters<typeof bindGuardianParent>[0])).toThrow("parent_required");
  });
});
