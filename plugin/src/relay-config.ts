import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { accountSection, DEFAULT_ACCOUNT_ID } from "./account.js";
import { relayEndpoints } from "./relay-endpoints.js";
import type { PinclawAccountConfig, RelayConfig } from "./types.js";

export function defaultOpenClawConfigPath(): string {
  return join(homedir(), ".openclaw", "openclaw.json");
}

export class OpenClawConfigError extends Error {
  name = "OpenClawConfigError";
}

type Config = Record<string, unknown>;

function record(value: unknown): value is Config {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readConfig(path: string): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false })) return {};
    throw new OpenClawConfigError("Cannot read existing OpenClaw configuration.");
  }
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new OpenClawConfigError("The existing OpenClaw configuration is corrupt (invalid JSON).");
  }
  if (!record(config)) throw new OpenClawConfigError("OpenClaw configuration is not a JSON object.");
  return config;
}

function section(parent: Config, key: string): Config {
  if (!Object.hasOwn(parent, key)) parent[key] = {};
  const value = parent[key];
  if (!record(value)) throw new OpenClawConfigError("Invalid OpenClaw configuration section.");
  return value;
}

export function saveConfig(path: string, config: Config) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config, null, 2));
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function savedAccount(config: Config, id = DEFAULT_ACCOUNT_ID): PinclawAccountConfig | undefined {
  if (config.channels === undefined) return;
  const channels = section(config, "channels");
  if (channels.pinclaw === undefined) return;
  const channel = section(channels, "pinclaw");
  if (channel.accounts !== undefined) section(channel, "accounts");
  const account = accountSection(channel, id);
  if (account === undefined) return;
  if (!record(account) || (account.relay !== undefined && !record(account.relay))
      || (account.authToken !== undefined && typeof account.authToken !== "string")) {
    throw new OpenClawConfigError("Invalid account configuration.");
  }
  return account;
}

/** Callers choose the local credential and the operator. Preserve every other account. */
export function setRelay(config: Config, id: string, relay: RelayConfig, localToken?: string) {
  const plugins = section(config, "plugins");
  if (plugins.allow === undefined) plugins.allow = [];
  if (!Array.isArray(plugins.allow)) throw new OpenClawConfigError("Invalid plugin allow list.");
  if (!plugins.allow.includes("pinclaw")) plugins.allow.push("pinclaw");
  section(section(config, "channels"), "pinclaw");
  const account = savedAccount(config, id);
  if (!account) throw new OpenClawConfigError("Unknown account.");
  if (typeof relay.token !== "string" || !/^[!-~]+$/.test(relay.token)) {
    throw new OpenClawConfigError("Invalid relay credential.");
  }
  account.enabled = true;
  if (localToken) account.authToken = localToken;
  account.relay = relay;
}

/** A late claim cannot undo logout or switch a saved credential to a different operator. */
export function savePair(path: string, relay: RelayConfig, id?: string, localToken?: string,
  previous?: RelayConfig, fallback?: string) {
  const config = readConfig(path);
  const account = savedAccount(config, id);
  const saved = account?.relay;
  const target = relayEndpoints(relay.url ?? fallback);
  if (!target) throw new OpenClawConfigError("Relay URL required.");
  const sameOperator = (other: RelayConfig) => relayEndpoints(other.url ?? fallback)?.websocket === target.websocket;
  if ((id !== undefined && (!account?.authToken || !localToken || account.authToken !== localToken))
      || (previous && (!saved || !sameOperator(previous) || previous.token !== relay.token))
      || (saved && (saved.enabled === false || saved.token !== relay.token || !sameOperator(saved)))) {
    throw new OpenClawConfigError("The selected account changed during pairing.");
  }
  setRelay(config, id ?? DEFAULT_ACCOUNT_ID, { ...saved, ...relay, url: target.websocket },
    account?.authToken?.trim() ? account.authToken : localToken || randomUUID());
  saveConfig(path, config);
}

export async function handlePinclawStatus(_api: any): Promise<{ text: string }> {
  try {
    const relay = savedAccount(readConfig(defaultOpenClawConfigPath()))?.relay;
    return { text: relay?.enabled && relay.token
      ? "Nexting relay: configured" : "Nexting relay: not configured. Run /pinclaw login" };
  } catch {
    return { text: "Cannot read OpenClaw configuration." };
  }
}

export async function handlePinclawLogout(_api: any): Promise<{ text: string }> {
  const path = defaultOpenClawConfigPath();
  try {
    const config = readConfig(path);
    const account = savedAccount(config);
    if (!account?.relay) return { text: "No saved relay to remove." };
    delete account.relay;
    saveConfig(path, config);
    return { text: "Saved relay removed. Unset relay environment variables and restart the gateway." };
  } catch {
    return { text: "Cannot update OpenClaw configuration." };
  }
}
