import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { issueChallenge, proofDigest } from "./challenge.js";
import { ContractError, isRegistrationId, parseChallengeRequest, parseDeviceRegistration, parseSend, parseSessionRequest } from "./contract.js";
import { decodeCanonicalBase64 } from "./identity.js";
import type { PushLimits } from "./limits.js";
import { PushObservability } from "./observability.js";
import type { ApnsClient } from "./apns.js";
import { publicDevice, type PushStore } from "./store.js";

export type PushServerOptions = {
  store: PushStore;
  apns: Pick<ApnsClient, "send">;
  limits: PushLimits;
  /** The origin computers call, bound into every challenge transcript. */
  publicOrigin: string;
  observability?: PushObservability;
  /** Header with the client address, trusted only from a loopback peer or
   * one of trustedProxies (the reverse proxy in front of the gateway). */
  clientIpHeader?: string;
  trustedProxies?: string[];
  now?: () => number;
};

class HttpError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
const tokenHash = (token: string) => createHash("sha256").update(token).digest("base64url");
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Fixed-window counters kept in memory per process. */
class WindowLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly max: number, private readonly windowMs: number) {}
  allow(key: string, now: number): boolean {
    let entry = this.windows.get(key);
    if (!entry || entry.resetAt <= now) {
      if (this.windows.size >= 10_000) for (const [name, value] of this.windows) if (value.resetAt <= now) this.windows.delete(name);
      if (this.windows.size >= 10_000) this.windows.delete(this.windows.keys().next().value!);
      entry = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, entry);
    }
    return ++entry.count <= this.max;
  }
}

export function createPushHandler(options: PushServerOptions) {
  const { store, apns, limits } = options;
  const now = options.now ?? Date.now;
  const observability = options.observability ?? new PushObservability();
  const unauthenticated = new WindowLimiter(limits.unauthenticatedPerMinutePerIp, 60_000);
  const authenticatedIp = new WindowLimiter(limits.authenticatedPerMinutePerIp, 60_000);
  const perComputer = new WindowLimiter(limits.authenticatedPerMinutePerComputer, 60_000);

  function clientIp(req: IncomingMessage): string {
    const peer = req.socket.remoteAddress ?? "unknown";
    const header = options.clientIpHeader ? req.headers[options.clientIpHeader.toLowerCase()] : undefined;
    const trusted = LOOPBACK.has(peer) || (options.trustedProxies ?? []).includes(peer.replace(/^::ffff:/, ""));
    // The proxy appends; the right-most entry is the one it saw.
    const forwarded = typeof header === "string" ? header.split(",").pop()!.trim() : "";
    return trusted && forwarded && forwarded.length <= 64 ? forwarded : peer;
  }
  async function body(req: IncomingMessage): Promise<unknown> {
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "json_required");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limits.maxBodyBytes) throw new HttpError(413, "body_too_large");
      chunks.push(chunk as Buffer);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "json_invalid"); }
  }
  async function authenticate(req: IncomingMessage, ip: string): Promise<string> {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) { observability.record("session_unauthorized"); throw new HttpError(401, "unauthorized"); }
    if (!authenticatedIp.allow(ip, now())) { observability.record("ip_rate_limited"); throw new HttpError(429, "rate_limited"); }
    const computerId = await store.findSession(tokenHash(token), now());
    if (!computerId) { observability.record("session_unauthorized"); throw new HttpError(401, "unauthorized"); }
    if (!perComputer.allow(computerId, now())) { observability.record("computer_rate_limited"); throw new HttpError(429, "rate_limited"); }
    return computerId;
  }
  const json = (res: ServerResponse, status: number, value?: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    const ip = clientIp(req);
    if (req.method === "GET" && url.pathname === "/health") { json(res, 200, { ok: true }); return; }

    if (req.method === "POST" && (url.pathname === "/v1/host/challenge" || url.pathname === "/v1/host/session")) {
      // Before any key generation or database work.
      if (!unauthenticated.allow(ip, now())) { observability.record("ip_rate_limited"); throw new HttpError(429, "rate_limited"); }
      if (url.pathname === "/v1/host/challenge") {
        const { hostPublicKeyB64 } = parseChallengeRequest(await body(req));
        const issued = issueChallenge(hostPublicKeyB64, options.publicOrigin, limits.challengeTtlMs, now());
        if (!issued) { observability.record("challenge_rejected"); throw new HttpError(400, "host_public_key_invalid"); }
        await store.putChallenge({ challengeId: issued.response.challengeId, computerId: issued.response.computerId, proofHash: issued.proofHash, expiresAt: issued.response.expiresAt });
        observability.record("challenge_issued");
        json(res, 200, issued.response);
        return;
      }
      const request = parseSessionRequest(await body(req));
      const proof = decodeCanonicalBase64(request.proofB64, 32);
      const consumed = await store.consumeChallenge(request.challengeId, proof ? proofDigest(proof) : "-", now());
      if (!consumed.ok) { observability.record("session_rejected"); throw new HttpError(401, consumed.reason === "expired" ? "challenge_expired" : "challenge_rejected"); }
      const sessionToken = randomBytes(32).toString("base64url");
      const expiresAt = now() + limits.sessionTtlMs;
      await store.putSession({ tokenHash: tokenHash(sessionToken), computerId: consumed.computerId, expiresAt });
      observability.record("session_issued");
      json(res, 200, { v: 1, sessionToken, computerId: consumed.computerId, expiresAt });
      return;
    }

    if (url.pathname === "/v1/devices" && req.method === "POST") {
      const computerId = await authenticate(req, ip);
      let input;
      try { input = parseDeviceRegistration(await body(req)); }
      catch (error) { observability.record("device_rejected"); throw error; }
      const result = await store.upsertDevice(computerId, input, limits.devicesPerComputer, now());
      if (!result.ok) { observability.record("device_rejected"); throw new HttpError(409, "device_capacity"); }
      observability.record("device_registered");
      json(res, result.created ? 201 : 200, { v: 1, registrationId: result.registrationId });
      return;
    }
    if (url.pathname === "/v1/devices" && req.method === "GET") {
      const computerId = await authenticate(req, ip);
      const devices = (await store.listDevices(computerId)).map(publicDevice);
      observability.record("device_listed");
      json(res, 200, { v: 1, devices });
      return;
    }
    const deletion = /^\/v1\/devices\/([^/]+)$/.exec(url.pathname);
    if (deletion && req.method === "DELETE") {
      const computerId = await authenticate(req, ip);
      if (!isRegistrationId(deletion[1])) throw new HttpError(404, "registration_not_found");
      // Only this computer's rows: another computer's id is simply not found.
      if (!await store.deleteDevice(computerId, deletion[1]!)) throw new HttpError(404, "registration_not_found");
      observability.record("device_deleted");
      json(res, 204);
      return;
    }
    if (url.pathname === "/v1/send" && req.method === "POST") {
      const computerId = await authenticate(req, ip);
      let input;
      try { input = parseSend(await body(req), limits.registrationIdsPerSend); }
      catch (error) { observability.record("send_rejected"); throw error; }
      const { notification } = input;
      const windowStart = Math.floor(now() / limits.eventWindowMs) * limits.eventWindowMs;
      // Charge first so concurrent sends cannot overrun the window; refund
      // when nothing reached Apple, so failures never burn the quota.
      if (!await store.chargeEvent(computerId, notification.kind, windowStart, limits.eventsPerWindow)) {
        observability.record("send_rate_limited");
        throw new HttpError(429, "notification_quota_exceeded");
      }
      let sent = 0;
      const results: { registrationId: string; status: "sent" | "dead" | "failed" | "unknown" }[] = [];
      try {
        const devices = await store.devicesForSend(computerId, input.registrationIds);
        const ttl = notification.kind === "done" ? limits.doneTtlSeconds : limits.approvalTtlSeconds;
        for (const registrationId of input.registrationIds) {
          const device = devices.find(row => row.registrationId === registrationId);
          if (!device) { results.push({ registrationId, status: "unknown" }); continue; }
          const outcome = await apns.send(device, notification, computerId, ttl);
          if (outcome.status === "sent") { sent++; observability.record("apns_sent"); results.push({ registrationId, status: "sent" }); }
          else if (outcome.status === "dead") {
            await store.markDead(computerId, registrationId, device.token, now());
            observability.record("apns_dead");
            results.push({ registrationId, status: "dead" });
          } else { observability.record("apns_error"); results.push({ registrationId, status: "failed" }); }
        }
      } finally {
        if (sent === 0) { await store.refundEvent(computerId, notification.kind, windowStart); observability.record("send_quota_refunded"); }
      }
      observability.record("send_accepted");
      json(res, 200, { v: 1, results });
      return;
    }
    throw new HttpError(404, "not_found");
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try { await route(req, res); }
    catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof ContractError) { json(res, 400, { error: error.code }); return; }
      if (error instanceof HttpError) { json(res, error.status, { error: error.code }); return; }
      observability.error(error instanceof Error ? error.name : "Error");
      json(res, 500, { error: "internal" });
    }
  };
}

export function createPushServer(options: PushServerOptions): Server {
  const server = createServer(createPushHandler(options));
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}
