/**
 * The whole public contract of the push gateway. Requests are checked field
 * by field and unknown fields are refused, so nothing beyond what is listed
 * here can reach Apple: no conversation text, paths, tool input or diffs.
 */
export const APNS_TOPIC = "ai.nexting.opensource.sessions";
export const NOTIFICATION_KINDS = ["done", "needs_approval"] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];
export const ENGINES = ["cc", "codex", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] as const;
export type Engine = typeof ENGINES[number];
export const COMPUTER_LABEL_MAX = 40;
export const SESSION_TITLE_MAX = 80;

export type ApnsEnvironment = "sandbox" | "production";
export type DeviceRegistrationInput = { deviceId: string; platform: "ios"; token: string; apnsEnvironment: ApnsEnvironment };
export type Notification = {
  kind: NotificationKind;
  computerLabel: string;
  sessionTitle?: string;
  /** Opaque identifiers so a tap opens the same conversation. Not content. */
  engine?: Engine;
  sessionId?: string;
};
export type SendInput = { registrationIds: string[]; notification: Notification };

export class ContractError extends Error {
  constructor(readonly code: string) { super(code); }
}

type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
function exactKeys(value: Json, required: string[], optional: string[] = []): void {
  for (const key of required) if (!(key in value)) throw new ContractError("field_missing");
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw new ContractError("field_unknown");
}
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REGISTRATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** APNs device tokens are hex; Apple documents them as variable length. */
const TOKEN = /^[0-9a-f]{64,200}$/;
// Bidirectional overrides and control characters could make a lock-screen
// line read differently from what it is.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

/** Unicode scalars, the unit Swift and the design both count. */
export function scalarLength(value: string): number { return [...value].length; }

function text(value: unknown, max: number, code: string): string {
  if (typeof value !== "string") throw new ContractError(code);
  const trimmed = value.trim();
  if (!trimmed || scalarLength(trimmed) > max || UNSAFE_TEXT.test(trimmed) || trimmed.startsWith("e2e:")) throw new ContractError(code);
  return trimmed;
}

export function isRegistrationId(value: unknown): value is string { return typeof value === "string" && REGISTRATION_ID.test(value); }

export function parseDeviceRegistration(body: unknown): DeviceRegistrationInput {
  if (!record(body)) throw new ContractError("body_invalid");
  exactKeys(body, ["v", "deviceId", "platform", "token", "apnsEnvironment"]);
  if (body.v !== 1) throw new ContractError("version_unsupported");
  if (typeof body.deviceId !== "string" || !IDENTIFIER.test(body.deviceId)) throw new ContractError("device_id_invalid");
  // APNs only. FCM would need a second provider credential in the deployment.
  if (body.platform !== "ios") throw new ContractError("platform_unsupported");
  if (typeof body.token !== "string" || !TOKEN.test(body.token) || body.token.length % 2 !== 0) throw new ContractError("token_invalid");
  if (body.apnsEnvironment !== "sandbox" && body.apnsEnvironment !== "production") throw new ContractError("apns_environment_invalid");
  return { deviceId: body.deviceId, platform: "ios", token: body.token, apnsEnvironment: body.apnsEnvironment };
}

export function parseSend(body: unknown, maxRegistrationIds: number): SendInput {
  if (!record(body)) throw new ContractError("body_invalid");
  exactKeys(body, ["v", "registrationIds", "notification"]);
  if (body.v !== 1) throw new ContractError("version_unsupported");
  const ids = body.registrationIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > maxRegistrationIds || !ids.every(isRegistrationId) || new Set(ids).size !== ids.length) {
    throw new ContractError("registration_ids_invalid");
  }
  const raw = body.notification;
  if (!record(raw)) throw new ContractError("notification_invalid");
  exactKeys(raw, ["kind", "computerLabel"], ["sessionTitle", "engine", "sessionId"]);
  if (!NOTIFICATION_KINDS.includes(raw.kind as NotificationKind)) throw new ContractError("kind_invalid");
  const notification: Notification = {
    kind: raw.kind as NotificationKind,
    computerLabel: text(raw.computerLabel, COMPUTER_LABEL_MAX, "computer_label_invalid"),
  };
  if (raw.sessionTitle !== undefined) notification.sessionTitle = text(raw.sessionTitle, SESSION_TITLE_MAX, "session_title_invalid");
  if ((raw.engine === undefined) !== (raw.sessionId === undefined)) throw new ContractError("route_invalid");
  if (raw.engine !== undefined) {
    if (!ENGINES.includes(raw.engine as Engine) || typeof raw.sessionId !== "string" || !IDENTIFIER.test(raw.sessionId)) throw new ContractError("route_invalid");
    notification.engine = raw.engine as Engine;
    notification.sessionId = raw.sessionId;
  }
  return { registrationIds: ids as string[], notification };
}

export function parseChallengeRequest(body: unknown): { hostPublicKeyB64: string } {
  if (!record(body)) throw new ContractError("body_invalid");
  exactKeys(body, ["v", "hostPublicKeyB64"]);
  if (body.v !== 1 || typeof body.hostPublicKeyB64 !== "string") throw new ContractError("challenge_request_invalid");
  return { hostPublicKeyB64: body.hostPublicKeyB64 };
}

export function parseSessionRequest(body: unknown): { challengeId: string; proofB64: string } {
  if (!record(body)) throw new ContractError("body_invalid");
  exactKeys(body, ["v", "challengeId", "proofB64"]);
  if (body.v !== 1 || !isRegistrationId(body.challengeId) || typeof body.proofB64 !== "string" || body.proofB64.length > 64) {
    throw new ContractError("session_request_invalid");
  }
  return { challengeId: body.challengeId, proofB64: body.proofB64 };
}

/** The alert Apple shows. Text is chosen by the phone's own language through
 * the app's Localizable.strings; `body` is an English fallback for tools. */
export function apnsPayload(notification: Notification, computerId: string): Json {
  const titled = notification.sessionTitle !== undefined;
  const key = (notification.kind === "done" ? "PUSH_DONE" : "PUSH_NEEDS_APPROVAL") + (titled ? "_TITLED" : "");
  const english = notification.kind === "done"
    ? (titled ? `“${notification.sessionTitle}” finished` : "Finished")
    : (titled ? `“${notification.sessionTitle}” needs your approval` : "Needs your approval");
  return {
    aps: {
      alert: { title: notification.computerLabel, body: english, "loc-key": key, ...(titled ? { "loc-args": [notification.sessionTitle] } : {}) },
      sound: "default",
      "thread-id": computerId,
    },
    nexting: {
      v: 1, kind: notification.kind, computerId,
      ...(notification.engine ? { engine: notification.engine, sessionId: notification.sessionId } : {}),
    },
  };
}
