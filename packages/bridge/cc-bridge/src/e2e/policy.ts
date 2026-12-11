import { selfHostedProfileEnabled } from "../bridge-profile.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type E2EPolicySnapshot = { enabled: boolean; revision: number };
export type E2EPolicyConfig = {
  legacyExplicitFalse?: boolean;
  e2ePolicyMigrated?: boolean;
};

export type LoadedBridgeConfig = {
  config: Record<string, unknown>;
  e2eEnabled: boolean;
  e2ePolicyMigrated: boolean;
  legacyExplicitFalse: boolean;
};

/**
 * Read a bridge config and retain the provenance of the legacy E2E opt-out.
 * Only an own JSON property is evidence: prototype values and runtime defaults
 * must never be uploaded as an account-wide preference.
 */
export function loadBridgeConfig(read: () => unknown): LoadedBridgeConfig {
  let raw: unknown;
  try {
    raw = read();
  } catch {
    raw = {};
  }
  const source =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const config = { ...source };
  const hasOwnE2EEnabled = Object.hasOwn(source, "e2eEnabled");
  const configured = hasOwnE2EEnabled ? source.e2eEnabled : undefined;
  const legacyExplicitFalse = hasOwnE2EEnabled && configured === false;
  return {
    config,
    e2eEnabled: resolveE2EEnabled(
      typeof configured === "boolean" ? configured : undefined,
    ),
    e2ePolicyMigrated: config.e2ePolicyMigrated === true,
    legacyExplicitFalse,
  };
}

export type AtomicConfigWriteHooks = {
  /** Test seam after the durable temp is closed but before atomic replacement. */
  beforeRename?: (tempPath: string, targetPath: string) => void | Promise<void>;
};

const configWriteChains = new Map<string, Promise<void>>();

async function readConfigForUpdate(
  file: string,
): Promise<Record<string, unknown>> {
  try {
    const text = await fs.promises.readFile(file, "utf8");
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new Error("bridge config must be a JSON object");
    }
    return { ...(parsed as Record<string, unknown>) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

async function writeConfigAtomically(
  file: string,
  patch: Readonly<Record<string, unknown>>,
  hooks: AtomicConfigWriteHooks,
): Promise<void> {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const current = await readConfigForUpdate(file);
  const next = { ...current, ...patch };
  const tempPath = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    const handle = await fs.promises.open(tempPath, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(next, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await hooks.beforeRename?.(tempPath, file);
    await fs.promises.rename(tempPath, file);
    renamed = true;
    // Persist the directory entry where supported. Once rename succeeds the
    // update is committed, so an unsupported directory fsync is non-fatal.
    try {
      const directory = await fs.promises.open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      // Windows and some filesystems do not allow syncing directory handles.
    }
  } finally {
    if (!renamed) {
      await fs.promises.unlink(tempPath).catch(() => undefined);
    }
  }
}

/** Serialized, same-directory, durable atomic RMW for one bridge config. */
export function atomicUpdateBridgeConfig(
  file: string,
  patch: Readonly<Record<string, unknown>>,
  hooks: AtomicConfigWriteHooks = {},
): Promise<void> {
  const target = path.resolve(file);
  const previous = configWriteChains.get(target) ?? Promise.resolve();
  const operation = previous
    .catch(() => undefined)
    .then(() => writeConfigAtomically(target, patch, hooks));
  let tracked: Promise<void>;
  tracked = operation.finally(() => {
    if (configWriteChains.get(target) === tracked) {
      configWriteChains.delete(target);
    }
  });
  configWriteChains.set(target, tracked);
  return tracked;
}

export function persistE2EPolicyMigrated(
  file: string,
  hooks: AtomicConfigWriteHooks = {},
): Promise<void> {
  return atomicUpdateBridgeConfig(file, { e2ePolicyMigrated: true }, hooks);
}

export function resolveE2EEnabled(configured: boolean | undefined): boolean {
  return configured !== false;
}

export function shouldUploadExplicitFalse(
  config: E2EPolicyConfig,
  remote: { revision: number },
): boolean {
  return (
    config.legacyExplicitFalse === true &&
    config.e2ePolicyMigrated !== true &&
    remote.revision === 0
  );
}

export class E2EPolicyState {
  private value: E2EPolicySnapshot;

  constructor(configured: boolean | undefined) {
    this.value = { enabled: selfHostedProfileEnabled() || resolveE2EEnabled(configured), revision: -1 };
  }

  apply(enabled: unknown, revisionValue: unknown): boolean {
    if (selfHostedProfileEnabled() && enabled !== true) return false;
    if (
      typeof enabled !== "boolean" ||
      typeof revisionValue !== "number" ||
      !Number.isSafeInteger(revisionValue) ||
      revisionValue < this.value.revision
    ) {
      return false;
    }
    this.value = { enabled, revision: revisionValue };
    return true;
  }

  snapshot(): E2EPolicySnapshot {
    return { ...this.value };
  }
}

type E2EPolicySyncDependencies = {
  getRemote: () => Promise<{ enabled: unknown; revision: unknown }>;
  putRemote: (
    enabled: boolean,
  ) => Promise<{ enabled: unknown; revision: unknown }>;
  markMigrated: () => void | Promise<void>;
};

export async function synchronizeE2EPolicy(
  state: E2EPolicyState,
  config: E2EPolicyConfig,
  deps: E2EPolicySyncDependencies,
): Promise<boolean> {
  const remote = await deps.getRemote();
  const remoteRevision = remote.revision;
  const comparableRemoteRevision =
    typeof remoteRevision === "number" ? remoteRevision : Number.NaN;

  if (
    shouldUploadExplicitFalse(config, {
      revision: comparableRemoteRevision,
    })
  ) {
    const uploaded = await deps.putRemote(false);
    const uploadedRevision = uploaded.revision;
    if (
      uploaded.enabled === false &&
      typeof uploadedRevision === "number" &&
      uploadedRevision > 0 &&
      state.apply(uploaded.enabled, uploadedRevision)
    ) {
      await deps.markMigrated();
      return true;
    }
    return false;
  }

  if (!state.apply(remote.enabled, remoteRevision)) return false;
  if (
    config.legacyExplicitFalse === true &&
    config.e2ePolicyMigrated !== true &&
    typeof remoteRevision === "number" &&
    remoteRevision > 0
  ) {
    await deps.markMigrated();
  }
  return true;
}
