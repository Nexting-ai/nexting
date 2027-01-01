import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RELAY_URL } from "./product.js";
import type { StartupSecrets } from "./startup-secrets.js";

export type HermesBridgeConfig = {
  relayToken: string;
  subdomain: string;
  providerBaseURL: string;
  apiKey?: string;
  model?: string;
  relayUrl?: string;
};

export type ResolvedHermesBridgeConfig = {
  relayToken: string;
  subdomain: string;
  providerBaseURL: string;
  providerPort: number;
  apiKey?: string;
  model?: string;
  relayUrl: string;
};

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 512;
const MAX_SUBDOMAIN_LENGTH = 128;
const MAX_API_KEY_LENGTH = 512;
const MAX_MODEL_LENGTH = 256;
const SUBDOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

export const DEFAULT_CONFIG_PATH = join(
  homedir(),
  ".nexting",
  "hermes-bridge.json",
);

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoundedString(
  source: Record<string, unknown>,
  key: string,
  maxLength: number,
  required: boolean,
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) {
    if (required) throw new ConfigError(`config field "${key}" is required`);
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ConfigError(`config field "${key}" must be a string`);
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    throw new ConfigError(`config field "${key}" must not be empty`);
  }
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    throw new ConfigError(`config field "${key}" is too long`);
  }
  return trimmed;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function resolveProviderBaseURL(raw: string): {
  baseURL: string;
  port: number;
} {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('config field "providerBaseURL" is not a valid URL');
  }
  if (url.protocol !== "http:") {
    throw new ConfigError(
      'config field "providerBaseURL" must use plain http on a loopback host',
    );
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new ConfigError(
      'config field "providerBaseURL" must point at a loopback host (127.0.0.1, localhost, or [::1])',
    );
  }
  if (url.pathname !== "/") {
    throw new ConfigError(
      'config field "providerBaseURL" must not include a path (use the origin only, e.g. http://127.0.0.1:11434)',
    );
  }
  const port = url.port === "" ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError('config field "providerBaseURL" has an invalid port');
  }
  const baseURL = `${url.protocol}//${url.host}`;
  return { baseURL, port };
}

function resolveRelayUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('config field "relayUrl" is not a valid URL');
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new ConfigError('config field "relayUrl" must use ws:// or wss://');
  }
  // ws:// sends the relay token unencrypted, so only allow it on loopback
  // (local fixtures); anything remote must use wss://.
  if (url.protocol === "ws:" && !isLoopbackHostname(url.hostname)) {
    throw new ConfigError(
      'config field "relayUrl" must use wss:// for non-loopback hosts (ws:// is only allowed on loopback)',
    );
  }
  return url.origin;
}

async function readConfigFileBytes(path: string): Promise<Buffer> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new ConfigError(`config file not found: ${path}`);
  }
  if (info.isSymbolicLink()) {
    throw new ConfigError("config file must not be a symlink");
  }
  if (!info.isFile()) {
    throw new ConfigError("config file must be a regular file");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new ConfigError("config file must be owned by the current user");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new ConfigError(
      "config file permissions must not be more permissive than 0600",
    );
  }
  if (info.size > MAX_CONFIG_BYTES) {
    throw new ConfigError("config file is too large (max 64 KiB)");
  }

  // Re-open with O_NOFOLLOW so a symlink swapped in after lstat cannot win.
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new ConfigError(`unable to read config file: ${path}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ConfigError("config file must be a regular file");
    }
    // Re-verify ownership and permissions on the open fd: the lstat checks
    // above ran on a path that could have been swapped before open().
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new ConfigError("config file must be owned by the current user");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new ConfigError(
        "config file permissions must not be more permissive than 0600",
      );
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new ConfigError("config file is too large (max 64 KiB)");
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        stat.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function loadConfig(
  path: string,
  boot?: StartupSecrets,
): Promise<ResolvedHermesBridgeConfig> {
  const bytes = await readConfigFileBytes(path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ConfigError("config file is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new ConfigError("config file must contain a JSON object");
  }

  // With an App pipe the secrets come only from it; the file's copies are
  // ignored and may be absent.
  const relayToken = boot?.pipe
    ? boot.relayToken
    : readBoundedString(parsed, "relayToken", MAX_TOKEN_LENGTH, true);
  if (boot?.pipe && !relayToken) {
    throw new ConfigError("relay token missing from the App startup pipe");
  }
  const subdomain = readBoundedString(
    parsed,
    "subdomain",
    MAX_SUBDOMAIN_LENGTH,
    true,
  );
  const providerRaw = readBoundedString(parsed, "providerBaseURL", 2_048, true);
  const apiKey = boot?.pipe
    ? boot.apiKey
    : readBoundedString(parsed, "apiKey", MAX_API_KEY_LENGTH, false);
  const model = readBoundedString(parsed, "model", MAX_MODEL_LENGTH, false);
  const relayUrlRaw = readBoundedString(
    parsed,
    "relayUrl",
    2_048,
    DEFAULT_RELAY_URL === undefined,
  );

  // readBoundedString(required=true) always returns a string; assert for TS.
  const relayAddress = relayUrlRaw ?? DEFAULT_RELAY_URL;
  if (!relayToken || !subdomain || !providerRaw || !relayAddress) {
    throw new ConfigError("config is missing required fields");
  }
  if (!SUBDOMAIN_PATTERN.test(subdomain)) {
    throw new ConfigError(
      'config field "subdomain" must be lowercase alphanumeric with dashes',
    );
  }

  const { baseURL, port } = resolveProviderBaseURL(providerRaw);
  const relayUrl = resolveRelayUrl(relayAddress);

  return {
    relayToken,
    subdomain,
    providerBaseURL: baseURL,
    providerPort: port,
    ...(apiKey ? { apiKey } : {}),
    ...(model ? { model } : {}),
    relayUrl,
  };
}
