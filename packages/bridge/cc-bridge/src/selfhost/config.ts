import { ACP_ENGINES, SCHEDULER_CHANNEL } from "./agent-engines.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { bridgeStateDir, selfHostedServerOrigin, SELF_HOSTED_STATE_ENV, SELF_HOSTED_ORIGIN_ENV, SELF_HOSTED_SCOPE_ENV, SELF_HOSTED_PUBLIC_ORIGIN_ENV } from "../bridge-profile.js";

export const SELF_HOSTED_ENGINES = ["cc", "codex", "cursor", "grok", ...ACP_ENGINES] as const;
export type SelfHostedEngine = typeof SELF_HOSTED_ENGINES[number];
export const SELF_HOSTED_CHANNELS = [...SELF_HOSTED_ENGINES, SCHEDULER_CHANNEL] as const;
export type SelfHostedChannel = typeof SELF_HOSTED_CHANNELS[number];
export type SelfHostedConnection = {
  engine: SelfHostedChannel;
  /** Scoped launchers do not authorize every CLI found on the user's PATH. */
  schedulerEngines?: readonly SelfHostedEngine[];
  serverUrl: string;
  /** Public tunnel origin when the service runs on this computer. Not part of
   * the identity namespace: the tunnel address may change between launches. */
  publicServerUrl?: string;
  accountScope: string;
  token: string;
  bridgeId: string;
  accountDeviceId: string;
};

const paths: Record<SelfHostedChannel, string> = {
  cc: "/cc-bridge/connect", codex: "/codex-bridge/connect",
  cursor: "/api/v1/cursor-bridge/connect", grok: "/grok-bridge/connect",
  opencode: "/opencode-bridge/connect", kimi: "/kimi-bridge/connect", hermes: "/hermes-bridge/connect", openclaw: "/openclaw-bridge/connect", dsh: "/dsh-bridge/connect", pi: "/pi-bridge/connect", antigravity: "/antigravity-bridge/connect",
  scheduler: "/scheduler-bridge/connect",
};
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("selfhost_config_invalid");
  return value as Record<string, unknown>;
};
const field = (value: unknown, max = 512): string => {
  if (typeof value !== "string" || !value || value.length > max || /[\x00-\x20\x7f]/.test(value)) throw new Error("selfhost_config_invalid");
  return value;
};

const httpsOrigin = (raw: string): string => {
  const origin = selfHostedServerOrigin(raw);
  if (!origin.startsWith("https:")) throw new Error("selfhost_public_origin_requires_https");
  return origin;
};

export function parseSelfHostedConnection(value: unknown, engine: string): SelfHostedConnection {
  if (!(SELF_HOSTED_CHANNELS as readonly string[]).includes(engine)) throw new Error("selfhost_engine_invalid");
  const bundle = record(value);
  if (bundle.version !== 1) throw new Error("selfhost_config_version_unsupported");
  const connection = record(record(bundle.bridges)[engine]);
  if (connection.engine !== engine) throw new Error("selfhost_engine_mismatch");
  if (bundle.schedulerScope !== undefined && bundle.schedulerScope !== "configured") throw new Error("selfhost_scheduler_scope_invalid");
  const schedulerEngines = engine === SCHEDULER_CHANNEL && bundle.schedulerScope === "configured"
    ? SELF_HOSTED_ENGINES.filter(name => {
      if (!Object.hasOwn(record(bundle.bridges), name)) return false;
      return parseSelfHostedConnection(bundle, name).engine === name;
    }) : undefined;
  return {
    engine: engine as SelfHostedChannel,
    ...(schedulerEngines ? { schedulerEngines } : {}),
    serverUrl: selfHostedServerOrigin(field(bundle.serverUrl, 2048)),
    ...(bundle.publicServerUrl === undefined ? {} : { publicServerUrl: httpsOrigin(field(bundle.publicServerUrl, 2048)) }),
    accountScope: field(bundle.accountScope),
    token: field(connection.token, 8192),
    bridgeId: field(connection.bridgeId),
    accountDeviceId: field(connection.accountDeviceId),
  };
}

export function selfHostedBridgeUrl(connection: SelfHostedConnection): string {
  const url = new URL(paths[connection.engine], connection.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function readSelfHostedConnection(file: string, engine: string): SelfHostedConnection {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error("selfhost_config_not_private_file");
  if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) {
    throw new Error("selfhost_config_requires_owner_only_permissions");
  }
  return parseSelfHostedConnection(JSON.parse(fs.readFileSync(file, "utf8")), engine);
}

/** Canonicalize existing ancestors before overlap checks, including symlinked
 * home directories and macOS /tmp. Never write through a link into official state. */
export function canonicalStateRoot(input: string, home = os.homedir()): string {
  if (!path.isAbsolute(input)) throw new Error("selfhost_state_directory_must_be_absolute");
  const tail: string[] = [];
  let parent = path.resolve(input);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) throw new Error("selfhost_state_directory_unavailable");
    tail.unshift(path.basename(parent));
    parent = next;
  }
  const resolved = path.join(fs.realpathSync(parent), ...tail);
  const realHome = fs.realpathSync(home);
  bridgeStateDir(realHome, { [SELF_HOSTED_STATE_ENV]: resolved });
  return resolved;
}

export function selfHostedStateNamespace(connection: SelfHostedConnection): string {
  return createHash("sha256").update(JSON.stringify([connection.serverUrl, connection.accountScope, connection.bridgeId, connection.accountDeviceId])).digest("hex").slice(0, 24);
}

/** Set before dynamically importing runtime modules. Never inherit a managed
 * product socket, secret delivery descriptor, or official bridge credential. */
export function configureSelfHostedEnvironment(connection: SelfHostedConnection, state: string, env: NodeJS.ProcessEnv): void {
  env[SELF_HOSTED_STATE_ENV] = state;
  env[SELF_HOSTED_ORIGIN_ENV] = connection.serverUrl;
  if (connection.publicServerUrl) env[SELF_HOSTED_PUBLIC_ORIGIN_ENV] = connection.publicServerUrl;
  else delete env[SELF_HOSTED_PUBLIC_ORIGIN_ENV];
  env[SELF_HOSTED_SCOPE_ENV] = connection.accountScope;
  env.NEXTING_CODEX_HOME = path.join(state, "codex-home");
  for (const name of ["NEXTING_CC_TOKEN", "NEXTING_CODEX_TOKEN", "NEXTING_CURSOR_TOKEN", "NEXTING_GROK_TOKEN",
    "NEXTING_KIMI_TOKEN", "NEXTING_OPENCODE_TOKEN", "NEXTING_DSH_TOKEN", "NEXTING_PI_TOKEN",
    "NEXTING_SECRETS_FD", "NEXTING_ACCOUNT_DEVICE_ID", "NEXTING_BRIDGE_DISTRIBUTION", "NEXTING_LINK_TASK_ID",
    "NEXTING_CODEX_APP_SERVER_SOCKET", "CODEX_APP_SERVER_CONTROL_SOCKET"]) delete env[name];
  if (connection.engine === "codex") env.CODEX_HOME = env.NEXTING_CODEX_HOME;
}

export function prepareSelfHostedState(base: string, connection: SelfHostedConnection): string {
  const root = canonicalStateRoot(base);
  const state = path.join(root, selfHostedStateNamespace(connection), connection.engine);
  // Check before descending: never create a directory through a pre-existing
  // symlink and only then discover that it led outside this profile.
  for (const directory of [root, path.dirname(state), state]) {
    try { fs.mkdirSync(directory, { recursive: directory === root, mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error("selfhost_state_requires_private_directory");
    }
  }
  return state;
}
