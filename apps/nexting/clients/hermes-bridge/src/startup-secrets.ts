import fs from "node:fs";

// Secrets reach the bridge through an inherited pipe, never the environment or
// the config file. Only the descriptor number travels in NEXTING_SECRETS_FD.
// Deliberately duplicated from the other bridges: hermes-bridge is standalone.
export const SECRETS_FD_ENV = "NEXTING_SECRETS_FD";

export type StartupSecrets = {
  /** True when a secrets pipe was announced (even if it was unusable). */
  pipe: boolean;
  relayToken?: string;
  apiKey?: string;
};

const MAX_SECRETS_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 512;
const MAX_API_KEY_LENGTH = 512;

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

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
}

export function parseStartupSecrets(text: string): StartupSecrets {
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { pipe: true };
    }
    const out: StartupSecrets = { pipe: true };
    const relayToken = boundedString(value.relayToken, MAX_TOKEN_LENGTH);
    const apiKey = boundedString(value.apiKey, MAX_API_KEY_LENGTH);
    if (relayToken) out.relayToken = relayToken;
    if (apiKey) out.apiKey = apiKey;
    return out;
  } catch {
    return { pipe: true };
  }
}

/** Takes the startup secrets once and removes the descriptor variable. */
export function takeStartupSecrets(
  env: NodeJS.ProcessEnv = process.env,
  read: (fd: number) => string = readSecretsFd,
): StartupSecrets {
  const rawFd = env[SECRETS_FD_ENV];
  delete env[SECRETS_FD_ENV];
  if (rawFd === undefined) return { pipe: false };
  const fd = secretsFdNumber(rawFd);
  if (fd === null) return { pipe: true };
  try {
    return parseStartupSecrets(read(fd));
  } catch {
    return { pipe: true };
  }
}
