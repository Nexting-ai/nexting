import { bridgeStateDir } from "./bridge-profile.js";
import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { currentHardwareIdentity } from "./account-machine-identity.js";

// Stable, non-secret per-host fingerprint sent in every bridge hello so Cloud
// can refuse a second machine that reuses this computer identity while the
// first one is live (close 4409 device_in_use_elsewhere). The raw hardware
// UUID never leaves the host. A random per-install salt makes duplicate
// SMBIOS UUIDs / VM clones under different installs differ; the store binds
// the salt to the hardware it was created on, so a copied store regenerates.
export const MACHINE_FINGERPRINT_DOMAIN = "nexting.computer.machine-fingerprint.v1";
export const MACHINE_FINGERPRINT_ENV = "NEXTING_MACHINE_FINGERPRINT";

const HEX64 = /^[a-f0-9]{64}$/;

export function isMachineFingerprint(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

/** sha256("<domain>\n<hardware>\n<salt>"), lowercase hex. */
export function deriveMachineFingerprint(hardware: string, salt: string): string {
  return createHash("sha256")
    .update(`${MACHINE_FINGERPRINT_DOMAIN}\n${hardware}\n${salt}`, "utf8")
    .digest("hex");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function machineFingerprintStorePath(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
} = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  // LOCALAPPDATA never roams with a Windows profile.
  if (platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "Nexting", "machine-fingerprint.json");
  }
  return path.join(bridgeStateDir(home), "machine-fingerprint.json");
}

export type MachineFingerprintOptions = {
  env?: NodeJS.ProcessEnv;
  storePath?: string;
  /** Hardware source string ("mac:<UUID>" / "win:<uuid>"); null when it could not be read. */
  hardware?: () => string | null;
  randomSalt?: () => string;
  log?: (line: string) => void;
};

/** On-disk store shared with computer-harness and NextingMac's mirror:
 * {version:1, hardware: sha256(source), salt, fingerprint?}. */
type FingerprintStore = { hardware: string; salt: string; fingerprint?: string };

function readStore(file: string): FingerprintStore | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw.version !== 1 || !isMachineFingerprint(raw.hardware) || !isMachineFingerprint(raw.salt)) return null;
    return {
      hardware: raw.hardware,
      salt: raw.salt,
      ...(isMachineFingerprint(raw.fingerprint) ? { fingerprint: raw.fingerprint } : {}),
    };
  } catch {
    return null;
  }
}

/** Publish atomically. `exclusive`: first writer wins (link fails with EEXIST),
 * so concurrent first runs of different components agree on one salt. */
function writeStore(file: string, store: FingerprintStore, exclusive: boolean): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...store })}\n`, { mode: 0o600 });
  try {
    if (exclusive) linkSync(temporary, file);
    else renameSync(temporary, file);
  } finally {
    try { unlinkSync(temporary); } catch { /* renamed */ }
  }
}

/** Resolve this host's fingerprint. Never throws: any failure returns null
 * and the hello simply omits the field (legacy behaviour on the server). */
export function resolveMachineFingerprint(options: MachineFingerprintOptions = {}): string | null {
  const env = options.env ?? process.env;
  const provided = env[MACHINE_FINGERPRINT_ENV]?.trim();
  // NextingMac owns the salt (ThisDeviceOnly Keychain) on managed installs.
  if (isMachineFingerprint(provided)) return provided;
  const log = options.log ?? (() => {});
  try {
    const hardware = (options.hardware ?? (() => currentHardwareIdentity()?.source ?? null))();
    const file = options.storePath ?? machineFingerprintStorePath({ env });
    const stored = readStore(file);
    if (hardware === null && stored) {
      // A failed hardware read (ioreg/WMI hiccup) is not evidence the
      // hardware changed: keep the stored identity, never rotate it.
      if (stored.fingerprint) return stored.fingerprint;
      if (stored.hardware === sha256Hex("none")) return deriveMachineFingerprint("none", stored.salt);
      log("machine fingerprint unavailable: hardware unreadable and store has no fingerprint");
      return null;
    }
    const source = hardware ?? "none";
    const hardwareHash = sha256Hex(source);
    if (stored?.hardware === hardwareHash) {
      if (stored.fingerprint) return stored.fingerprint;
      const fingerprint = deriveMachineFingerprint(source, stored.salt);
      // Backfill so a later hardware-read failure can still return it.
      try { writeStore(file, { ...stored, fingerprint }, false); } catch { /* best effort */ }
      return fingerprint;
    }
    const fresh = (): FingerprintStore & { fingerprint: string } => {
      const salt = (options.randomSalt ?? (() => randomBytes(32).toString("hex")))();
      if (!HEX64.test(salt)) throw new Error("invalid salt");
      return { hardware: hardwareHash, salt, fingerprint: deriveMachineFingerprint(source, salt) };
    };
    if (stored === null) {
      const created = fresh();
      try {
        writeStore(file, created, true);
        return created.fingerprint;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Another component created it first: adopt the winner's salt.
        const winner = readStore(file);
        if (winner?.hardware === hardwareHash) {
          return winner.fingerprint ?? deriveMachineFingerprint(source, winner.salt);
        }
      }
    } else {
      // The store was copied from another computer (or the hardware changed):
      // this machine must not inherit the other machine's fingerprint.
      log("machine fingerprint store belongs to different hardware — regenerating");
    }
    const replacement = fresh();
    writeStore(file, replacement, false);
    return replacement.fingerprint;
  } catch (error) {
    log(`machine fingerprint unavailable: ${(error as Error).message}`);
    return null;
  }
}

let cached: string | null | undefined;

/** Process-cached fingerprint for hello frames. */
export function currentMachineFingerprint(log?: (line: string) => void): string | null {
  if (cached === undefined) cached = resolveMachineFingerprint(log ? { log } : {});
  return cached;
}

export function resetMachineFingerprintCacheForTests(): void {
  cached = undefined;
}
