import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { APNS_TOPIC, apnsPayload, type ApnsEnvironment, type Notification } from "./contract.js";

export type ApnsCredentials = { keyPem: string; keyId: string; teamId: string };
export type ApnsRequest = { host: string; path: string; headers: Record<string, string>; body: string };
export type ApnsResponse = { status: number; body: string };
/** Injected so tests use a fake; production uses createHttp2Transport. */
export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResponse>;
export type ApnsOutcome = { status: "sent" } | { status: "dead"; reason: string } | { status: "error"; reason: string };

const HOSTS: Record<ApnsEnvironment, string> = { production: "api.push.apple.com", sandbox: "api.sandbox.push.apple.com" };
/** The token will never be delivered again for this topic. */
const DEAD_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);
// Apple rejects a provider token older than an hour and throttles reissue
// more often than every 20 minutes.
const TOKEN_ROTATION_MS = 50 * 60 * 1000;

/** Key, Key ID and Team ID are one credential: refuse to start with a partial
 * set rather than fail every send later. */
export function readApnsCredentials(env: NodeJS.ProcessEnv, readFile: (file: string) => string): ApnsCredentials {
  const keyPem = env.NEXTING_PUSH_APNS_KEY || (env.NEXTING_PUSH_APNS_KEY_FILE ? readFile(env.NEXTING_PUSH_APNS_KEY_FILE) : "");
  const keyId = env.NEXTING_PUSH_APNS_KEY_ID ?? "", teamId = env.NEXTING_PUSH_APNS_TEAM_ID ?? "";
  if (!keyPem || !keyId || !teamId) {
    throw new Error("APNs key (NEXTING_PUSH_APNS_KEY or NEXTING_PUSH_APNS_KEY_FILE), NEXTING_PUSH_APNS_KEY_ID and NEXTING_PUSH_APNS_TEAM_ID are all required");
  }
  if (!/^[A-Z0-9]{10}$/.test(keyId) || !/^[A-Z0-9]{10}$/.test(teamId)) throw new Error("APNs Key ID and Team ID are 10 uppercase letters or digits");
  if (!keyPem.includes("-----BEGIN")) throw new Error("The APNs key must be the PEM text of the .p8 file");
  // Fail now on an unreadable key, not on the first notification.
  const key = createPrivateKey(keyPem);
  if (key.asymmetricKeyType !== "ec") throw new Error("The APNs key must be an EC P-256 key");
  return { keyPem, keyId, teamId };
}

class ProviderToken {
  private readonly key: KeyObject;
  private cached?: { token: string; issuedAt: number };
  constructor(private readonly credentials: ApnsCredentials, private readonly now: () => number) { this.key = createPrivateKey(credentials.keyPem); }
  value(): string {
    const now = this.now();
    if (this.cached && now - this.cached.issuedAt < TOKEN_ROTATION_MS) return this.cached.token;
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${part({ alg: "ES256", kid: this.credentials.keyId })}.${part({ iss: this.credentials.teamId, iat: Math.floor(now / 1000) })}`;
    // ES256 needs raw r||s, not DER.
    const signature = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.cached = { token: `${input}.${signature}`, issuedAt: now };
    return this.cached.token;
  }
}

export class ApnsClient {
  private readonly token: ProviderToken;
  constructor(credentials: ApnsCredentials, private readonly transport: ApnsTransport, private readonly now: () => number = Date.now) {
    this.token = new ProviderToken(credentials, now);
  }
  async send(device: { token: string; apnsEnvironment: ApnsEnvironment }, notification: Notification, computerId: string, ttlSeconds: number): Promise<ApnsOutcome> {
    // Same conversation and kind replace each other on the lock screen.
    const collapse = createHash("sha256").update(JSON.stringify([computerId, notification.kind, notification.engine ?? "", notification.sessionId ?? ""])).digest("base64url").slice(0, 32);
    let response: ApnsResponse;
    try {
      response = await this.transport({
        host: HOSTS[device.apnsEnvironment],
        path: `/3/device/${device.token}`,
        headers: {
          authorization: `bearer ${this.token.value()}`,
          "apns-topic": APNS_TOPIC,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(this.now() / 1000) + ttlSeconds),
          "apns-collapse-id": collapse,
        },
        body: JSON.stringify(apnsPayload(notification, computerId)),
      });
    } catch (error) {
      return { status: "error", reason: error instanceof Error ? error.name : "TransportError" };
    }
    if (response.status === 200) return { status: "sent" };
    let reason = "unknown";
    try { const parsed = JSON.parse(response.body) as { reason?: unknown }; if (typeof parsed.reason === "string") reason = parsed.reason; } catch { reason = "unparseable"; }
    if (response.status === 410 || (response.status === 400 && DEAD_REASONS.has(reason))) return { status: "dead", reason };
    return { status: "error", reason };
  }
}

/** One HTTP/2 session per APNs host, reused until it closes. */
export function createHttp2Transport(timeoutMs = 10_000): ApnsTransport & { close(): void } {
  const sessions = new Map<string, ClientHttp2Session>();
  const sessionFor = (host: string): ClientHttp2Session => {
    const existing = sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = connect(`https://${host}`);
    const forget = () => { if (sessions.get(host) === session) sessions.delete(host); };
    session.on("error", forget); session.on("close", forget);
    session.unref();
    sessions.set(host, session);
    return session;
  };
  const transport = (request: ApnsRequest): Promise<ApnsResponse> => new Promise((resolve, reject) => {
    const stream = sessionFor(request.host).request({
      ...request.headers,
      [constants.HTTP2_HEADER_METHOD]: "POST",
      [constants.HTTP2_HEADER_PATH]: request.path,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(request.body)),
    });
    let status = 0, body = "";
    stream.setTimeout(timeoutMs, () => { stream.close(constants.NGHTTP2_CANCEL); const error = new Error("timeout"); error.name = "TimeoutError"; reject(error); });
    stream.on("response", headers => { status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 0); });
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { if (body.length < 4096) body += chunk; });
    stream.on("end", () => resolve({ status, body }));
    stream.on("error", reject);
    stream.end(request.body);
  });
  return Object.assign(transport, { close() { for (const session of sessions.values()) session.close(); sessions.clear(); } });
}
