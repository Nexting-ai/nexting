import fs from "node:fs";
import type { E2EStorageOptions } from "./e2e/keychain-identity.js";
import { e2eStorageKey } from "./e2e/storage-seal.js";

// The Grok bridge launched by Nexting.app (`Nexting --exec-agent grok-bridge`)
// gets its pairing token through an inherited pipe, never through argv, the
// environment or a file: on macOS any same-user process (including a
// sandboxed model) can read another process's environment with sysctl
// KERN_PROCARGS2. Only the pipe's descriptor number travels in
// NEXTING_SECRETS_FD.
export const SECRETS_FD_ENV = "NEXTING_SECRETS_FD";

/** Pairing-token variables older launchers and installers used. No engine
 * child (grok, cursor-agent, ...) ever needs one. */
export const BRIDGE_TOKEN_ENV_KEYS = [
  "NEXTING_CC_TOKEN",
  "NEXTING_CODEX_TOKEN",
  "NEXTING_CURSOR_TOKEN",
  "NEXTING_GROK_TOKEN",
  "NEXTING_KIMI_TOKEN",
  "NEXTING_OPENCODE_TOKEN",
  "NEXTING_HERMES_TOKEN",
  "NEXTING_OPENCLAW_TOKEN",
  "NEXTING_DSH_TOKEN",
  "NEXTING_PI_TOKEN",
  "NEXTING_ANTIGRAVITY_TOKEN",
] as const;

export type BridgeStartupSecrets = {
  /** True when the launcher handed over a pipe (exec-agent mode). */
  pipe: boolean;
  token?: string;
  /** Pairing identity supplied by the native Keychain owner, not an environment variable. */
  bridgeId?: string;
  /** App-owned E2E storage key (64 lowercase hex), pipe only. */
  e2eStorageSecret?: string;
};

const MAX_SECRETS_BYTES = 64 * 1024;

export function secretsFdNumber(raw: string | undefined): number | null {
  if (!raw || !/^\d{1,4}$/.test(raw)) return null;
  const fd = Number(raw);
  return fd > 2 ? fd : null;
}

/** Reads the descriptor to EOF and closes it, even when the read fails. */
export function readSecretsFd(fd: number): string {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    const buffer = Buffer.alloc(4096);
    for (;;) {
      let read: number;
      try {
        read = fs.readSync(fd, buffer, 0, buffer.length, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      if (read === 0) break;
      total += read;
      if (total > MAX_SECRETS_BYTES) throw new Error("secrets pipe too large");
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseBridgeSecrets(
  text: string,
): Omit<BridgeStartupSecrets, "pipe"> {
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const { token, e2eStorageSecret, bridgeId } = value;
    return {
      ...(typeof bridgeId === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(bridgeId) ? { bridgeId } : {}),
      ...(typeof token === "string" &&
      token.length > 0 &&
      token.length <= 8192 &&
      /^[\x21-\x7e]+$/.test(token)
        ? { token }
        : {}),
      ...(typeof e2eStorageSecret === "string" &&
      /^[0-9a-f]{64}$/.test(e2eStorageSecret)
        ? { e2eStorageSecret }
        : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Takes this process's startup secrets exactly once. The descriptor number is
 * always removed from `env`; when a pipe was handed over on macOS every
 * pairing-token variable is removed too, so nothing spawned inherits one.
 */
export function takeBridgeStartupSecrets(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  read: (fd: number) => string = readSecretsFd,
): BridgeStartupSecrets {
  const rawFd = env[SECRETS_FD_ENV];
  delete env[SECRETS_FD_ENV];
  if (rawFd === undefined) return { pipe: false };
  if (platform === "darwin") {
    for (const key of BRIDGE_TOKEN_ENV_KEYS) delete env[key];
  }
  const fd = secretsFdNumber(rawFd);
  if (fd === null) return { pipe: true };
  try {
    return { pipe: true, ...parseBridgeSecrets(read(fd)) };
  } catch {
    return { pipe: true };
  }
}

/** A copy of `base` without pairing-token variables or a secrets descriptor
 * number, for every engine child the bridge spawns. */
export function withoutBridgeTokens(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env[SECRETS_FD_ENV];
  for (const key of BRIDGE_TOKEN_ENV_KEYS) delete env[key];
  return env;
}

/**
 * The Grok bridge token. Under the exec-agent launcher on macOS the pipe is
 * the only source: NEXTING_GROK_TOKEN and a token left in grok-bridge.json
 * are ignored. Elsewhere (Windows, Linux, npm installs, older Mac launchers)
 * the environment and then the config file are used as before.
 */
export function resolveBridgeToken(input: {
  boot: BridgeStartupSecrets;
  envToken: string | undefined;
  configToken: unknown;
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  if (platform === "darwin" && input.boot.pipe) return input.boot.token ?? "";
  return (
    input.envToken ??
    (typeof input.configToken === "string" ? input.configToken : "")
  );
}

/**
 * The Grok bridge E2E storage. Only a Mac exec-agent pipe carries the App key;
 * Grok items are not shared, so they are always sealable. Without the key the
 * stores keep today's (legacy) behavior.
 */
export function resolveBridgeE2EStorage(
  boot: BridgeStartupSecrets,
  platform: NodeJS.Platform = process.platform,
): E2EStorageOptions | undefined {
  if (platform !== "darwin" || !boot.pipe || !boot.e2eStorageSecret) {
    return undefined;
  }
  const key = e2eStorageKey(boot.e2eStorageSecret);
  return key ? { key, seal: true } : undefined;
}

// Compatibility exports; policy is shared by independent bridge launchers.
export const resolveGrokToken = resolveBridgeToken;
export const resolveGrokE2EStorage = resolveBridgeE2EStorage;
