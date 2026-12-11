import { ACP_ENGINES, SCHEDULER_CHANNEL } from "./agent-engines.js";
/** Non-business recovery. No session, operation, replay claim or model input. */
export const SEQUENCE_RECOVERY = "selfhost-sequence-v1";
export const SEQUENCE_RECOVERY_TIMEOUT_MS = 15_000;
// The receiver reserves 1024 values. Leave room for that reservation and the
// next allocation; an authenticated but exhausted counter still fails closed.
export const MAX_SEQUENCE_FLOOR = Number.MAX_SAFE_INTEGER - 1_024;
export const SEQUENCE_TYPES = ["selfhost_sequence_begin", "selfhost_sequence_challenge", "selfhost_sequence_confirm", "selfhost_sequence_floor"] as const;
export type SequenceType = typeof SEQUENCE_TYPES[number];
export type SequenceScope = {
  accountScope: string; engine: "cc" | "codex" | "cursor" | "grok" | typeof ACP_ENGINES[number] | typeof SCHEDULER_CHANNEL;
  bridgeId: string; sourceDeviceId: string; senderDeviceId: string;
  bridgeEpoch: string; peerRevision: number; requestId: string;
};
export type SequenceFrame = SequenceScope & { type: SequenceType; version: 1; payload: string };
const fields = ["accountScope", "engine", "bridgeId", "sourceDeviceId", "senderDeviceId", "bridgeEpoch", "peerRevision", "requestId"] as const;
const token = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/.test(value);
export function isSequenceType(type: unknown): type is SequenceType {
  return typeof type === "string" && SEQUENCE_TYPES.some(item => item === type);
}
export function sequenceScopeKey(scope: SequenceScope): string {
  if (!fields.every(key => key === "peerRevision" ? Number.isSafeInteger(scope[key]) && scope[key] >= 0 : token(scope[key]))
    || !["cc", "codex", "cursor", "grok", ...ACP_ENGINES, SCHEDULER_CHANNEL].includes(scope.engine)) throw new Error("selfhost_sequence_scope_invalid");
  return JSON.stringify([SEQUENCE_RECOVERY, ...fields.map(key => scope[key])]);
}
export function sequenceAAD(scope: SequenceScope, stage: "begin-wrap" | "peer-wrap" | "challenge" | "confirm" | "floor"): string {
  return `${stage}:${sequenceScopeKey(scope)}`;
}
export function parseSequenceFrame(value: unknown): SequenceFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("selfhost_sequence_frame_invalid");
  const frame = value as Record<string, unknown>;
  if (!isSequenceType(frame.type) || frame.version !== 1 || typeof frame.payload !== "string" || frame.payload.length > 2048
    || !Object.keys(frame).every(key => key === "type" || key === "version" || key === "payload" || fields.some(field => key === field)))
    throw new Error("selfhost_sequence_frame_invalid");
  const parsed = frame as SequenceFrame;
  sequenceScopeKey(parsed);
  return parsed;
}
export function sequenceFrame(type: SequenceType, scope: SequenceScope, payload: string): SequenceFrame {
  return parseSequenceFrame({ ...Object.fromEntries(fields.map(key => [key, scope[key]])), type, version: 1, payload });
}
export function validSequenceFloor(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= MAX_SEQUENCE_FLOOR;
}
