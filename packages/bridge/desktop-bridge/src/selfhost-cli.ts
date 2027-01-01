#!/usr/bin/env node
import { spawn } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireUserLock } from "./platform/user-lock.js";
import { SELF_HOSTED_CHANNELS, SelfHostedSupervisor, type SelfHostedChannel } from "./selfhost-supervisor.js";
import { GuardianPushForwarder, type IpcEndpoint } from "./push-forwarder.js";

export function parseGuardianArguments(args: string[]): { config: string; stateRoot: string; engines: SelfHostedChannel[] } {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]; const value = args[index + 1];
    if (!["--config", "--state-dir", "--engines"].includes(name) || !value || values.has(name)) throw new Error("selfhost_arguments_invalid");
    values.set(name, value);
  }
  const config = values.get("--config"); if (!config) throw new Error("selfhost_config_required");
  const engines = (values.get("--engines") ?? "cc,codex,cursor,grok").split(",");
  if (!engines.length || new Set(engines).size !== engines.length || engines.some(engine => !SELF_HOSTED_CHANNELS.includes(engine as SelfHostedChannel))) throw new Error("selfhost_engines_invalid");
  return { config: path.resolve(config), stateRoot: path.resolve(values.get("--state-dir") ?? path.join(os.homedir(), ".nexting-agent-control")), engines: engines as SelfHostedChannel[] };
}

/** Credentials stay in the private bundle; never argv, environment or logs. */
export function guardianChildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.keys(env)) if (/^NEXTING_(?:.+_TOKEN|SECRETS_FD|ACCOUNT_DEVICE_ID|BRIDGE_DISTRIBUTION|LINK_TASK_ID|CODEX_APP_SERVER_SOCKET)$/.test(name)) delete env[name];
  delete env.CODEX_APP_SERVER_CONTROL_SOCKET;
  return env;
}

// Foreground launchers own their guardian. A crash must not leave a second
// process serving the same user's bridge configuration in the background.
export function watchLauncher(host: Pick<NodeJS.Process, "send" | "connected" | "once">, stop: () => void): void {
  if (typeof host.send !== "function") return;
  if (!host.connected) { stop(); return; }
  host.once("disconnect", stop);
}

export async function selfHostedGuardianMain(args = process.argv.slice(2)): Promise<void> {
  if (!args.length || args.includes("--help")) {
    console.log("nexting-agent-guardian --config <private bridge configuration> [--engines cc,codex,cursor,grok] [--state-dir <private absolute directory>]\nUse the engines included in the configuration. Foreground only. The Web app reports encrypted business readiness.");
    return;
  }
  const options = parseGuardianArguments(args);
  // Runtime siblings are built as separate packages. Import only the pure
  // standalone validator, never the official CLI, installer or supervisor main.
  const configUrl = new URL("../../cc-bridge/dist/selfhost/config.js", import.meta.url);
  const configModule = await import(configUrl.href) as {
    readSelfHostedConnection(file: string, engine: string): unknown;
    prepareSelfHostedState(root: string, connection: unknown): string;
    canonicalStateRoot(root: string): string;
  };
  const root = configModule.canonicalStateRoot(options.stateRoot);
  for (const engine of options.engines) configModule.prepareSelfHostedState(root, configModule.readSelfHostedConnection(options.config, engine));
  const bridgeEntry = await realpath(fileURLToPath(new URL("../../cc-bridge/dist/selfhost-cli.js", import.meta.url)));
  const childEntry = await realpath(fileURLToPath(new URL("./selfhost-child.js", import.meta.url)));
  if (!(await lstat(bridgeEntry)).isFile() || !(await lstat(childEntry)).isFile()) throw new Error("selfhost_bridge_artifact_missing");
  const lockDirectory = path.join(root, ".nexting");
  await mkdir(lockDirectory, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
  const info = await lstat(lockDirectory);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("selfhost_lock_directory_unsafe");
  const releaseLock = await acquireUserLock({ home: root, fileName: "selfhost-supervisor.lock", waitSeconds: 0 });
  if (!releaseLock) throw new Error("selfhost_supervisor_already_running");
  let supervisor!: SelfHostedSupervisor;
  let shuttingDown = false;
  // Push messages go to the computer launcher when it started us with an IPC
  // channel; otherwise the bridges are told no lock-screen push is available.
  const launcher = typeof process.send === "function" ? process as unknown as IpcEndpoint : undefined;
  const push = new GuardianPushForwarder(launcher);
  const releaseLauncher = () => { if (process.connected) process.disconnect?.(); };
  let unconfirmedHold: NodeJS.Timeout | undefined;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return; shuttingDown = true;
    void supervisor.stop().then(() => { process.exitCode = exitCode; releaseLauncher(); }, () => {
      console.error("selfhost_child_shutdown_unconfirmed"); process.exitCode = 1;
      // Keep this process alive so the OS kernel does not close and release
      // selfhost-supervisor.lock while child/subtree termination is unconfirmed.
      unconfirmedHold ??= setInterval(() => {}, 60_000);
    });
  };
  supervisor = new SelfHostedSupervisor({ engines: options.engines, releaseLock,
    spawnChild: engine => {
      const child = spawn(process.execPath, [childEntry, "--config", options.config, "--engine", engine, "--state-dir", root], {
        stdio: ["ignore", "inherit", "inherit", "ipc"], env: guardianChildEnvironment(process.env), windowsHide: true, shell: false,
      });
      push.attach(engine, child);
      return child;
    },
    onState: event => console.log(`[agent-guardian] ${event.engine} ${event.state}${event.delayMs === undefined ? "" : ` retry=${event.delayMs}ms`}${event.state === "blocked" ? "; retry limit reached: resolve the startup failure, then restart this foreground command" : ""}`),
    onExhausted: () => shutdown(1),
  });
  process.once("SIGINT", () => shutdown()); process.once("SIGTERM", () => shutdown());
  process.once("uncaughtException", () => shutdown(1)); process.once("unhandledRejection", () => shutdown(1));
  watchLauncher(process, () => shutdown());
  if (shuttingDown) return;
  try { supervisor.start(); } catch { await supervisor.stop(); throw new Error("selfhost_supervisor_start_failed"); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void selfHostedGuardianMain().catch((error: unknown) => {
    console.error(error instanceof Error && /^selfhost_[a-z_]+$/.test(error.message) ? error.message : "selfhost_supervisor_start_failed");
    process.exitCode = 1;
  });
}
