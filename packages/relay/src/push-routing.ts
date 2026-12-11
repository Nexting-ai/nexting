/**
 * Push registration frames between a phone and its computer's bridge
 * (packages/bridge/cc-bridge/src/selfhost/push-protocol.ts). The relay routes them
 * exactly like the sequence exchange: same scope fields, admitted only for
 * the authenticated sender and a ready bridge that advertises support. The
 * payloads are sealed end to end; this service never sees an APNs token and
 * never calls a push gateway.
 */
export const PUSH_REGISTRATION = "selfhost-push-v1";
const PHONE_TYPES = new Set(["selfhost_push_begin", "selfhost_push_register", "selfhost_push_unregister"]);
const BRIDGE_TYPES = new Set(["selfhost_push_challenge", "selfhost_push_result"]);
export const isPushType = (value: unknown): boolean => typeof value === "string" && (PHONE_TYPES.has(value) || BRIDGE_TYPES.has(value));
export const isPhonePushType = (value: unknown): boolean => typeof value === "string" && PHONE_TYPES.has(value);
export const isBridgePushType = (value: unknown): boolean => typeof value === "string" && BRIDGE_TYPES.has(value);
