import { ACP_ENGINES, SCHEDULER_CHANNEL } from "./agent-engines.js";
/**
 * Phone -> computer push registration, over the relay, end to end.
 *
 * The relay routes these frames like the sequence exchange and can read none
 * of their payloads. Four messages, all bound to the same scope:
 *
 *   phone  selfhost_push_begin       wrap(clientSecret -> bridge identity key)
 *   bridge selfhost_push_challenge   seal(wrap(peerSecret -> phone's registered key), clientSecret)
 *   phone  selfhost_push_register    seal(registration JSON, peerSecret)   (or _unregister)
 *   bridge selfhost_push_result      seal({ state }, clientSecret)
 *
 * Only the holder of the phone's registered device key can open peerSecret,
 * so the relay cannot register its own APNs token in a phone's name, and only
 * the bridge can open clientSecret, so it cannot read the token either.
 * Pure module: the browser/JavaScriptCore client imports it too.
 */
export const PUSH_REGISTRATION = "selfhost-push-v1";
export const PUSH_EXCHANGE_TIMEOUT_MS = 15_000;
/** The only app Nexting's push gateway can deliver to (its APNs topic). */
export const OFFICIAL_PUSH_BUNDLE_ID = "ai.nexting.opensource.sessions";
export const PUSH_TYPES = ["selfhost_push_begin", "selfhost_push_challenge", "selfhost_push_register", "selfhost_push_unregister", "selfhost_push_result"] as const;
export type PushType = typeof PUSH_TYPES[number];
export type PushScope = {
  accountScope: string; engine: "cc" | "codex" | "cursor" | "grok" | typeof ACP_ENGINES[number] | typeof SCHEDULER_CHANNEL;
  bridgeId: string; sourceDeviceId: string; senderDeviceId: string;
  bridgeEpoch: string; peerRevision: number; requestId: string;
};
export type PushFrame = PushScope & { type: PushType; version: 1; payload: string };
export type PushStage = "begin-wrap" | "peer-wrap" | "challenge" | "register" | "unregister" | "result";
/** What the computer did with a registration. */
export type PushResultState = "registered" | "unregistered" | "unsupported_app" | "self_hosted" | "unavailable";
export const PUSH_RESULT_STATES: readonly PushResultState[] = ["registered", "unregistered", "unsupported_app", "self_hosted", "unavailable"];
export type PushRegistration = {
  deviceId: string; token: string; apnsEnvironment: "sandbox" | "production"; bundleId: string; titleEnabled: boolean;
};

const fields = ["accountScope", "engine", "bridgeId", "sourceDeviceId", "senderDeviceId", "bridgeEpoch", "peerRevision", "requestId"] as const;
const token = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function isPushType(type: unknown): type is PushType {
  return typeof type === "string" && PUSH_TYPES.some(item => item === type);
}
export function pushScopeKey(scope: PushScope): string {
  if (!fields.every(key => key === "peerRevision" ? Number.isSafeInteger(scope[key]) && scope[key] >= 0 : token(scope[key]))
    || !["cc", "codex", "cursor", "grok", ...ACP_ENGINES, SCHEDULER_CHANNEL].includes(scope.engine)) throw new Error("selfhost_push_scope_invalid");
  return JSON.stringify([PUSH_REGISTRATION, ...fields.map(key => scope[key])]);
}
export function pushAAD(scope: PushScope, stage: PushStage): string { return `push:${stage}:${pushScopeKey(scope)}`; }
export function parsePushFrame(value: unknown): PushFrame {
  if (!record(value)) throw new Error("selfhost_push_frame_invalid");
  if (!isPushType(value.type) || value.version !== 1 || typeof value.payload !== "string" || value.payload.length > 2048
    || !Object.keys(value).every(key => key === "type" || key === "version" || key === "payload" || fields.some(field => key === field)))
    throw new Error("selfhost_push_frame_invalid");
  const frame = value as PushFrame;
  pushScopeKey(frame);
  return frame;
}
export function pushFrame(type: PushType, scope: PushScope, payload: string): PushFrame {
  return parsePushFrame({ ...Object.fromEntries(fields.map(key => [key, scope[key]])), type, version: 1, payload });
}

/** Strict: exactly these fields; the token is lowercase hex as APNs gives it. */
export function parsePushRegistration(value: unknown, senderDeviceId: string): PushRegistration {
  if (!record(value)) throw new Error("selfhost_push_registration_invalid");
  const keys = ["deviceId", "token", "apnsEnvironment", "bundleId", "titleEnabled"];
  if (Object.keys(value).length !== keys.length || !keys.every(key => key in value)) throw new Error("selfhost_push_registration_invalid");
  if (value.deviceId !== senderDeviceId || typeof value.token !== "string" || !/^[0-9a-f]{64,200}$/.test(value.token) || value.token.length % 2
    || (value.apnsEnvironment !== "sandbox" && value.apnsEnvironment !== "production")
    || typeof value.bundleId !== "string" || !/^[A-Za-z0-9.-]{1,155}$/.test(value.bundleId) || typeof value.titleEnabled !== "boolean") {
    throw new Error("selfhost_push_registration_invalid");
  }
  return { deviceId: value.deviceId, token: value.token, apnsEnvironment: value.apnsEnvironment, bundleId: value.bundleId, titleEnabled: value.titleEnabled };
}
export function parsePushUnregistration(value: unknown, senderDeviceId: string): { deviceId: string } {
  if (!record(value) || Object.keys(value).length !== 1 || value.deviceId !== senderDeviceId) throw new Error("selfhost_push_registration_invalid");
  return { deviceId: senderDeviceId };
}
export function parsePushResult(value: unknown): PushResultState {
  if (!record(value) || Object.keys(value).length !== 1 || !PUSH_RESULT_STATES.includes(value.state as PushResultState)) throw new Error("selfhost_push_result_invalid");
  return value.state as PushResultState;
}
