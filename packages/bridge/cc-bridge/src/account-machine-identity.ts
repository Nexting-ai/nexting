import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Raw IOPlatformUUID (uppercased) from `ioreg`; never transmitted. */
export function macPlatformUuidFromRegistry(registry: string): string | null {
  const uuid = registry.match(/"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]+)"/)?.[1];
  return uuid && UUID.test(uuid) ? uuid.toUpperCase() : null;
}

/** Matches NextingRemoteMac.HostMachineIdentity exactly; never transmit the UUID. */
export function macMachineIdFromRegistry(registry: string): string | null {
  const uuid = registry.match(/"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]+)"/)?.[1];
  if (!uuid || !UUID.test(uuid)) return null;
  return createHash("sha256").update(uuid, "utf8").digest("hex");
}

/** Windows machine identity from the SMBIOS UUID, derived the same way on every client.
 * All-zero / all-F UUIDs mean "unavailable", never a shared identity. */
export function windowsMachineIdFromUuid(value: string): string | null {
  const uuid = value.trim().toLowerCase();
  if (!UUID.test(uuid) || /^(0|-)+$/.test(uuid) || /^(f|-)+$/.test(uuid)) return null;
  return createHash("sha256").update("nexting-remote-windows-machine-v1\0").update(uuid).digest("hex");
}

/** One physical computer as seen by this process. `source` feeds the
 * per-host machine fingerprint; `machineId` is the canonical hardware id. */
export type HardwareIdentity = { source: string; machineId: string };

type HardwareReader = () => HardwareIdentity | null;

function readMacHardware(): HardwareIdentity | null {
  const registry = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
    encoding: "utf8", timeout: 3000, maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  const uuid = macPlatformUuidFromRegistry(registry);
  const machineId = macMachineIdFromRegistry(registry);
  return uuid && machineId ? { source: `mac:${uuid}`, machineId } : null;
}

function readWindowsHardware(): HardwareIdentity | null {
  const output = execFileSync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; (Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID"],
    { encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] },
  );
  const machineId = windowsMachineIdFromUuid(output);
  return machineId ? { source: `win:${output.trim().toLowerCase()}`, machineId } : null;
}

let cachedHardware: HardwareIdentity | null | undefined;
let hardwareReaderForTests: HardwareReader | null = null;

/** Hardware identity of this computer, cached for the process lifetime.
 * Unavailable hardware returns null and never guesses by hostname. */
export function currentHardwareIdentity(platform: NodeJS.Platform = process.platform): HardwareIdentity | null {
  if (hardwareReaderForTests) return hardwareReaderForTests();
  if (cachedHardware !== undefined) return cachedHardware;
  cachedHardware = null;
  try {
    if (platform === "darwin") cachedHardware = readMacHardware();
    else if (platform === "win32") cachedHardware = readWindowsHardware();
  } catch { /* unavailable */ }
  return cachedHardware;
}

/** Test seam: replace the hardware reader (null restores the real one). */
export function setHardwareIdentityReaderForTests(reader: HardwareReader | null): void {
  hardwareReaderForTests = reader;
  cachedHardware = undefined;
}

export function currentMacMachineId(): string | null {
  if (!hardwareReaderForTests && process.platform !== "darwin") return null;
  const hardware = currentHardwareIdentity();
  return hardware?.source.startsWith("mac:") ? hardware.machineId : null;
}

export function hardwareAccountDeviceId(machineId: string | null): string | null {
  return machineId && /^[a-f0-9]{64}$/.test(machineId) ? `computer-${machineId}` : null;
}

/** Account device id derived from this computer's hardware (Mac or Windows). */
export function currentHardwareAccountDeviceId(): string | null {
  return hardwareAccountDeviceId(currentHardwareIdentity()?.machineId ?? null);
}

const HARDWARE_SHAPED = /^computer-[a-f0-9]{64}$/;

export function isHardwareShapedDeviceId(value: string | undefined | null): value is string {
  return typeof value === "string" && HARDWARE_SHAPED.test(value);
}

/** The computer a pairing credential (`pbt.<payload>.<sig>`) claims, if any. */
export function credentialTargetDeviceId(token: string | undefined): string | undefined {
  try {
    const parts = token?.split(".") ?? [];
    if (parts[0] !== "pbt" || parts.length !== 3) return undefined;
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    if (payload && typeof payload === "object" && "targetDeviceId" in payload
        && typeof payload.targetDeviceId === "string" && payload.targetDeviceId.length > 0) {
      return payload.targetDeviceId;
    }
  } catch { /* not a scoped credential */ }
  return undefined;
}

export type CopiedIdentityCheck =
  | { state: "ok" }
  | { state: "reenrollment_required"; storedDeviceId: string; hardwareDeviceId: string };

/** Startup self-check. A stored identity that names a DIFFERENT physical
 * computer (Migration Assistant, profile copy, disk image) must not connect:
 * that would impersonate the old machine, which may still be in use. Only
 * hardware-shaped ids can be compared; legacy random ids fall through to the
 * server's machine-fingerprint enforcement. Never revokes anything. */
export function checkCopiedIdentity(input: {
  token?: string;
  accountDeviceId?: string;
  hardwareDeviceId: string | null;
}): CopiedIdentityCheck {
  const hardwareDeviceId = input.hardwareDeviceId;
  if (!hardwareDeviceId) return { state: "ok" };
  // A credential minted for THIS computer is a fresh pairing here: it wins
  // over a stale configured id (ensureAccountDeviceId rewrites that id).
  if (credentialTargetDeviceId(input.token) === hardwareDeviceId) return { state: "ok" };
  // Both the credential's claimed target and the configured id are evidence:
  // a copied config keeps the old computer's bridgeId even when its token is
  // an older unscoped credential that would otherwise be renamed below.
  for (const stored of [credentialTargetDeviceId(input.token), input.accountDeviceId?.trim()]) {
    if (isHardwareShapedDeviceId(stored) && stored !== hardwareDeviceId) {
      return { state: "reenrollment_required", storedDeviceId: stored, hardwareDeviceId };
    }
  }
  return { state: "ok" };
}

/** Local compatibility hint, never token verification or authorization.
 * Scoped pairing cannot silently change its claimed computer. Explicit pairing
 * on the physical Mac must mint a matching credential before that migration.
 * A copied id of ANOTHER computer is not renamed here: `checkCopiedIdentity`
 * refuses to connect with it and re-enrollment mints this computer's own.
 */
export function bridgeAccountDeviceId(existing: string | undefined, token: string | undefined, machineId: string | null, fallback = existing): string | undefined {
  try {
    const parts = token?.split(".") ?? [];
    if (parts[0] === "pbt" && parts.length === 3) {
      const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
      if (payload && typeof payload === "object" && "jti" in payload) {
        if ("targetDeviceId" in payload && typeof payload.targetDeviceId === "string" && payload.targetDeviceId.length > 0) {
          return payload.targetDeviceId;
        }
        if (existing) return existing;
      }
    }
  } catch { return existing; }
  return hardwareAccountDeviceId(machineId) ?? fallback;
}
