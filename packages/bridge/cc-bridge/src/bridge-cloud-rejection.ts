/** Cloud's authoritative answers about a bridge credential, and how a failed
 * dial is told apart from an intercepted one. Shared by the Claude/Codex,
 * Cursor and Grok runtimes so every engine reports the same reasons.
 *
 * The bridge only classifies; it never changes the credential, the network or
 * the pinning policy because of what it reads here. */

export const CLOUD_REJECTIONS = [
  "credential_invalid",
  "credential_expired",
  "credential_revoked",
  "credential_superseded",
  "credential_claimed_elsewhere",
  "device_revoked",
  "device_signed_out",
  "target_mismatch",
  "engine_mismatch",
  "binding_revoked",
] as const;
export type CloudRejection = (typeof CLOUD_REJECTIONS)[number];

export type BridgeEngineKind = "cc" | "codex" | "cursor" | "grok";

/** Token-level rejection close code per engine (codes are historical and
 * unchanged; newer Cloud adds a reason string). */
export const CREDENTIAL_INVALID_CLOSE_CODE: Record<BridgeEngineKind, number> = {
  cc: 4003,
  codex: 4003,
  cursor: 4001,
  grok: 4401,
};
/** Claim failure: binding revoked / credential no longer claimable. */
export const CREDENTIAL_CLAIM_CLOSE_CODE = 4012;
/** Cloud requires a newer bridge. */
export const UPGRADE_REQUIRED_CLOSE_CODE = 4013;

function reasonText(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Uint8Array) return Buffer.from(reason).toString("utf8");
  return "";
}

/** A known I1 reason string, or `fallback` for older Cloud / unknown text. */
export function parseCloudRejection(
  reason: unknown,
  fallback: CloudRejection,
): CloudRejection {
  const text = reasonText(reason).trim();
  return (CLOUD_REJECTIONS as readonly string[]).includes(text)
    ? (text as CloudRejection)
    : fallback;
}

export type CloudCloseClassification =
  | {
      kind: "credential_rejected";
      rejection: CloudRejection;
      /** 4012: Cloud will not accept this credential again; stop dialing. */
      terminal: boolean;
    }
  | { kind: "upgrade_required" }
  | { kind: "other" };

/** Older Cloud without reason strings: 4012 → binding_revoked, token-level
 * code → credential_invalid. */
export function classifyCloudClose(
  engine: BridgeEngineKind,
  code: number,
  reason?: unknown,
): CloudCloseClassification {
  if (code === CREDENTIAL_CLAIM_CLOSE_CODE) {
    // Sign-out is not a credential rejection: an older Cloud build may still
    // send it with 4012; it is reported and retried like the 1013 sign-out
    // (closeCause), never as CREDENTIAL_REJECTED.
    if (isSignedOut(reason)) return { kind: "other" };
    return {
      kind: "credential_rejected",
      rejection: parseCloudRejection(reason, "binding_revoked"),
      terminal: true,
    };
  }
  if (code === CREDENTIAL_INVALID_CLOSE_CODE[engine])
    return {
      kind: "credential_rejected",
      rejection: parseCloudRejection(reason, "credential_invalid"),
      terminal: false,
    };
  if (code === UPGRADE_REQUIRED_CLOSE_CODE) return { kind: "upgrade_required" };
  return { kind: "other" };
}

/** `server_unavailable`: Cloud answered but cannot serve right now (close
 * 1013, or a 5xx to the WebSocket upgrade). `device_signed_out`: the same
 * 1013 because this computer's account signed out. Retry/backoff is
 * unchanged for both, and the credential is kept. */
export type CloudDialCause = "tls_intercepted" | "network_unreachable" | "server_unavailable" | "device_signed_out";

export const SERVER_UNAVAILABLE_CLOSE_CODE = 1013;
export const DEVICE_SIGNED_OUT_REASON = "device_signed_out";

function isSignedOut(reason: unknown): boolean {
  return reasonText(reason).trim() === DEVICE_SIGNED_OUT_REASON;
}

/** Cause for a close after the socket opened: 1013, and the sign-out that
 * an older Cloud sends with 4012. */
export function closeCause(code: number, reason?: unknown): CloudDialCause | undefined {
  if (code === CREDENTIAL_CLAIM_CLOSE_CODE) return isSignedOut(reason) ? "device_signed_out" : undefined;
  if (code !== SERVER_UNAVAILABLE_CLOSE_CODE) return undefined;
  return isSignedOut(reason) ? "device_signed_out" : "server_unavailable";
}

/** The close code that decides reconnect: a sign-out sent with 4012 (older
 * Cloud) reconnects like the 1013 sign-out instead of stopping for good. */
export function reconnectCloseCode(code: number, reason?: unknown): number {
  return code === CREDENTIAL_CLAIM_CLOSE_CODE && isSignedOut(reason) ? SERVER_UNAVAILABLE_CLOSE_CODE : code;
}

const TLS_TRUST_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "CERT_SIGNATURE_FAILURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** A dial that met a certificate which is not Nexting's (pin or OS trust)
 * is interception, not an unreachable network. The verified origin dial
 * marks it with `originTrustRejected`; a plain TLS dial carries the OpenSSL
 * verification code. Everything else (DNS, TCP, proxy, timeout) is network. */
export function classifyCloudDialError(error: unknown, depth = 0): CloudDialCause {
  if (!error || typeof error !== "object" || depth > 4) return "network_unreachable";
  const record = error as { originTrustRejected?: unknown; code?: unknown; cause?: unknown };
  if (record.originTrustRejected === true) return "tls_intercepted";
  // ws: "Unexpected server response: 503" when the upgrade gets a 5xx.
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string" && /^Unexpected server response: 5\d\d\b/.test(message))
    return "server_unavailable";
  if (typeof record.code === "string" && TLS_TRUST_CODES.has(record.code))
    return "tls_intercepted";
  if (record.cause && record.cause !== error) return classifyCloudDialError(record.cause, depth + 1);
  return "network_unreachable";
}
