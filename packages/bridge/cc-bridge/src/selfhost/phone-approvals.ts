// Hosted relay: the computer, not the relay, decides which phones receive
// session keys and may open new sessions. The launcher keeps a local list of
// phones that proved, with the secret from this computer's pairing code, that
// they own a device key; it names that file in this variable for the bridges.
// Without the variable (self-hosted relay) nothing changes.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

export const APPROVED_PHONES_ENV = "NEXTING_SELF_HOSTED_APPROVED_PHONES";
export const PHONE_APPROVAL_INFO = "nexting-agent-control phone approval v1";
export const PHONE_BOOTSTRAP_INFO = "nexting-agent-control phone bootstrap v1";

export type ApprovedPhone = { pairingId: string; bootstrapKey: string; engines: Record<string, string>; approvedAt: number };
export type ApprovedPhones = { version: 1; computerId: string; devices: Record<string, ApprovedPhone> };

/** HKDF-SHA-256(secret, info) as the HMAC key, HMAC-SHA-256 over `message`, base64url. */
export function pairingKey(secret: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
}
export function pairingMac(key: Buffer, message: string): string {
  return createHmac("sha256", key).update(message).digest("base64url");
}
export function approvalMessage(computerId: string, deviceId: string, engine: string, publicKey: string): string {
  return JSON.stringify(["nac-phone-approval-v1", computerId, deviceId, engine, publicKey]);
}
export function bootstrapMessage(computerId: string, engine: string, deviceId: string, sessionId: string, keyEpoch: number, wrappedCek: string): string {
  return JSON.stringify(["nac-phone-bootstrap-v1", computerId, engine, deviceId, sessionId, keyEpoch, wrappedCek]);
}
export function macMatches(expected: string, actual: unknown): boolean {
  return typeof actual === "string" && actual.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

export function phoneApprovalsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env[APPROVED_PHONES_ENV];
}
/** The current list, read on every use (it is small and the launcher may
 * change it at any time). Unreadable or malformed means nobody is approved. */
export function readApprovedPhones(env: NodeJS.ProcessEnv = process.env): ApprovedPhones | null {
  const file = env[APPROVED_PHONES_ENV];
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as ApprovedPhones;
    if (value?.version !== 1 || typeof value.computerId !== "string" || !value.devices || typeof value.devices !== "object") throw new Error("invalid");
    return value;
  } catch { return { version: 1, computerId: "", devices: {} }; }
}

let ignoredLogged = "";
/** Peers from the relay's directory, keeping only phones this computer
 * approved for `engine` with exactly that key. Other entries are dropped and
 * counted (never named) in the log. */
export function approvedPeers<T extends { deviceId: string; publicKey: string }>(engine: string, peers: readonly T[], log: (line: string) => void = line => console.error(line), env: NodeJS.ProcessEnv = process.env): T[] {
  const approved = readApprovedPhones(env);
  if (!approved) return [...peers];
  const kept = peers.filter(peer => Object.hasOwn(approved.devices, peer.deviceId) && approved.devices[peer.deviceId]!.engines[engine] === peer.publicKey);
  const ignored = peers.length - kept.length;
  const note = `${engine}:${ignored}`;
  if (ignored && note !== ignoredLogged) log(`selfhost_unapproved_phones_ignored engine=${engine} count=${ignored}`);
  ignoredLogged = ignored ? note : "";
  return kept;
}
/** A phone-supplied session key (atomic create) is accepted only from an
 * approved phone, with a MAC only the paired phone can make. */
export function bootstrapAllowed(engine: string, frame: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): boolean {
  const approved = readApprovedPhones(env);
  if (!approved) return true;
  const deviceId = frame.e2eSenderDeviceId;
  const sessionId = typeof frame.provisionalSessionId === "string" ? frame.provisionalSessionId : frame.sessionId;
  if (typeof deviceId !== "string" || typeof sessionId !== "string" || typeof frame.wrappedCek !== "string" || !Number.isSafeInteger(frame.keyEpoch)) return false;
  const phone = Object.hasOwn(approved.devices, deviceId) ? approved.devices[deviceId] : undefined;
  if (!phone?.engines[engine] || !approved.computerId) return false;
  const expected = pairingMac(Buffer.from(phone.bootstrapKey, "base64url"), bootstrapMessage(approved.computerId, engine, deviceId, sessionId, Number(frame.keyEpoch), frame.wrappedCek));
  return macMatches(expected, frame.e2eBootstrapAuth);
}
