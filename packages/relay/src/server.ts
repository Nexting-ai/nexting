import { usesAgentChannel, isAcpEngine, isSchedulerChannel } from "./types.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { StateStore, authenticate, mintWeb, tokenHash } from "./state.js";
import { ClientOutbox } from "./outbox.js";
import { MediaStore } from "./media.js";
import { BRIDGE_PATHS, HELLO, SNAPSHOT, encryptedCommandValid, familyAllowed, operationKind, requiresSession } from "./protocol.js";
import { PUSH_REGISTRATION, isBridgePushType, isPhonePushType, isPushType } from "./push-routing.js";
import { ENGINES, type Credential, type Engine, type EngineReadiness, type Json, type ServiceState, type SessionKeys, type WebBundle, isEngine, isRecord, identifier, parseEngineReadiness } from "./types.js";
import { HttpError, bearer, jsonBody, positive, readBody, requireThat, response, validPublicKey } from "./http.js";
import { MinuteBudget, SELF_HOST_LIMITS, type AdmissionLimits } from "./admission.js";

// A failed state write rejects only that request; the store stays usable when
// memory and disk still agree, so report it as retryable rather than internal.
const storageError = (error: unknown): unknown => error instanceof Error && !(error instanceof HttpError) && error.message === "service_storage_unavailable" ? new HttpError(503, error.message) : error;
const CURSOR_RECOVERY = "cursor-local-v1";
const SEQUENCE_RECOVERY = "selfhost-sequence-v1";
/** Matches the endpoints' sequence exchange lifetime. */
const SEQUENCE_EXCHANGE_MS = 15_000;
const sequenceTypes = new Set(["selfhost_sequence_begin", "selfhost_sequence_challenge", "selfhost_sequence_confirm", "selfhost_sequence_floor"]);
const isSequenceType = (value: unknown): boolean => typeof value === "string" && sequenceTypes.has(value);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Hosted clients may name the computer they mean; it must be the one that
 * owns the credential. Self-hosted services have no computer id. */
export const COMPUTER_HEADER = "x-nexting-computer-id";
function validWrap(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("wrap:v1:")) return false;
  const raw = value.slice(8);
  const bytes = Buffer.from(raw, "base64");
  return bytes.length === 104 && bytes.toString("base64") === raw && validPublicKey(bytes.subarray(0, 44).toString("base64"));
}
function scoped(credential: Credential, engine: Engine, bridgeId?: unknown): string {
  const allowed = credential.bridges[engine];
  requireThat(allowed && (bridgeId === undefined || bridgeId === allowed), 403, "scope_denied");
  return allowed;
}

/** The state of one computer: today's `StateStore` (self-hosted, one file)
 * or a hosted store (one computer's rows). Both run the same mutations. */
export interface StateHandle {
  readonly value: Readonly<ServiceState>;
  readonly healthy: boolean;
  mutate<T>(action: (draft: ServiceState) => T): Promise<T>;
}
export interface MediaHandle {
  readonly maxBytes: number;
  put(engine: Engine, credential: Credential, bytes: Buffer, baseUrl: string): Promise<{ id: string; url: string; expiresAt: string; size: number }>;
  authorizeUrl(value: string, engine: Engine, credential: Credential, baseUrl: string, revokedAt?: number, origins?: ReadonlySet<string>): Promise<string | null>;
}
export type TenantContext = {
  /** Routing key: the computer id when hosted, `local` when self-hosted. */
  id: string;
  computerId?: string;
  store: StateHandle;
  media: MediaHandle;
  /** Whether the store has no write in flight (eviction only then). */
  idle?(): boolean;
  release?(): Promise<void>;
};
export type MediaHit = { tenantId: string; bytes: Buffer; record: { engine: Engine; ownerId: string; createdAt: number } };
/** Where computers live. Self-hosting has exactly one. */
export interface TenantDirectory {
  readonly healthy: boolean;
  /** The computer that owns this credential hash, if any. Authentication
   * itself still runs against that computer's own credentials. */
  tenantForToken(hash: string): Promise<string | undefined>;
  /** True when this credential hash is already known to belong to a computer
   * (no storage lookup needed). Lets real clients through when a source has
   * spent its unauthenticated budget. */
  knownToken?(hash: string): boolean;
  forgetToken?(hash: string): void;
  load(id: string): Promise<TenantContext | undefined>;
  media(id: string, capability: string): Promise<MediaHit | null>;
  close(): Promise<void>;
}
export type RelayLog = (event: string, fields?: Record<string, string | number>) => void;
/** Hosted-only routes (identity challenge, registration). */
export type RelayExtension = {
  route(req: IncomingMessage, url: URL, res: ServerResponse, api: RelayApi): Promise<boolean>;
};
export type RelayApi = {
  origin(): string;
  /** Counts one unauthenticated request for this source; 429 when over budget. */
  chargeUnauthenticated(req: IncomingMessage): void;
  tenant(id: string): Promise<Tenant | undefined>;
  /** Close sockets of one computer matching `which`. */
  disconnect(tenantId: string, which: (credential: Credential) => boolean, code?: number, reason?: string): void;
  limits: Readonly<AdmissionLimits>;
  log?: RelayLog;
};

type SocketState = {
  ws: WebSocket;
  tenant: Tenant;
  credential: Credential;
  engine: Engine;
  bridgeId: string;
  hello?: Json;
  snapshot?: Json;
  policyAck: boolean;
  snapshotAck: boolean;
  /** Phones only: ordered, catalog-coalescing delivery. */
  outbox?: ClientOutbox;
  /** The client asked for live `selfhost_engine_readiness` frames. */
  readinessUpdates?: boolean;
  lastSeen: number;
  budget: number;
  budgetAt: number;
};
/** Live, process-local state of one computer. */
export type Tenant = {
  readonly id: string;
  readonly computerId?: string;
  readonly store: StateHandle;
  readonly media: MediaHandle;
  /** Connection generation of this computer in this process. */
  readonly epoch: string;
  readonly bridges: Map<string, SocketState>;
  readonly clients: Set<SocketState>;
  readonly sockets: Set<WebSocket>;
  // What the computer said about each Agent program (installed, signed in,
  // network exit). Metadata codes only; kept in memory, the computer repeats
  // it after every start and on change.
  readonly engineReadiness: Map<Engine, EngineReadiness>;
  invitations: number;
  uploads: number;
  /** Hosted pairing: phones' signed requests to be approved by the computer.
   * Opaque here (the relay cannot make or check the proof); in memory only,
   * phones repeat them on every connection. */
  readonly approvalRequests: Map<string, { deviceId: string; engine: Engine; publicKey: string; pairingId: string; proof: string; at: number }>;
  lastUsed: number;
  readonly context: TenantContext;
};

export type ServiceOptions = {
  dataDirectory: string;
  publicUrl: string;
  /** Loopback origin for bridges on the same computer when the public origin
   * is a tunnel whose address can change. Accepted only from loopback peers. */
  localUrl?: string;
  /** Header carrying the real client address, trusted only on loopback peers
   * (a local tunnel such as cloudflared forwards every client from 127.0.0.1). */
  clientIpHeader?: string;
  webOrigins?: string[];
  staticDirectory?: string;
  maxMediaBytes?: number;
  mediaTotalBytes?: number;
  mediaTtlMs?: number;
};
export type RelayCoreOptions = {
  publicUrl: string;
  localUrl?: string;
  clientIpHeader?: string;
  /** Proxy addresses (besides loopback) whose client-IP header is trusted. */
  trustedProxies?: string[];
  webOrigins?: string[];
  staticDirectory?: string;
  directory: TenantDirectory;
  limits?: Readonly<AdmissionLimits>;
  extension?: RelayExtension;
  log?: RelayLog;
  /** Unload a computer's state this long after its last socket closed. */
  idleTenantMs?: number;
  /** Self-hosting: the one computer this service serves. */
  defaultTenant?: string;
};
export type RunningService = Awaited<ReturnType<typeof createAgentControlService>>;

/** Self-hosted service: one computer, one private state directory. */
export async function createAgentControlService(options: ServiceOptions) {
  const publicUrl = new URL(options.publicUrl);
  requireThat(!publicUrl.username && !publicUrl.password && publicUrl.pathname === "/" && !publicUrl.search && !publicUrl.hash, 400, "origin_required");
  requireThat(publicUrl.protocol === "https:" || (publicUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(publicUrl.hostname)), 400, "https_required");
  const localUrl = options.localUrl ? new URL(options.localUrl) : undefined;
  if (localUrl) requireThat(localUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(localUrl.hostname) && !localUrl.username && !localUrl.password && localUrl.pathname === "/" && !localUrl.search && !localUrl.hash && localUrl.host !== publicUrl.host, 400, "local_origin_must_be_loopback");
  for (const value of options.webOrigins ?? []) requireThat(new URL(value).origin === value, 400, "invalid_web_origin");
  if (options.staticDirectory) await realpath(options.staticDirectory);
  const store = await StateStore.load(options.dataDirectory);
  const media = new MediaStore(options.dataDirectory, options.maxMediaBytes, options.mediaTotalBytes, options.mediaTtlMs);
  const local: TenantContext = { id: "local", store, media };
  const directory: TenantDirectory = {
    get healthy() { return store.healthy; },
    tenantForToken: async () => "local",
    load: async (id) => id === "local" ? local : undefined,
    media: async (id, capability) => {
      const item = await media.get(id, capability);
      return item && { tenantId: "local", bytes: item.bytes, record: item.record };
    },
    close: () => store.close(),
  };
  const core = await createRelayCore({ ...options, directory, limits: SELF_HOST_LIMITS, defaultTenant: "local" });
  const tenant = (await core.tenant("local"))!;
  return { epoch: tenant.epoch, store, listen: core.listen, close: core.close };
}

export async function createRelayCore(options: RelayCoreOptions) {
  const limits = options.limits ?? SELF_HOST_LIMITS;
  const directory = options.directory;
  const log = options.log;
  const publicUrl = new URL(options.publicUrl);
  requireThat(!publicUrl.username && !publicUrl.password && publicUrl.pathname === "/" && !publicUrl.search && !publicUrl.hash, 400, "origin_required");
  requireThat(publicUrl.protocol === "https:" || (publicUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(publicUrl.hostname)), 400, "https_required");
  const origin = () => publicUrl.origin;
  const localUrl = options.localUrl ? new URL(options.localUrl) : undefined;
  if (localUrl) requireThat(localUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(localUrl.hostname) && !localUrl.username && !localUrl.password && localUrl.pathname === "/" && !localUrl.search && !localUrl.hash && localUrl.host !== publicUrl.host, 400, "local_origin_must_be_loopback");
  const loopbackPeer = (req: IncomingMessage) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
  const trustedProxies = new Set(options.trustedProxies ?? []);
  const ownOrigins = () => new Set([publicUrl.origin, ...(localUrl ? [localUrl.origin] : [])]);
  /** The service origin this request arrived on; the public origin unless a
   * loopback peer addressed the local origin. */
  const requestOrigin = (req: IncomingMessage): string => {
    if (req.headers.host === publicUrl.host) return publicUrl.origin;
    requireThat(localUrl && req.headers.host === localUrl.host && loopbackPeer(req), 403, "host_denied");
    return localUrl!.origin;
  };
  const allowedOrigins = new Set(options.webOrigins ?? []);
  for (const value of allowedOrigins) requireThat(new URL(value).origin === value, 400, "invalid_web_origin");
  const staticRoot = options.staticDirectory ? await realpath(options.staticDirectory) : undefined;
  const tenants = new Map<string, Tenant>();
  const loading = new Map<string, Promise<Tenant | undefined>>();
  const allSockets = new Set<WebSocket>();
  const ipBudget = new MinuteBudget(2048);
  const unauthenticated = new MinuteBudget(4096);
  const preAuth = new Map<string, number>();
  let preAuthTotal = 0;
  let uploads = 0;
  let closing = false;
  // Invitations grant nothing until redeemed. A restart invalidates outstanding
  // codes. Keyed by the code's hash; the value names the computer.
  const invitations = new Map<string, { tenantId: string; engines: Engine[]; label: string; expiresAt: number }>();
  const invitationRate = new MinuteBudget(8192);
  const key = (engine: Engine, bridgeId: string) => `${engine}:${bridgeId}`;

  function purgeInvitations(now: number): void {
    for (const [id, invitation] of invitations) {
      if (invitation.expiresAt > now) continue;
      invitations.delete(id);
      const owner = tenants.get(invitation.tenantId);
      if (owner) owner.invitations = Math.max(0, owner.invitations - 1);
    }
  }
  function newTenant(context: TenantContext): Tenant {
    return { id: context.id, computerId: context.computerId, store: context.store, media: context.media, epoch: randomUUID(),
      bridges: new Map(), clients: new Set(), sockets: new Set(), engineReadiness: new Map(), approvalRequests: new Map(), invitations: 0, uploads: 0, lastUsed: Date.now(), context };
  }
  async function tenantById(id: string): Promise<Tenant | undefined> {
    let cached = tenants.get(id);
    if (cached && !cached.store.healthy && cached.context.release && directory.healthy) {
      // A hosted copy that lost agreement with its database (conflicting or
      // unknown write) is dropped and read again; its sockets reconnect.
      tenants.delete(id);
      for (const socket of [...cached.clients, ...cached.bridges.values()]) socket.ws.close(1012, "service_restart");
      void cached.context.release().catch(() => undefined);
      log?.("computer_reloaded", { computer: cached.computerId ?? "" });
      cached = undefined;
    }
    if (cached) { cached.lastUsed = Date.now(); return cached; }
    let pending = loading.get(id);
    if (!pending) {
      pending = directory.load(id).then(context => {
        if (!context) return undefined;
        const existing = tenants.get(id);
        if (existing) return existing;
        const tenant = newTenant(context);
        tenants.set(id, tenant);
        return tenant;
      }).finally(() => loading.delete(id));
      loading.set(id, pending);
    }
    return pending;
  }
  // Hosted relays unload a computer's state once nothing of it is live.
  const idleMs = options.idleTenantMs ?? 10 * 60_000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    purgeInvitations(now);
    for (const [id, tenant] of tenants) {
      if (tenant.sockets.size || tenant.invitations || tenant.uploads || tenant.approvalRequests.size || now - tenant.lastUsed < idleMs) continue;
      if (tenant.context.idle && !tenant.context.idle()) continue;
      if (!tenant.context.release) continue;
      tenants.delete(id);
      void tenant.context.release().catch(() => undefined);
    }
  }, Math.min(60_000, Math.max(1000, idleMs)));
  sweeper.unref();

  const send = (ws: WebSocket, frame: unknown): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.close(1013, "slow_receiver"); return false; }
    ws.send(JSON.stringify(frame));
    return true;
  };
  const active = (tenant: Tenant, credential: Credential): boolean =>
    tenant.store.healthy && tenant.store.value.credentials.some((entry) => entry.id === credential.id && !entry.revokedAt);
  const knownSession = (tenant: Tenant, engine: Engine, sessionId: unknown, bridgeId: string): SessionKeys => {
    requireThat(identifier(sessionId), 400, "session_id_required");
    const session = tenant.store.value.sessionKeys[engine][sessionId];
    requireThat(session && session.bridgeId === bridgeId, 404, "session_unavailable");
    return session;
  };
  const liveStatus = (tenant: Tenant, engine: Engine, bridgeId: string): "offline" | "connecting" | "ready" => {
    const bridge = tenant.bridges.get(key(engine, bridgeId));
    if (!bridge || bridge.ws.readyState !== WebSocket.OPEN) return "offline";
    return bridge.policyAck && bridge.snapshotAck ? "ready" : "connecting";
  };
  const deliver = (client: SocketState, frame: unknown): boolean => client.outbox ? client.outbox.ordered(frame) : send(client.ws, frame);
  const publishReadiness = (tenant: Tenant, engine: Engine): void => {
    const readiness = tenant.engineReadiness.get(engine);
    if (!readiness) return;
    for (const client of tenant.clients) if (client.engine === engine && client.readinessUpdates && active(tenant, client.credential)) {
      // Service metadata, independent of the computer's encrypted stream: never
      // held behind a catalog awaiting receipt. selfhost_ready (which carries
      // the snapshot at attach) is always written before any update.
      if (client.outbox) client.outbox.urgent({ type: "selfhost_engine_readiness", epoch: tenant.epoch, engine, bridgeId: client.bridgeId, readiness });
      else send(client.ws, { type: "selfhost_engine_readiness", epoch: tenant.epoch, engine, bridgeId: client.bridgeId, readiness });
    }
  };
  const status = (tenant: Tenant, engine: Engine, bridgeId: string): void => {
    const live = liveStatus(tenant, engine, bridgeId);
    for (const client of tenant.clients) if (client.engine === engine && client.bridgeId === bridgeId) {
      // Phones re-run their sequence exchange once the computer is ready again.
      if (live !== "ready") client.outbox?.resynchronize();
      deliver(client, { type: "selfhost_status", epoch: tenant.epoch, engine, bridgeId, status: live });
    }
  };
  const broadcastPeerChange = (tenant: Tenant, engine: Engine, deviceId?: string, registeringDeviceId?: string): void => {
    const frame = { type: "e2e_peer_keys_changed", revision: tenant.store.value.peerRevisions[engine], ...(deviceId ? { reason: "device_revoked", deviceId } : {}) };
    for (const bridge of tenant.bridges.values()) if (bridge.engine === engine && bridge.credential.deviceId !== registeringDeviceId) {
      bridge.snapshot = undefined; bridge.snapshotAck = false;
      send(bridge.ws, frame); status(tenant, engine, bridge.bridgeId);
    }
    for (const client of tenant.clients) if (client.engine === engine) { client.outbox?.resynchronize(); deliver(client, frame); }
  };
  const source = (req: IncomingMessage): string => {
    const peer = req.socket.remoteAddress ?? "unknown";
    const forwarded = options.clientIpHeader && (loopbackPeer(req) || trustedProxies.has(peer)) ? req.headers[options.clientIpHeader.toLowerCase()] : undefined;
    return (typeof forwarded === "string" && forwarded.length <= 64 ? forwarded : undefined) ?? peer;
  };
  const chargeUnauthenticated = (req: IncomingMessage): void => {
    if (!Number.isFinite(limits.unauthenticatedPerMinutePerSource)) return;
    if (!unauthenticated.take(source(req), limits.unauthenticatedPerMinutePerSource)) {
      log?.("admission_rejected", { reason: "unauthenticated_rate" });
      throw new HttpError(429, "rate_limited");
    }
  };
  const unauthenticatedAvailable = (req: IncomingMessage): void => {
    if (!Number.isFinite(limits.unauthenticatedPerMinutePerSource)) return;
    requireThat(unauthenticated.available(source(req), limits.unauthenticatedPerMinutePerSource), 429, "rate_limited");
  };
  const checkHeaders = (req: IncomingMessage, res?: ServerResponse): void => {
    requireThat(directory.healthy, 503, "service_storage_unavailable");
    const own = requestOrigin(req);
    const browserOrigin = req.headers.origin;
    if (browserOrigin !== undefined) {
      requireThat(browserOrigin === own || allowedOrigins.has(browserOrigin), 403, "origin_denied");
      if (res) { res.setHeader("access-control-allow-origin", browserOrigin); res.setHeader("vary", "Origin"); }
    }
    requireThat(ipBudget.take(source(req), limits.requestsPerMinutePerSource), 429, "rate_limited");
  };
  /** Credential lookup: the token's hash names the computer; authentication
   * then runs only against that computer's credentials. A hosted client that
   * names a computer must name the one owning the credential. */
  async function authenticateToken(token: string, claim: unknown): Promise<{ tenant: Tenant; credential: Credential } | undefined> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const id = await directory.tenantForToken(tokenHash(token));
    const tenant = id === undefined ? undefined : await tenantById(id);
    const credential = tenant && authenticate(tenant.store.value, token);
    if (!tenant || !credential) return undefined;
    if (claim !== undefined && claim !== tenant.computerId) return undefined;
    return { tenant, credential };
  }
  const auth = async (req: IncomingMessage): Promise<{ tenant: Tenant; credential: Credential }> => {
    const presented = bearer(req);
    if (!(/^[A-Za-z0-9_-]{43}$/.test(presented) && directory.knownToken?.(tokenHash(presented)))) unauthenticatedAvailable(req);
    const found = await authenticateToken(presented, req.headers[COMPUTER_HEADER]);
    if (!found) {
      // A revoked or rotated credential no longer counts as known.
      if (/^[A-Za-z0-9_-]{43}$/.test(presented)) directory.forgetToken?.(tokenHash(presented));
      try { chargeUnauthenticated(req); } catch { /* the 401 below is the answer */ }
      throw new HttpError(401, "unauthorized");
    }
    requireThat(found.tenant.store.healthy, 503, "service_storage_unavailable");
    return found;
  };
  async function serveStatic(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!staticRoot || req.method !== "GET" || !(url.pathname === "/" || url.pathname.startsWith("/assets/"))) return false;
    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    let file: string;
    try { file = await realpath(path.join(staticRoot, relative)); } catch { throw new HttpError(404, "not_found"); }
    requireThat(file.startsWith(staticRoot + path.sep), 403, "path_denied");
    const info = await stat(file);
    requireThat(info.isFile() && info.size <= 8 * 1024 * 1024, 404, "not_found");
    const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
    res.writeHead(200, {
      "content-type": mime[path.extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(await readFile(file));
    return true;
  }

  function grantDevice(tenant: Tenant, engines: Engine[], label: string): Promise<WebBundle & { computerId?: string }> {
    return tenant.store.mutate((draft) => {
      requireThat(draft.credentials.filter((entry) => !entry.revokedAt).length < 64, 409, "device_capacity");
      const grants: Partial<Record<Engine, string>> = {};
      for (const engine of engines) {
        const bridge = draft.credentials.find((entry) => entry.role === "bridge" && !entry.revokedAt && entry.bridges[engine]);
        requireThat(bridge, 409, "bridge_unavailable");
        grants[engine] = bridge.deviceId;
      }
      const bundle = mintWeb(draft, origin(), grants, label);
      return tenant.computerId ? { ...bundle, computerId: tenant.computerId } : bundle;
    });
  }
  function disconnect(tenantId: string, which: (credential: Credential) => boolean, code = 4001, reason = "device_revoked"): void {
    const tenant = tenants.get(tenantId);
    if (!tenant) return;
    for (const socket of [...tenant.clients, ...tenant.bridges.values()]) if (which(socket.credential)) socket.ws.close(code, reason);
  }
  const api: RelayApi = { origin, chargeUnauthenticated, tenant: tenantById, disconnect, limits, log };

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    checkHeaders(req, res);
    res.setHeader("referrer-policy", "no-referrer");
    const here = requestOrigin(req);
    const url = new URL(req.url ?? "/", here);
    requireThat(!url.searchParams.has("token") && !url.searchParams.has("authorization"), 400, "credential_in_url_forbidden");
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", "access-control-allow-headers": `authorization, content-type, x-bridge-id, x-session-id, ${COMPUTER_HEADER}`, "access-control-max-age": "600" }); res.end(); return;
    }
    if (url.pathname === "/health" && req.method === "GET") { response(res, 200, { ok: true }); return; }
    if (await serveStatic(url, req, res)) return;
    if (options.extension && await options.extension.route(req, url, res, api)) return;
    const capability = /^\/selfhost\/media\/([a-f0-9-]{36})\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (capability && req.method === "GET") {
      requireThat(!url.search, 400, "query_forbidden");
      const item = await directory.media(capability[1]!, capability[2]!);
      const tenant = item ? await tenantById(item.tenantId) : undefined;
      requireThat(item && tenant && item.record.createdAt > tenant.store.value.mediaRevokedAt[item.record.engine] && tenant.store.value.credentials.some((entry) => entry.id === item.record.ownerId && !entry.revokedAt), 404, "media_unavailable");
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": item.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(item.bytes); return;
    }
    if (url.pathname === "/selfhost/invitations/redeem" && req.method === "POST") {
      chargeUnauthenticated(req);
      const code = bearer(req);
      const id = tokenHash(code);
      const invitation = invitations.get(id);
      invitations.delete(id); // Consume before the first await, including simultaneous scans.
      const owner = invitation ? tenants.get(invitation.tenantId) : undefined;
      if (owner && invitation) owner.invitations = Math.max(0, owner.invitations - 1);
      requireThat(invitation && invitation.expiresAt > Date.now(), 410, "invitation_unavailable");
      const tenant = owner ?? await tenantById(invitation.tenantId);
      requireThat(tenant && tenant.store.healthy, 410, "invitation_unavailable");
      const bundle = await grantDevice(tenant, invitation.engines, invitation.label);
      log?.("device_paired", { computer: tenant.computerId ?? "", engines: invitation.engines.length });
      response(res, 201, bundle);
      return;
    }
    const { tenant, credential } = await auth(req);
    const store = tenant.store;
    if (url.pathname === "/api/v1/e2e/policy" && req.method === "GET") {
      response(res, 200, { enabled: true, revision: 1, accountScope: store.value.accountScope }); return;
    }
    if (url.pathname === "/selfhost/add-engine" && req.method === "POST") {
      requireThat(credential.role === "admin", 403, "owner_required");
      const body = await jsonBody(req);
      const engine = body.engine;
      requireThat((isAcpEngine(engine) || isSchedulerChannel(engine)) && body.accountScope === store.value.accountScope, 400, "engine_invalid");
      // Stable only for this owner, service and engine. Repeating a lost
      // provisioning response recovers the same credential without rotating
      // a functioning bridge or widening an existing mobile grant.
      const token = createHmac("sha256", bearer(req)).update(JSON.stringify(["selfhost-add-engine-v1", store.value.accountScope, engine])).digest("base64url");
      const hash = tokenHash(token);
      const bridgeId = await store.mutate(draft => {
        const existing = draft.credentials.find(c => c.role === "bridge" && c.bridges[engine]);
        if (existing) {
          requireThat(!existing.revokedAt && existing.tokenHash === hash, 409, "use_existing_bridge_configuration");
          return existing.deviceId;
        }
        requireThat(draft.credentials.filter(c => !c.revokedAt).length < 64, 409, "device_capacity");
        const id = randomUUID();
        draft.credentials.push({ id: randomUUID(), deviceId: id, label: engine + " bridge", role: "bridge", bridges: { [engine]: id }, tokenHash: hash });
        return id;
      });
      response(res, 200, { engine, token, bridgeId, accountDeviceId: bridgeId }); return;
    }
    if (url.pathname === "/selfhost/engine-readiness" && req.method === "POST") {
      requireThat(credential.role === "admin", 403, "admin_required");
      const body = await jsonBody(req);
      requireThat(isRecord(body.engines), 400, "engine_readiness_invalid");
      const reports = Object.entries(body.engines);
      requireThat(reports.length > 0 && reports.length <= ENGINES.length, 400, "engine_readiness_invalid");
      const parsed = reports.map(([engine, value]) => {
        const readiness = parseEngineReadiness(engine, value);
        requireThat(readiness, 400, "engine_readiness_invalid");
        return [engine, readiness] as const;
      });
      const checkedAt = Date.now();
      for (const [engine, value] of parsed) {
        const previous = tenant.engineReadiness.get(engine as Engine);
        const next = { ...value, checkedAt };
        tenant.engineReadiness.set(engine as Engine, next);
        if (!previous || previous.state !== next.state || previous.signIn !== next.signIn || previous.reason !== next.reason) publishReadiness(tenant, engine as Engine);
      }
      response(res, 200, { ok: true }); return;
    }
    if (url.pathname === "/selfhost/devices" && req.method === "GET") {
      requireThat(credential.role === "admin", 403, "admin_required");
      response(res, 200, { devices: store.value.credentials.filter((entry) => entry.role !== "admin").map(({ id, deviceId, role, label, bridges, revokedAt }) => ({ id, deviceId, role, label, bridges, revokedAt })) }); return;
    }
    if (url.pathname === "/selfhost/bridge-keys" && req.method === "GET") {
      // The computer compares these with the keys its own bridges hold before
      // it draws a pairing code that pins them. Never the trust root itself.
      requireThat(credential.role === "admin", 403, "admin_required");
      const keys: Partial<Record<Engine, { bridgeId: string; publicKey: string }>> = {};
      for (const entry of store.value.credentials) {
        if (entry.role !== "bridge" || entry.revokedAt) continue;
        for (const engine of ENGINES) {
          const bridgeId = entry.bridges[engine];
          const published = bridgeId ? store.value.deviceKeys[engine][entry.deviceId] : undefined;
          if (bridgeId && published) keys[engine] = { bridgeId, publicKey: published.publicKey };
        }
      }
      response(res, 200, { keys }); return;
    }
    if (url.pathname === "/selfhost/device-approvals" && req.method === "GET") {
      // The computer reads phones' approval requests and verifies them itself.
      requireThat(credential.role === "admin", 403, "admin_required");
      response(res, 200, { requests: [...tenant.approvalRequests.values()].map(({ at: _at, ...request }) => request) }); return;
    }
    if (url.pathname === "/selfhost/device-approvals/ack" && req.method === "POST") {
      // Handled requests are dropped; engines with a newly approved phone get a
      // new peer generation so the computer's bridges wrap keys for it now.
      requireThat(credential.role === "admin", 403, "admin_required");
      const body = await jsonBody(req);
      requireThat(Array.isArray(body.handled) && body.handled.length <= 512 && Array.isArray(body.refresh) && body.refresh.every(isEngine), 400, "approval_ack_invalid");
      for (const item of body.handled) if (isRecord(item) && typeof item.deviceId === "string" && isEngine(item.engine)) tenant.approvalRequests.delete(`${item.deviceId}:${item.engine}`);
      const engines = [...new Set(body.refresh as Engine[])];
      if (engines.length) {
        await store.mutate(draft => { for (const engine of engines) draft.peerRevisions[engine]++; });
        for (const engine of engines) broadcastPeerChange(tenant, engine);
      }
      response(res, 200, { ok: true }); return;
    }
    if (url.pathname === "/selfhost/invitations/cancel" && req.method === "POST") {
      requireThat(credential.role === "admin", 403, "admin_required");
      const { code } = await jsonBody(req);
      requireThat(typeof code === "string" && /^[A-Za-z0-9_-]{43}$/.test(code), 400, "invalid_invitation");
      const id = tokenHash(code);
      // Idempotent even when a scan won the race. Never disclose or change
      // another computer's invitation, or remove a grant already issued.
      if (invitations.get(id)?.tenantId === tenant.id) {
        invitations.delete(id);
        tenant.invitations = Math.max(0, tenant.invitations - 1);
      }
      response(res, 200, { ok: true }); return;
    }
    if (["/selfhost/pair", "/selfhost/invitations"].includes(url.pathname) && req.method === "POST") {
      requireThat(credential.role === "admin", 403, "admin_required");
      const body = await jsonBody(req);
      requireThat(typeof body.label === "string" && body.label.length > 0 && body.label.length <= 100 && Array.isArray(body.engines) && body.engines.length > 0 && body.engines.every(isEngine), 400, "pairing_invalid");
      const engines = body.engines as Engine[];
      if (url.pathname === "/selfhost/invitations") {
        const now = Date.now();
        purgeInvitations(now);
        requireThat(tenant.invitations < limits.invitationsPerTenant && invitations.size < limits.invitationsTotal, 429, "invitation_capacity");
        requireThat(!Number.isFinite(limits.invitationsPerTenantPerMinute) || invitationRate.take(tenant.id, limits.invitationsPerTenantPerMinute, now), 429, "invitation_rate");
        const code = randomBytes(32).toString("base64url");
        const expiresAt = now + 5 * 60_000;
        invitations.set(tokenHash(code), { tenantId: tenant.id, engines, label: body.label, expiresAt });
        tenant.invitations++;
        response(res, 201, { expiresAt, url: origin() + "/#invite=" + code });
        return;
      }
      const bundle = await grantDevice(tenant, engines, body.label);
      response(res, 201, bundle); return;
    }
    const revoke = /^\/selfhost\/devices\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (revoke && req.method === "DELETE") {
      requireThat(credential.role === "admin", 403, "admin_required");
      const revoked = await store.mutate((draft) => {
        const entry = draft.credentials.find((item) => item.deviceId === revoke[1] && item.role !== "admin");
        requireThat(entry, 404, "device_unavailable");
        if (entry.revokedAt) return { entry, changed: false };
        entry.revokedAt = Date.now();
        for (const engine of ENGINES) {
          if (!entry.bridges[engine]) continue;
          delete draft.deviceKeys[engine][entry.deviceId];
          draft.peerRevisions[engine]++;
          draft.mediaRevokedAt[engine] = entry.revokedAt;
          for (const session of Object.values(draft.sessionKeys[engine])) {
            for (const revision of Object.values(session.revisions)) delete revision.keys[entry.deviceId];
          }
        }
        return { entry, changed: true };
      });
      for (const socket of [...tenant.clients, ...tenant.bridges.values()]) if (socket.credential.id === revoked.entry.id) socket.ws.close(4001, "device_revoked");
      if (revoked.changed) for (const engine of ENGINES) if (revoked.entry.bridges[engine]) broadcastPeerChange(tenant, engine, revoked.entry.deviceId);
      if (revoked.changed) log?.("device_revoked", { computer: tenant.computerId ?? "" });
      response(res, 200, { revoked: true }); return;
    }
    const match = /^\/api\/v1\/(cc|codex|cursor|grok|opencode|kimi|hermes|openclaw|dsh|pi|antigravity|scheduler)\/(device-keys|device-approval|peer-keys|session-keys(?:\/(?:lookup|batch))?|media(?:\/upload|\/sign)?)$/.exec(url.pathname);
    requireThat(match, 404, "not_found");
    const engine = match[1] as Engine;
    const resource = match[2];
    const bridgeId = scoped(credential, engine, req.headers["x-bridge-id"]);
    requireThat(credential.role === "bridge" || credential.role === "web", 403, "device_required");
    if (resource === "device-approval" && req.method === "POST") {
      requireThat(credential.role === "web", 403, "web_required");
      const body = await jsonBody(req, 4096);
      requireThat(body.deviceId === credential.deviceId && validPublicKey(body.publicKey) && typeof body.pairingId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(body.pairingId)
        && typeof body.proof === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.proof), 400, "device_approval_invalid");
      const id = `${credential.deviceId}:${engine}`;
      requireThat(tenant.approvalRequests.has(id) || tenant.approvalRequests.size < 256, 429, "device_approval_capacity");
      tenant.approvalRequests.set(id, { deviceId: credential.deviceId, engine, publicKey: body.publicKey as string, pairingId: body.pairingId, proof: body.proof, at: Date.now() });
      response(res, 202, { ok: true }); return;
    }
    if (resource === "device-keys" && req.method === "POST") {
      const body = await jsonBody(req);
      requireThat(body.deviceId === credential.deviceId && body.deviceKind === (credential.role === "bridge" ? "bridge" : "phone") && validPublicKey(body.publicKey), 400, "device_key_invalid");
      const changed = await store.mutate((draft) => {
        requireThat(draft.credentials.some((entry) => entry.id === credential.id && !entry.revokedAt), 401, "revoked");
        const previous = draft.deviceKeys[engine][credential.deviceId];
        requireThat(!previous || previous.publicKey === body.publicKey, 409, "device_key_changed_repair_required");
        if (previous) return false;
        draft.deviceKeys[engine][credential.deviceId] = { deviceId: credential.deviceId, publicKey: String(body.publicKey), label: credential.label };
        draft.peerRevisions[engine]++;
        return true;
      });
      if (changed) broadcastPeerChange(tenant, engine, undefined, credential.deviceId);
      response(res, 200, { ok: true, revision: store.value.peerRevisions[engine] }); return;
    }
    if (resource === "peer-keys" && req.method === "GET") {
      const exclude = url.searchParams.get("exclude");
      requireThat(!exclude || exclude === credential.deviceId, 403, "scope_denied");
      const peers = Object.values(store.value.deviceKeys[engine]).filter((entry) => {
        if (entry.deviceId === credential.deviceId) return false;
        return store.value.credentials.some((peer) => !peer.revokedAt && peer.deviceId === entry.deviceId && peer.bridges[engine] === bridgeId && peer.role === (credential.role === "bridge" ? "web" : "bridge"));
      });
      response(res, 200, { revision: store.value.peerRevisions[engine], peers, sessionKeyBatch: true }); return;
    }
    if ((resource === "session-keys" || resource === "session-keys/batch") && req.method === "POST") {
      requireThat(credential.role === "bridge", 403, "bridge_required");
      const body = await jsonBody(req);
      const entries = resource === "session-keys/batch" ? body.entries : [body];
      requireThat(Array.isArray(entries) && entries.length > 0 && entries.length <= 32, 400, "session_key_batch_invalid");
      await store.mutate((draft) => {
        requireThat(draft.credentials.some((entry) => entry.id === credential.id && !entry.revokedAt), 401, "revoked");
        requireThat(draft.deviceKeys[engine][credential.deviceId], 409, "device_key_required");
        for (const body of entries) {
          requireThat(isRecord(body), 400, "session_keys_invalid");
          requireThat(identifier(body.sessionId) && positive(body.keyRevision) && positive(body.peerRevision) && Array.isArray(body.keys) && body.keys.length <= 64, 400, "session_keys_invalid");
          const sessionId = body.sessionId;
          const keyRevision = body.keyRevision;
          const inputs = body.keys;
          requireThat(body.peerRevision === draft.peerRevisions[engine], 409, "peer_revision_changed");
          const old = draft.sessionKeys[engine][sessionId];
          requireThat(!old || old.bridgeId === bridgeId, 403, "session_owner_mismatch");
          requireThat(old || Object.keys(draft.sessionKeys[engine]).length < 5000, 409, "session_capacity");
          const session = old ?? { sessionId, bridgeId, revisions: {} };
          const last = Math.max(0, ...Object.keys(session.revisions).map(Number));
          const retained = session.revisions[String(keyRevision)];
          const historical = keyRevision < last;
          // The owning bridge can supply a missing envelope for a newly authorized
          // phone without changing the current revision or replacing an existing envelope.
          requireThat(!historical || (retained && inputs.length > 0), 409, "stale_key_revision");
          const revision = retained ?? { peerRevision: Number(body.peerRevision), keys: {} };
          revision.peerRevision = Number(body.peerRevision);
          for (const input of inputs) {
            requireThat(isRecord(input) && identifier(input.deviceId) && validWrap(input.wrappedCek), 400, "wrapped_key_invalid");
            requireThat(draft.deviceKeys[engine][input.deviceId] && draft.credentials.some((entry) => entry.role === "web" && !entry.revokedAt && entry.deviceId === input.deviceId && entry.bridges[engine] === bridgeId), 403, "peer_denied");
            if (!historical || !Object.hasOwn(revision.keys, input.deviceId)) {
              revision.keys[input.deviceId] = input.wrappedCek;
            }
          }
          session.revisions[String(keyRevision)] = revision;
          // Retain bounded historical keys for in-flight snapshots; an expired
          // revision returns 404 and the client must refresh, never downgrade.
          for (const value of Object.keys(session.revisions).map(Number).sort((a, b) => b - a).slice(8)) delete session.revisions[String(value)];
          draft.sessionKeys[engine][sessionId] = session;
        }
      });
      response(res, 200, { ok: true }); return;
    }
    if (resource === "session-keys/lookup" && req.method === "POST") {
      // One request per catalog: a browser authenticating a large snapshot
      // needs one wrapped key per session, which must not cost one rate-
      // limited HTTP request each. Same authorization as the single GET.
      requireThat(credential.role === "web", 403, "web_required");
      const body = await jsonBody(req);
      requireThat(Array.isArray(body.requests) && body.requests.length <= 1000, 400, "session_key_lookup_invalid");
      const bridgePublicKey = store.value.deviceKeys[engine][bridgeId]?.publicKey;
      const keys = (body.requests as unknown[]).map((input) => {
        const request = isRecord(input) ? input : {};
        const sessionId = request.sessionId;
        const keyRevision = Number(request.keyRevision);
        if (!identifier(sessionId) || !positive(keyRevision)) return { error: "session_key_lookup_invalid" };
        const session = store.value.sessionKeys[engine][sessionId];
        if (!session || session.bridgeId !== bridgeId) return { sessionId, keyRevision, error: "session_unavailable" };
        const revision = session.revisions[String(keyRevision)];
        const wrappedCek = revision?.keys[credential.deviceId];
        if (!wrappedCek || !bridgePublicKey) return { sessionId, keyRevision, error: "key_unavailable" };
        return { sessionId, deviceId: credential.deviceId, keyRevision, peerRevision: revision.peerRevision, bridgeId, bridgePublicKey, wrappedCek };
      });
      response(res, 200, { keys }); return;
    }
    if (resource === "session-keys" && req.method === "GET") {
      requireThat(credential.role === "web", 403, "web_required");
      const device = url.searchParams.get("deviceId");
      requireThat(!device || device === credential.deviceId, 403, "scope_denied");
      const session = knownSession(tenant, engine, url.searchParams.get("sessionId"), bridgeId);
      const wanted = url.searchParams.get("keyRevision") ?? url.searchParams.get("e2eKeyRevision");
      const keyRevision = wanted === null ? Math.max(...Object.keys(session.revisions).map(Number)) : Number(wanted);
      requireThat(positive(keyRevision), 400, "key_revision_invalid");
      const revision = session.revisions[String(keyRevision)];
      const wrappedCek = revision?.keys[credential.deviceId];
      const bridgePublicKey = store.value.deviceKeys[engine][bridgeId]?.publicKey;
      requireThat(wrappedCek && bridgePublicKey, 404, "key_unavailable");
      response(res, 200, { sessionId: session.sessionId, deviceId: credential.deviceId, keyRevision, peerRevision: revision.peerRevision, bridgeId, bridgePublicKey, wrappedCek }); return;
    }
    if ((resource === "media" || resource === "media/upload") && req.method === "POST") {
      requireThat(uploads < limits.uploads && tenant.uploads < limits.uploadsPerTenant, 429, "upload_busy");
      if (req.headers["x-session-id"]) knownSession(tenant, engine, req.headers["x-session-id"], bridgeId);
      uploads++; tenant.uploads++;
      try {
        const bytes = await readBody(req, tenant.media.maxBytes + 16 * 1024);
        let payload = bytes;
        const contentType = req.headers["content-type"] ?? "";
        if (resource === "media/upload" && contentType.startsWith("multipart/form-data;")) {
          const form = await new Response(new Uint8Array(bytes).buffer, { headers: { "content-type": contentType } }).formData();
          const file = form.get("file");
          requireThat(file instanceof Blob && [...form.keys()].length === 1, 400, "file_required");
          payload = Buffer.from(await file.arrayBuffer());
        } else requireThat(contentType === "application/octet-stream", 415, "ciphertext_required");
        requireThat(active(tenant, credential), 401, "revoked");
        response(res, 201, await tenant.media.put(engine, credential, payload, origin()));
      } finally { uploads--; tenant.uploads--; }
      return;
    }
    if (resource === "media/sign" && req.method === "POST") {
      const body = await jsonBody(req);
      requireThat(Array.isArray(body.urls) && body.urls.length <= 50 && body.urls.every((url) => typeof url === "string" && url.length < 2048), 400, "urls_invalid");
      const urls = await Promise.all(body.urls.map((url) => tenant.media.authorizeUrl(String(url), engine, credential, origin(), store.value.mediaRevokedAt[engine], ownOrigins())));
      response(res, 200, { urls }); return;
    }
    throw new HttpError(405, "method_not_allowed");
  }

  const http = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    void handleHttp(req, res).catch((raw) => {
      if (res.headersSent) { res.destroy(); return; }
      const error = storageError(raw);
      const status = error instanceof HttpError ? error.status : error instanceof Error && error.message.startsWith("media_") ? 413 : 500;
      const code = error instanceof HttpError ? error.code : error instanceof Error && error.message.startsWith("media_") ? error.message : "internal_error";
      if (status >= 500) log?.("request_failed", { status, code: error instanceof Error ? error.name : "unknown" });
      response(res, status, { error: code });
    });
  });
  http.maxConnections = limits.httpConnections;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });

  function bridgeHeartbeat(socket: SocketState): void {
    send(socket.ws, { type: usesAgentChannel(socket.engine) ? "gb_heartbeat_ack" : "heartbeat_ack", e2eProtectedDeliveryPaused: false, bridgeReadiness: { policyAcknowledged: socket.policyAck, snapshotSynchronized: socket.snapshotAck } });
  }
  function bridgePolicy(socket: SocketState): Json {
    return { type: "e2e_policy", enabled: true, revision: 1, accountScope: socket.tenant.store.value.accountScope,
      ...(socket.engine === "cursor" && socket.hello?.selfhostRecovery === CURSOR_RECOVERY ? { selfhostRecovery: CURSOR_RECOVERY } : {}) };
  }
  function sequenceRouting(frame: unknown, bridge: SocketState, exchange: "sequence" | "push" = "sequence"): Json {
    // Routing metadata only. Endpoints share the strict protocol and verify
    // both identity proofs; this service never opens their ciphertext.
    const tenant = bridge.tenant;
    const fields = new Set(["type", "version", "payload", "accountScope", "engine", "bridgeId", "sourceDeviceId", "senderDeviceId", "bridgeEpoch", "peerRevision", "requestId"]);
    const push = exchange === "push";
    requireThat(isRecord(frame) && (push ? isPushType(frame.type) : isSequenceType(frame.type)) && frame.version === 1 && identifier(frame.requestId)
      && typeof frame.payload === "string" && frame.payload.length <= 2048 && Object.keys(frame).every(field => fields.has(field)), 400, `${exchange}_frame_invalid`);
    requireThat(active(tenant, bridge.credential) && tenant.bridges.get(key(bridge.engine, bridge.bridgeId)) === bridge
      && liveStatus(tenant, bridge.engine, bridge.bridgeId) === "ready"
      && (push ? bridge.hello?.pushRegistration === PUSH_REGISTRATION : bridge.hello?.sequenceRecovery === SEQUENCE_RECOVERY),
    409, `${exchange}_bridge_not_ready`);
    requireThat(frame.accountScope === tenant.store.value.accountScope && frame.engine === bridge.engine && frame.bridgeId === bridge.bridgeId
      && frame.sourceDeviceId === bridge.credential.deviceId && frame.bridgeEpoch === bridge.hello?.e2eBridgeEpoch
      && frame.peerRevision === tenant.store.value.peerRevisions[bridge.engine]
      && identifier(frame.senderDeviceId) && tenant.store.value.deviceKeys[bridge.engine][frame.senderDeviceId], 403, `${exchange}_scope_denied`);
    return frame;
  }
  function relayBridgeFrame(socket: SocketState, frame: Json): void {
    const tenant = socket.tenant;
    const store = tenant.store;
    requireThat(typeof frame.type === "string", 400, "frame_type_required");
    if (isPushType(frame.type)) {
      // Push registration replies go only to the phone that asked.
      const response = sequenceRouting(frame, socket, "push");
      requireThat(isBridgePushType(response.type), 403, "push_direction_denied");
      for (const client of tenant.clients) if (client.engine === socket.engine && client.bridgeId === socket.bridgeId
        && client.credential.deviceId === response.senderDeviceId && active(tenant, client.credential)) urgent(client, response);
      return;
    }
    if (isSequenceType(frame.type)) {
      const response = sequenceRouting(frame, socket);
      requireThat(response.type === "selfhost_sequence_challenge" || response.type === "selfhost_sequence_floor", 403, "sequence_direction_denied");
      for (const client of tenant.clients) if (client.engine === socket.engine && client.bridgeId === socket.bridgeId
        && client.credential.deviceId === response.senderDeviceId && active(tenant, client.credential)) {
        // Sequence replies never wait behind a catalog.
        if (client.outbox) {
          client.outbox.urgent(response);
          if (response.type === "selfhost_sequence_floor") client.outbox.releaseSnapshots();
        } else send(client.ws, response);
      }
      return;
    }
    if (frame.type === "heartbeat" || frame.type === "gb_heartbeat") { bridgeHeartbeat(socket); return; }
    if (frame.type === "e2e_policy_ack") {
      requireThat(frame.enabled !== false && frame.revision === 1 && socket.hello, 400, "policy_ack_invalid");
      socket.policyAck = true;
      if (usesAgentChannel(socket.engine) && frame.snapshotSynchronized === true && frame.e2ePeerRevision === store.value.peerRevisions[socket.engine]) socket.snapshotAck = true;
      bridgeHeartbeat(socket); status(tenant, socket.engine, socket.bridgeId); return;
    }
    if (frame.type === HELLO[socket.engine]) {
      requireThat(frame.bridgeId === undefined || frame.bridgeId === socket.bridgeId, 403, "bridge_identity_mismatch");
      requireThat(frame.e2eDeviceId === undefined || frame.e2eDeviceId === socket.bridgeId, 403, "bridge_identity_mismatch");
      requireThat(frame.e2eSenderDeviceId === undefined || frame.e2eSenderDeviceId === socket.bridgeId, 403, "bridge_identity_mismatch");
      requireThat(frame.sourceDeviceId === undefined || frame.sourceDeviceId === socket.bridgeId, 403, "bridge_identity_mismatch");
      requireThat(frame.accountDeviceId === undefined || frame.accountDeviceId === socket.credential.deviceId, 403, "bridge_identity_mismatch");
      if (socket.engine === "cursor" && frame.selfhostRecovery !== undefined) {
        requireThat(frame.selfhostRecovery === CURSOR_RECOVERY && frame.accountDeviceId === socket.credential.deviceId && identifier(frame.e2eBridgeEpoch), 400, "cursor_recovery_contract_invalid");
      }
      socket.hello = frame;
      if (usesAgentChannel(socket.engine)) requireThat(frame.protectedTransport === "selfhost-grok-v2" && frame.controlSessionId === "__grok_control__" && typeof frame.e2eBridgeEpoch === "string", 400, "grok_protected_transport_required");
      send(socket.ws, bridgePolicy(socket));
      status(tenant, socket.engine, socket.bridgeId);
    } else {
      requireThat(socket.hello && (familyAllowed(socket.engine, frame.type) || frame.type === "e2e_frame_rejected"), 403, "bridge_frame_denied");
    }
    // A peer registration can commit while the bridge still has protected
    // events in flight for the previous directory. The newcomer has no keys
    // for that generation. Apply the snapshot boundary to every routed E2E
    // frame, before relay or a durable Cursor transport acknowledgment.
    if (frame.e2eAadVersion === 2 || frame.e2ePeerRevision !== undefined) {
      requireThat(Number.isSafeInteger(frame.e2ePeerRevision) && Number(frame.e2ePeerRevision) >= 0, 400, "bridge_frame_peer_revision_invalid");
      if (frame.e2ePeerRevision !== store.value.peerRevisions[socket.engine]) return;
    }
    if (frame.type === SNAPSHOT[socket.engine]) {
      requireThat(Array.isArray(frame.sessions) && frame.sessions.length <= 5000, 400, "snapshot_invalid");
      // Directory ownership is established by authenticated key publication,
      // never by a browser-supplied session id.
      for (const row of frame.sessions) {
        requireThat(isRecord(row) && identifier(row.sessionId ?? row.id), 400, "snapshot_session_invalid");
      }
      // In-flight snapshots from before a peer change cannot reopen the gate.
      if (frame.e2ePeerRevision !== store.value.peerRevisions[socket.engine]) return;
      socket.snapshot = frame;
      socket.snapshotAck = true;
      // Cursor peer-change can supersede its initial policy job before that
      // job acknowledges. Complete the normal force-snapshot handshake again.
      if (!socket.policyAck && socket.engine === "cursor") send(socket.ws, bridgePolicy(socket));
      bridgeHeartbeat(socket);
      status(tenant, socket.engine, socket.bridgeId);
    }
    const acknowledgeCursor = socket.engine === "cursor" && frame.type === "cursor_event" && socket.hello?.selfhostRecovery === CURSOR_RECOVERY;
    if (acknowledgeCursor) {
      // This service cannot open the native proof. It admits the envelope only
      // from the authenticated bridge; endpoints still verify its AEAD proof.
      requireThat(encryptedCommandValid("cursor", frame, socket.bridgeId) && frame.e2eBridgeEpoch === socket.hello?.e2eBridgeEpoch &&
        frame.sourceDeviceId === socket.credential.deviceId && typeof frame.eventId === "string" && UUID.test(frame.eventId), 400, "cursor_recovery_event_invalid");
      knownSession(tenant, "cursor", frame.sessionId, socket.bridgeId);
    }
    const catalog = frame.type === SNAPSHOT[socket.engine] && !usesAgentChannel(socket.engine);
    for (const client of tenant.clients) if (client.engine === socket.engine && client.bridgeId === socket.bridgeId && active(tenant, client.credential)) {
      if (catalog && client.outbox) client.outbox.snapshot(frame); else deliver(client, frame);
    }
    if (acknowledgeCursor) {
      // Transport cleanup is safe even with no open browser only because the
      // negotiated bridge owns native history, current controls and receipts.
      // This acknowledgment never claims browser delivery or engine completion.
      send(socket.ws, { type: "cursor_event_ack", eventId: frame.eventId, sessionId: frame.sessionId,
        sourceDeviceId: socket.credential.deviceId, e2eBridgeEpoch: socket.hello!.e2eBridgeEpoch, selfhostRecovery: CURSOR_RECOVERY });
    }
  }
  async function relayClientFrame(socket: SocketState, message: Json): Promise<void> {
    const tenant = socket.tenant;
    const store = tenant.store;
    const epoch = tenant.epoch;
    if (message.type === "selfhost_ping") { urgent(socket, { type: "selfhost_pong", epoch }); return; }
    if (message.type === "selfhost_snapshot_ack") { socket.outbox?.acknowledge(Number.isSafeInteger(message.catalog) ? Number(message.catalog) : undefined); return; }
    if (message.type === "selfhost_sequence") {
      requireThat(message.epoch === epoch, 409, "stale_sequence_epoch");
      const bridge = tenant.bridges.get(key(socket.engine, socket.bridgeId));
      requireThat(bridge, 409, "sequence_bridge_not_ready");
      const frame = sequenceRouting(message.frame, bridge);
      requireThat(frame.senderDeviceId === socket.credential.deviceId
        && (frame.type === "selfhost_sequence_begin" || frame.type === "selfhost_sequence_confirm"), 403, "sequence_scope_denied");
      requireThat(send(bridge.ws, frame), 409, "sequence_bridge_not_ready");
      socket.outbox?.holdSnapshots(SEQUENCE_EXCHANGE_MS);
      return;
    }
    if (message.type === "selfhost_push") {
      requireThat(message.epoch === epoch, 409, "stale_push_epoch");
      const bridge = tenant.bridges.get(key(socket.engine, socket.bridgeId));
      requireThat(bridge, 409, "push_bridge_not_ready");
      const frame = sequenceRouting(message.frame, bridge, "push");
      requireThat(frame.senderDeviceId === socket.credential.deviceId && isPhonePushType(frame.type), 403, "push_scope_denied");
      requireThat(send(bridge.ws, frame), 409, "push_bridge_not_ready");
      return;
    }
    requireThat(message.type === "selfhost_send" && message.epoch === epoch && identifier(message.operationId) && isRecord(message.frame), 409, "stale_epoch_or_invalid_frame");
    const frame = message.frame;
    const type = frame.type;
    requireThat(typeof type === "string", 400, "frame_type_required");
    if (socket.engine === "codex" && type === "cc_refresh_sessions" && isRecord(frame.codexWindow)) {
      frame.codexWindow = { ...frame.codexWindow, requester: socket.credential.deviceId };
    }
    const kind = operationKind(socket.engine, type);
    requireThat(kind, 403, "operation_not_supported");
    requireThat(frame.engine === undefined || frame.engine === socket.engine || (socket.engine === "cc" && frame.engine === "claude"), 403, "engine_mismatch");
    requireThat(frame.bridgeId === undefined || frame.bridgeId === socket.bridgeId, 403, "bridge_mismatch");
    requireThat(frame.sourceDeviceId === undefined || frame.sourceDeviceId === socket.bridgeId, 403, "bridge_mismatch");
    requireThat(frame.preferredMachineId === undefined || frame.preferredMachineId === socket.bridgeId, 403, "bridge_mismatch");
    const creation = type === "cc_create_turn" || type === "cursor_create_turn" || type === "cc_term_start";
    const sessionId = type.endsWith("_create_turn") ? frame.provisionalSessionId : frame.sessionId;
    const bootstrap = creation && frame.e2eBootstrapVersion === 1;
    if (bootstrap) {
      requireThat(identifier(sessionId) && positive(frame.keyEpoch) && frame.e2eKeyRevision === frame.keyEpoch && validWrap(frame.wrappedCek), 400, "bootstrap_invalid");
      requireThat(frame.preferredMachineId === socket.bridgeId && store.value.deviceKeys[socket.engine][socket.bridgeId], 403, "bootstrap_bridge_required");
      requireThat(!store.value.sessionKeys[socket.engine][sessionId], 409, "bootstrap_session_exists");
      if (type.endsWith("_create_turn")) requireThat(identifier(frame.intentId) && (frame.sessionId === undefined || frame.sessionId === sessionId), 400, "bootstrap_intent_invalid");
    } else if (requiresSession(type)) knownSession(tenant, socket.engine, sessionId, socket.bridgeId);
    const bridge = tenant.bridges.get(key(socket.engine, socket.bridgeId));
    requireThat(bridge && liveStatus(tenant, socket.engine, socket.bridgeId) === "ready", 409, "bridge_not_ready");
    if (kind === "write") {
      requireThat(encryptedCommandValid(socket.engine, frame, socket.credential.deviceId), 400, "encrypted_command_required");
      requireThat(frame.e2eBridgeEpoch === bridge.hello?.e2eBridgeEpoch, 409, "bridge_epoch_changed");
      requireThat(frame.e2ePeerRevision === store.value.peerRevisions[socket.engine], 409, "peer_revision_changed");
      if (!bootstrap) {
        const session = knownSession(tenant, socket.engine, sessionId, socket.bridgeId);
        const newestRevision = Math.max(...Object.keys(session.revisions).map(Number));
        requireThat(frame.e2eKeyRevision === newestRevision && session.revisions[String(newestRevision)]?.keys[socket.credential.deviceId], 409, "key_revision_changed");
      }
      const operationId = String(message.operationId);
      await store.mutate((draft) => {
        requireThat(draft.credentials.some((entry) => entry.id === socket.credential.id && !entry.revokedAt), 401, "revoked");
        requireThat(frame.e2ePeerRevision === draft.peerRevisions[socket.engine], 409, "peer_revision_changed");
        if (bootstrap) {
          // Browser bootstrap keys remain provisional until the bridge unwraps,
          // authenticates and publishes its authoritative session key.
          const namespace = `bootstrap:${socket.engine}:${socket.bridgeId}`;
          const reservations = draft.operations[namespace] ?? {};
          requireThat(!draft.sessionKeys[socket.engine][String(sessionId)], 409, "bootstrap_session_exists");
          requireThat(!Object.hasOwn(reservations, String(sessionId)), 409, "outcome_unknown");
          requireThat(Object.keys(reservations).length < 5000, 409, "bootstrap_capacity");
          reservations[String(sessionId)] = Date.now();
          draft.operations[namespace] = reservations;
        }
        const operations = draft.operations[socket.credential.id] ?? {};
        // Both the outer operation and native request identity are retained.
        // A caller cannot replay a lost operation by only changing the wrapper.
        const ids = [operationId, ...(identifier(frame.requestId) ? [`request:${frame.requestId}`] : []), ...(identifier(frame.intentId) ? [`intent:${frame.intentId}`] : []), ...(identifier(frame.e2eFrameId) ? [`frame:${frame.e2eFrameId}`] : [])].map((id) => `${socket.engine}:${socket.bridgeId}:${id}`);
        requireThat(ids.every((id) => !Object.hasOwn(operations, id)), 409, "outcome_unknown");
        requireThat(Object.keys(operations).length + ids.length <= 30_000, 409, "operation_receipt_capacity");
        for (const id of ids) operations[id] = Date.now();
        draft.operations[socket.credential.id] = operations;
      });
    }
    // Recheck after durable admission: revocation or reconnect may have won
    // while the journal flushed. A reserved operation is never auto-replayed.
    requireThat(active(tenant, socket.credential) && tenant.bridges.get(key(socket.engine, socket.bridgeId)) === bridge && bridge.ws.readyState === WebSocket.OPEN, 409, kind === "write" ? "outcome_unknown" : "bridge_not_ready");
    requireThat(send(bridge.ws, frame), 409, kind === "write" ? "outcome_unknown" : "bridge_not_ready");
    urgent(socket, { type: "selfhost_forwarded", operationId: message.operationId, epoch });
  }
  function urgent(socket: SocketState, frame: unknown): boolean {
    return socket.outbox ? socket.outbox.urgent(frame) : send(socket.ws, frame);
  }
  function attach(ws: WebSocket, initial?: SocketState, from?: string): void {
    allSockets.add(ws);
    let socket = initial;
    // Pre-authentication slot of a phone socket, released on auth or close.
    let pending = initial ? undefined : from;
    const releasePending = () => {
      if (pending === undefined) return;
      const left = (preAuth.get(pending) ?? 1) - 1;
      if (left > 0) preAuth.set(pending, left); else preAuth.delete(pending);
      preAuthTotal--; pending = undefined;
    };
    let chain: Promise<void> = Promise.resolve();
    let queued = 0;
    const deadline = setTimeout(() => { if (!socket) ws.close(4001, "authentication_timeout"); }, 5000);
    deadline.unref();
    ws.on("pong", () => { if (socket) socket.lastSeen = Date.now(); });
    ws.on("error", () => undefined);
    ws.on("message", (raw: RawData, binary: boolean) => {
      if (++queued > 128) { ws.close(1013, "queue_limit"); return; }
      chain = chain.then(async () => {
        requireThat(!binary, 400, "json_required");
        let message: unknown;
        try { message = JSON.parse(raw.toString()); } catch { throw new HttpError(400, "invalid_json"); }
        requireThat(isRecord(message), 400, "object_required");
        if (!socket) {
          requireThat(message.type === "selfhost_auth" && typeof message.token === "string" && isEngine(message.engine), 401, "unauthorized");
          const found = await authenticateToken(message.token, message.computerId);
          requireThat(found?.credential.role === "web", 401, "unauthorized");
          const { tenant, credential } = found;
          requireThat(tenant.store.healthy, 503, "service_storage_unavailable");
          const store = tenant.store;
          const engine = message.engine;
          const bridgeId = scoped(credential, engine, message.bridgeId);
          requireThat(store.value.deviceKeys[engine][credential.deviceId], 409, "device_key_required");
          requireThat([...tenant.clients].filter((entry) => entry.credential.id === credential.id).length < 8, 429, "connection_limit");
          requireThat(tenant.sockets.size < limits.socketsPerTenant, 429, "connection_limit");
          // Current clients acknowledge each catalog so only one is ever in flight.
          const acknowledged = message.snapshotAcks === 1;
          const readinessUpdates = Array.isArray(message.features) && message.features.includes("engine_readiness");
          socket = { ws, tenant, credential, engine, bridgeId, policyAck: true, snapshotAck: false, readinessUpdates, lastSeen: Date.now(), budget: 120, budgetAt: Date.now(),
            // Only current clients are known to run the sequence exchange
            // right after their first catalog; older ones are never held.
            outbox: new ClientOutbox(ws, acknowledged, { firstExchangeMs: acknowledged ? 20_000 : 0 }) };
          tenant.clients.add(socket); tenant.sockets.add(ws); releasePending(); clearTimeout(deadline);
          const bridge = tenant.bridges.get(key(engine, bridgeId));
          const wasReady = !!bridge && liveStatus(tenant, engine, bridgeId) === "ready";
          // A joining phone must never change readiness for the phones that
          // are already synchronized, nor make the computer rescan its whole
          // catalog: the latest authenticated catalog goes to this phone only,
          // which verifies it end to end. Agent-channel catalogs travel inside
          // the bridge's protected envelope and older clients reject replayed
          // catalogs; for those the computer still republishes its catalog,
          // and readiness waits for it as before.
          const replay = wasReady && acknowledged && !!bridge!.snapshot && !usesAgentChannel(engine);
          if (wasReady && !replay) { bridge!.snapshot = undefined; bridge!.snapshotAck = false; }
          const readiness = tenant.engineReadiness.get(engine);
          socket.outbox!.ordered({ type: "selfhost_ready", version: 1, epoch: tenant.epoch, engine, bridgeId, deviceId: credential.deviceId, peerRevision: store.value.peerRevisions[engine], online: !!bridge, status: liveStatus(tenant, engine, bridgeId),
            ...(acknowledged ? { snapshotAcks: true } : {}), ...(readiness ? { engineReadiness: readiness } : {}) });
          if (bridge?.hello) socket.outbox!.ordered(bridge.hello);
          if (replay) {
            const current = bridge!.snapshot!;
            const held = isRecord(message.catalog) ? message.catalog : undefined;
            // A reconnecting phone still holds an authenticated catalog of this
            // same computer process and peer generation: it can prove its
            // sequence right away; the current catalog follows.
            if (held && held.epoch === current.e2eBridgeEpoch && held.peerRevision === current.e2ePeerRevision) {
              socket.outbox!.ordered({ type: "selfhost_catalog_held", e2eBridgeEpoch: current.e2eBridgeEpoch, e2ePeerRevision: current.e2ePeerRevision });
              socket.outbox!.firstCatalogSent();
            }
            if (!(held && held.epoch === current.e2eBridgeEpoch && held.sequence === current.e2eSequence)) socket.outbox!.snapshot(current);
          } else if (wasReady) {
            status(tenant, engine, bridgeId);
            send(bridge!.ws, engine === "cursor" ? bridgePolicy(bridge!) : { type: "e2e_peer_keys_changed", revision: store.value.peerRevisions[engine] });
          }
          return;
        }
        requireThat(active(socket.tenant, socket.credential), 401, "revoked");
        const now = Date.now();
        socket.lastSeen = now;
        socket.budget = Math.min(120, socket.budget + (now - socket.budgetAt) / 1000 * 60); socket.budgetAt = now;
        requireThat(--socket.budget >= 0, 429, "rate_limited");
        if (socket.credential.role === "bridge") relayBridgeFrame(socket, message);
        else {
          try { await relayClientFrame(socket, message); }
          catch (raw) {
            const error = storageError(raw);
            if (!(error instanceof HttpError)) throw error;
            send(ws, { type: "selfhost_error", code: error.code, operationId: message.operationId, epoch: socket.tenant.epoch });
          }
        }
      }).catch((error) => {
        // Self-hosted services always named their (only) epoch here.
        const epoch = socket?.tenant.epoch ?? (options.defaultTenant ? tenants.get(options.defaultTenant)?.epoch : undefined);
        send(ws, { type: "selfhost_error", code: error instanceof HttpError ? error.code : "internal_error", ...(epoch ? { epoch } : {}) });
        ws.close(error instanceof HttpError && error.status === 429 ? 1013 : 4001, "request_rejected");
      }).finally(() => { queued--; });
    });
    ws.on("close", () => {
      clearTimeout(deadline); allSockets.delete(ws); releasePending();
      if (!socket) return;
      const tenant = socket.tenant;
      tenant.sockets.delete(ws); tenant.lastUsed = Date.now();
      socket.outbox?.dispose();
      tenant.clients.delete(socket);
      if (tenant.bridges.get(key(socket.engine, socket.bridgeId)) === socket) { tenant.bridges.delete(key(socket.engine, socket.bridgeId)); status(tenant, socket.engine, socket.bridgeId); }
    });
  }
  const reject = (stream: import("node:stream").Duplex, code: number) => stream.end(`HTTP/1.1 ${code} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  http.on("upgrade", (req, stream, head) => {
    void (async () => {
      requireThat(!closing, 503, "closing"); checkHeaders(req);
      const url = new URL(req.url ?? "/", requestOrigin(req));
      requireThat(!url.search && !url.hash && allSockets.size < limits.sockets, 400, "invalid_upgrade");
      if (url.pathname === "/selfhost/connect") {
        const from = source(req);
        const counted = Number.isFinite(limits.preAuthSockets);
        if (counted) {
          requireThat(preAuthTotal < limits.preAuthSockets && (preAuth.get(from) ?? 0) < limits.preAuthSocketsPerSource, 429, "connection_limit");
          chargeUnauthenticated(req);
        }
        wss.handleUpgrade(req, stream, head, (ws) => {
          // Counted once the socket exists; attach releases it on auth or close.
          if (counted) { preAuth.set(from, (preAuth.get(from) ?? 0) + 1); preAuthTotal++; }
          attach(ws, undefined, counted ? from : undefined);
        });
        return;
      }
      const engine = ENGINES.find((item) => BRIDGE_PATHS[item] === url.pathname);
      requireThat(engine, 404, "not_found");
      const { tenant, credential } = await auth(req);
      requireThat(credential.role === "bridge", 403, "bridge_required");
      const bridgeId = scoped(credential, engine);
      requireThat(!tenant.bridges.has(key(engine, bridgeId)), 409, "bridge_already_connected");
      requireThat(tenant.sockets.size < limits.socketsPerTenant, 429, "connection_limit");
      requireThat(!closing && allSockets.size < limits.sockets, 503, "closing");
      wss.handleUpgrade(req, stream, head, (ws) => {
        // Another connection may have won while this one authenticated.
        if (tenant.bridges.has(key(engine, bridgeId))) { ws.close(4009, "bridge_already_connected"); return; }
        const socket: SocketState = { ws, tenant, credential, engine, bridgeId, policyAck: false, snapshotAck: false, lastSeen: Date.now(), budget: 120, budgetAt: Date.now() };
        tenant.bridges.set(key(engine, bridgeId), socket); tenant.sockets.add(ws); attach(ws, socket); status(tenant, engine, bridgeId);
      });
    })().catch((error) => {
      const code = error instanceof HttpError ? error.status : 500;
      if (error instanceof HttpError && error.status === 429) log?.("admission_rejected", { reason: error.code });
      reject(stream, code);
    });
  });
  const heartbeat = setInterval(() => {
    for (const tenant of tenants.values()) for (const socket of [...tenant.clients, ...tenant.bridges.values()]) {
      if (Date.now() - socket.lastSeen > 90_000) socket.ws.terminate();
      else if (socket.ws.readyState === WebSocket.OPEN) socket.ws.ping();
    }
  }, 30_000);
  heartbeat.unref();
  return {
    tenant: tenantById,
    /** Counts for operators: never tokens, keys or frames. */
    stats() {
      let bridges = 0, clients = 0;
      for (const tenant of tenants.values()) { bridges += tenant.bridges.size; clients += tenant.clients.size; }
      return { computersLoaded: tenants.size, bridges, phones: clients, sockets: allSockets.size, preAuth: preAuthTotal, invitations: invitations.size };
    },
    async listen(port = Number(publicUrl.port || (publicUrl.protocol === "https:" ? 443 : 80)), host = "127.0.0.1"): Promise<string> {
      await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(port, host, () => { http.off("error", reject); resolve(); }); });
      const address = http.address();
      if (publicUrl.port === "0" && typeof address === "object" && address) publicUrl.port = String(address.port);
      return origin();
    },
    async close(): Promise<void> {
      closing = true; clearInterval(heartbeat); clearInterval(sweeper);
      for (const ws of allSockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      try {
        await new Promise<void>((resolve, reject) => http.close((error) => error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve()));
      } finally {
        for (const tenant of tenants.values()) await tenant.context.release?.().catch(() => undefined);
        tenants.clear();
        await directory.close();
      }
    },
  };
}
