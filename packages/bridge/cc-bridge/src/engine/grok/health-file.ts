import { bridgeStateDir } from "../../bridge-profile.js";
/** Grok runs as its own CLI service (not a Desktop Bridge worker), so its
 * Cloud transport reason is published as a small local file the desktop App
 * reads: `~/.nexting/grok-bridge-health.json`. Same reason codes and check
 * shape as the Desktop Bridge health snapshot (I2); never a token, proxy
 * address, path or stderr. Written atomically; best-effort. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GrokTransportState } from "./runtime.js";

export const GROK_HEALTH_FILE = "grok-bridge-health.json";

export type GrokHealthReason =
  | "CLOUD_CONNECTING"
  | "CLOUD_NETWORK_UNREACHABLE"
  | "TLS_INTERCEPTED"
  | "SERVER_UNAVAILABLE"
  | "DEVICE_SIGNED_OUT"
  | "CREDENTIAL_MISSING"
  | "CREDENTIAL_REJECTED"
  | "UPGRADE_REQUIRED"
  | "DEVICE_IN_USE_ELSEWHERE"
  | "DEVICE_REENROLLMENT_REQUIRED";

export type GrokHealthFile = {
  schemaVersion: 1;
  engine: "grok";
  generatedAt: string;
  pid: number;
  /** "running": still dialing / connected. "stopped": this service will not
   * dial again until it is restarted (rejected credential, missing token).
   * "stood_down": a newer generation took over (4014); not a failure. */
  service: "running" | "stopped" | "stood_down";
  reasonCode?: GrokHealthReason;
  cloud: {
    state: "unknown" | "ok" | "checking" | "warning" | "error";
    reasonCode?: GrokHealthReason;
    details?: Record<string, string | number | boolean | null>;
  };
};

export function grokHealthFromTransport(
  state: GrokTransportState,
  now = new Date().toISOString(),
  pid = process.pid,
): GrokHealthFile {
  const base = { schemaVersion: 1 as const, engine: "grok" as const, generatedAt: now, pid };
  switch (state.state) {
    case "stood_down":
      // The newer generation owns Cloud health; this process says nothing about it.
      return { ...base, service: "stood_down", cloud: { state: "unknown" } };
    case "connected":
      return { ...base, service: "running", cloud: { state: "ok" } };
    case "connecting":
      return { ...base, service: "running", reasonCode: "CLOUD_CONNECTING", cloud: { state: "checking", reasonCode: "CLOUD_CONNECTING" } };
    case "revoked":
      return { ...base, service: "stopped", reasonCode: "CREDENTIAL_REJECTED", cloud: { state: "error", reasonCode: "CREDENTIAL_REJECTED", details: { rejection: state.rejection } } };
    case "credential_rejected":
      return { ...base, service: "running", reasonCode: "CREDENTIAL_REJECTED", cloud: { state: "error", reasonCode: "CREDENTIAL_REJECTED", details: { rejection: state.rejection } } };
    case "upgrade_required":
      return { ...base, service: "running", reasonCode: "UPGRADE_REQUIRED", cloud: { state: "error", reasonCode: "UPGRADE_REQUIRED" } };
    case "device_in_use_elsewhere":
      return { ...base, service: "running", reasonCode: "DEVICE_IN_USE_ELSEWHERE", cloud: { state: "error", reasonCode: "DEVICE_IN_USE_ELSEWHERE" } };
    case "disconnected": {
      const reasonCode =
        state.cause === "tls_intercepted"
          ? "TLS_INTERCEPTED"
          : state.cause === "server_unavailable"
            ? "SERVER_UNAVAILABLE"
            : state.cause === "device_signed_out"
              ? "DEVICE_SIGNED_OUT"
              : "CLOUD_NETWORK_UNREACHABLE";
      return { ...base, service: "running", reasonCode, cloud: { state: reasonCode === "TLS_INTERCEPTED" ? "error" : "warning", reasonCode } };
    }
  }
}

/** Static startup refusals that end the service without dialing. */
export function grokStoppedHealth(
  reasonCode: "CREDENTIAL_MISSING" | "DEVICE_REENROLLMENT_REQUIRED",
  now = new Date().toISOString(),
  pid = process.pid,
): GrokHealthFile {
  return { schemaVersion: 1, engine: "grok", generatedAt: now, pid, service: "stopped", reasonCode, cloud: { state: "error", reasonCode } };
}

export function writeGrokHealthFile(health: GrokHealthFile, home = os.homedir()): void {
  const directory = path.join(bridgeStateDir(home));
  const target = path.join(directory, GROK_HEALTH_FILE);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, `${JSON.stringify(health)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best-effort */ }
  }
}
