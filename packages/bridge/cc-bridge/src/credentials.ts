import { bridgeStateDir } from "./bridge-profile.js";
// CC bridge credential resilience.
//
// Failure this guards against: the CC token vanished from ~/.nexting/cc-bridge.json
// (bridgeId/url/engineEnv survived). The hub exited "No token" before creating
// its local socket, launchd KeepAlive restarted it ~10k times, and every
// interactive `claude` waited 10s then fell back to direct mode — the phone
// silently lost the Mac while the user's sessions kept running.
//
// Fix: keep a second, minimal identity backup (cc-identity.json) holding just
// { bridgeId, token }. The config remains the primary store; every successful
// config read refreshes the backup, so a config that later loses its token (or
// is corrupted) is restored automatically. An explicit logout / uninstall /
// binding_revoked writes a TOMBSTONE (clearedAt, no token) so a stale backup
// can never resurrect a deliberately revoked machine.
//
// Codex did not exhibit this failure and keeps its own single-file config.
// Cursor opts into the same recovery primitive through explicit wrappers at
// the bottom of this file, but uses cursor-only paths and never copies Cursor
// provider credentials.

import {
  bridgeAccountDeviceId,
  checkCopiedIdentity,
  credentialTargetDeviceId,
  currentHardwareAccountDeviceId,
  currentMacMachineId,
  hardwareAccountDeviceId,
  isHardwareShapedDeviceId,
} from "./account-machine-identity.js";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readJsonConfigSync, writeJsonConfigSync } from "./config-io.js";

/** sha256 of the credential present when a copied identity was detected. */
const COPIED_IDENTITY_CREDENTIAL = "copiedIdentityCredential";

export type CcIdentity = {
  bridgeId: string;
  accountDeviceId?: string;
  token: string;
  /** ISO timestamp set by an explicit clear. Presence = never resurrect. */
  clearedAt?: string;
};

export type CcCredentialSource = "env" | "config" | "identity" | "none";

export type CcCredentialResolution = {
  token: string;
  /** Present when the identity backup supplied a bridgeId the config lost. */
  bridgeId?: string;
  accountDeviceId?: string;
  source: CcCredentialSource;
  /** The parsed config object (already read during resolution) — callers that
   * also need the config should reuse this instead of re-reading the file. */
  config?: Record<string, unknown>;
};

/** Nexting Cursor binding identity. This stores only the Nexting agent-bus
 * credential; it must never contain or copy Cursor provider credentials. */
export type CursorIdentity = CcIdentity;
export type CursorCredentialResolution = CcCredentialResolution;

export function ccIdentityPath(home: string = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cc-identity.json");
}

export function cursorIdentityPath(home: string = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cursor-identity.json");
}

export function accountDeviceIdentityPath(home: string = os.homedir()): string {
  return path.join(bridgeStateDir(home), "account-device.json");
}

function normalizedDeviceId(value: unknown): string {
  return typeof value === "string" && value.trim().length <= 256
    ? value.trim()
    : "";
}

/** Resolve one machine identity shared by all local engine configs. */
export function ensureAccountDeviceId(opts: {
  configFile: string;
  sharedFile?: string;
  generate?: () => string;
  machineId?: () => string | null;
  /** NextingMac owns identity migration for the configs it manages: it moves
   * a config only from the legacy id recorded in this Mac's own keychain.
   * The worker must not move an existing config id on its own. */
  managedByNextingMac?: boolean;
  /** The caller's in-memory copy of `configFile`. When a fresh pairing
   * replaces a copied identity it is updated in place (new accountDeviceId,
   * copied bridgeId removed) so later writes of it cannot restore them. */
  config?: Record<string, unknown>;
}): string {
  const sharedFile = opts.sharedFile ?? accountDeviceIdentityPath();
  let config: Record<string, unknown> = {};
  let shared: Record<string, unknown> = {};
  try {
    const value = readJsonConfigSync(opts.configFile);
    if (value && typeof value === "object") {
      config = value as Record<string, unknown>;
    }
  } catch {
    /* create below */
  }
  try {
    const value = readJsonConfigSync(sharedFile);
    if (value && typeof value === "object") {
      shared = value as Record<string, unknown>;
    }
  } catch {
    /* create below */
  }
  const machineId = (opts.machineId ?? currentMacMachineId)();
  const configured = normalizedDeviceId(config.accountDeviceId);
  const managed = opts.managedByNextingMac
    ?? process.env.NEXTING_BRIDGE_DISTRIBUTION === "nexting-mac-managed";
  if (managed && configured) return configured;
  // A config copied from another computer (Migration Assistant, profile copy)
  // keeps that computer's id. Never rename or spread it into the shared file:
  // the bridge's startup self-check refuses it and this computer re-enrolls.
  const hardwareDeviceId = hardwareAccountDeviceId(machineId)
    ?? (opts.machineId ? null : currentHardwareAccountDeviceId());
  const token = typeof config.token === "string" ? config.token : "";
  const target = credentialTargetDeviceId(token);
  const configuredCopied = !!hardwareDeviceId && isHardwareShapedDeviceId(configured)
    && configured !== hardwareDeviceId;
  if (checkCopiedIdentity({ token, accountDeviceId: configured, hardwareDeviceId })
    .state === "reenrollment_required") {
    // An unscoped credential cannot name its computer. Remember which one was
    // present when the copy was detected: a different credential installed
    // later was paired on this computer (re-running the installer here).
    const mark = token ? createHash("sha256").update(token, "utf8").digest("hex") : "";
    const recorded = typeof config[COPIED_IDENTITY_CREDENTIAL] === "string"
      ? config[COPIED_IDENTITY_CREDENTIAL] : "";
    if (target || !mark || !configuredCopied || !recorded || recorded === mark) {
      if (!target && mark && configuredCopied && recorded !== mark) {
        writeJsonConfigSync(opts.configFile, { ...config, [COPIED_IDENTITY_CREDENTIAL]: mark });
        if (opts.config) opts.config[COPIED_IDENTITY_CREDENTIAL] = mark;
      }
      return configured || target || "";
    }
  }
  if (configuredCopied && hardwareDeviceId && (target === hardwareDeviceId || !target)) {
    // Fresh pairing on this computer replaces the copied identity. The copied
    // bridgeId is the other computer's binding and must not be reused.
    const { bridgeId: _copiedBridgeId, [COPIED_IDENTITY_CREDENTIAL]: _mark, ...rest } = config;
    const adopted = { ...rest, accountDeviceId: hardwareDeviceId };
    writeJsonConfigSync(opts.configFile, adopted);
    writeJsonConfigSync(sharedFile, { ...shared, accountDeviceId: hardwareDeviceId });
    if (opts.config) {
      delete opts.config.bridgeId;
      delete opts.config[COPIED_IDENTITY_CREDENTIAL];
      opts.config.accountDeviceId = hardwareDeviceId;
    }
    return hardwareDeviceId;
  }
  const fallback = normalizedDeviceId(shared.accountDeviceId) || normalizedDeviceId(config.accountDeviceId)
    || normalizedDeviceId(opts.generate?.() ?? `computer-${randomBytes(16).toString("hex")}`);
  const accountDeviceId = bridgeAccountDeviceId(normalizedDeviceId(config.accountDeviceId) || fallback,
    typeof config.token === "string" ? config.token : undefined, machineId, fallback);
  if (!accountDeviceId) throw new Error("failed to generate account device id");
  writeJsonConfigSync(sharedFile, { ...shared, accountDeviceId: hardwareAccountDeviceId(machineId) ?? accountDeviceId });
  if (normalizedDeviceId(config.accountDeviceId) !== accountDeviceId) {
    writeJsonConfigSync(opts.configFile, { ...config, accountDeviceId });
  }
  if (opts.config) opts.config.accountDeviceId = accountDeviceId;
  return accountDeviceId;
}

/** This process runs under NextingMac's managed distribution on macOS. */
export function isDarwinManagedProcess(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "darwin" &&
    env.NEXTING_BRIDGE_DISTRIBUTION === "nexting-mac-managed"
  );
}

/** NextingMac manages `engine` on this Mac: either this process runs under
 * its managed distribution, or its engine allowlist names the engine (an
 * interactive shell launched outside launchd carries no distribution flag). */
export function macManagesEngine(
  engine: "claude" | "codex" | "cursor",
  options: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return false;
  if (isDarwinManagedProcess(options.env ?? process.env, platform)) return true;
  try {
    const value = readJsonConfigSync(
      path.join(bridgeStateDir(options.home ?? os.homedir()), "desktop-managed-engines.json"),
    ) as { engines?: unknown } | null;
    return Array.isArray(value?.engines) && value.engines.includes(engine);
  } catch {
    return false;
  }
}

/** Read the identity backup; null when missing/corrupt/not an object. */
export function readCcIdentity(file: string): CcIdentity | null {
  let raw: unknown;
  try {
    raw = readJsonConfigSync(file);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  return {
    bridgeId: typeof o.bridgeId === "string" ? o.bridgeId : "",
    ...(typeof o.accountDeviceId === "string"
      ? { accountDeviceId: o.accountDeviceId }
      : {}),
    token: typeof o.token === "string" ? o.token : "",
    ...(typeof o.clearedAt === "string" ? { clearedAt: o.clearedAt } : {}),
  };
}

/** Persist the identity backup (atomic, 0600). */
export function writeCcIdentity(
  file: string,
  identity: { bridgeId: string; accountDeviceId?: string; token: string },
): void {
  writeJsonConfigSync(file, {
    bridgeId: identity.bridgeId,
    ...(identity.accountDeviceId
      ? { accountDeviceId: identity.accountDeviceId }
      : {}),
    token: identity.token,
  });
}

/** Explicit clear (logout / uninstall / binding_revoked): record a tombstone
 * with NO token material so recovery can never resurrect this machine. */
export function clearCcIdentity(file: string, clearedAt: string): void {
  try {
    writeJsonConfigSync(file, { bridgeId: "", token: "", clearedAt });
  } catch {
    /* best-effort; the config clear is still authoritative for logout */
  }
}

/** Resolve the CC token with self-healing.
 *
 * Order: env override → config file → identity backup. A config token is
 * mirrored into the backup (migration + refresh). A missing/corrupt config
 * token is restored from an uncleared backup and written back into the config
 * (including the bridgeId, which is the machine's binding identity). A
 * tombstoned backup never restores. Never throws — IO failures degrade to the
 * next source. */
export function resolveCcCredentials(opts: {
  configFile: string;
  identityFile: string;
  envToken?: string;
  /** NextingMac owns this engine's pairing token (macOS Keychain, handed to
   * the bridge over a pipe). Resolution is then read-only: no token is ever
   * written into the identity backup or healed back into the config. */
  managedByNextingMac?: boolean;
}): CcCredentialResolution {
  if (opts.envToken) return { token: opts.envToken, source: "env" };
  const readOnly = opts.managedByNextingMac ?? isDarwinManagedProcess();

  let cfg: Record<string, unknown> = {};
  try {
    const raw = readJsonConfigSync(opts.configFile);
    if (raw && typeof raw === "object") cfg = raw as Record<string, unknown>;
  } catch {
    /* missing/corrupt config — fall through to the identity backup */
  }
  const configToken = typeof cfg.token === "string" ? cfg.token : "";
  const configBridgeId = typeof cfg.bridgeId === "string" ? cfg.bridgeId : "";
  const configAccountDeviceId =
    typeof cfg.accountDeviceId === "string" ? cfg.accountDeviceId : "";
  const identity = readCcIdentity(opts.identityFile);

  if (identity?.clearedAt !== undefined) {
    return { token: "", source: "none", config: cfg };
  }

  if (configToken) {
    if (
      !readOnly &&
      (!identity ||
      identity.token !== configToken ||
      identity.accountDeviceId !== (configAccountDeviceId || undefined) ||
      identity.clearedAt !== undefined)
    ) {
      try {
        writeCcIdentity(opts.identityFile, {
          bridgeId: configBridgeId || identity?.bridgeId || "",
          ...(configAccountDeviceId || identity?.accountDeviceId
            ? {
                accountDeviceId:
                  configAccountDeviceId || identity?.accountDeviceId,
              }
            : {}),
          token: configToken,
        });
      } catch {
        /* backup refresh is best-effort; the config token already works */
      }
    }
    return { token: configToken, source: "config", config: cfg };
  }

  if (identity && identity.token) {
    // Heal the config so every other reader (logout, sync-proxy, reinstall
    // merge) sees the restored credentials too. Preserve unrelated keys.
    // Never on a NextingMac-managed install: tokens stay out of files there.
    if (!readOnly) {
      try {
        writeJsonConfigSync(opts.configFile, {
          ...cfg,
          ...(identity.bridgeId ? { bridgeId: identity.bridgeId } : {}),
          ...(identity.accountDeviceId
            ? { accountDeviceId: identity.accountDeviceId }
            : {}),
          token: identity.token,
        });
      } catch {
        /* restore still succeeds in-memory for this run */
      }
    }
    return {
      token: identity.token,
      ...(identity.bridgeId ? { bridgeId: identity.bridgeId } : {}),
      ...(identity.accountDeviceId
        ? { accountDeviceId: identity.accountDeviceId }
        : {}),
      source: "identity",
      config: cfg,
    };
  }

  return { token: "", source: "none", config: cfg };
}

export const readCursorIdentity = readCcIdentity;
export const writeCursorIdentity = writeCcIdentity;
export const clearCursorIdentity = clearCcIdentity;

/** Cursor gets the same crash-safe Nexting binding recovery semantics as CC,
 * but through its own files. Callers pass only cursor-bridge.json and
 * cursor-identity.json, so this cannot fall back to CC/Codex or ~/.cursor. */
export function resolveCursorCredentials(opts: {
  configFile: string;
  identityFile: string;
  envToken?: string;
  managedByNextingMac?: boolean;
}): CursorCredentialResolution {
  return resolveCcCredentials(opts);
}
