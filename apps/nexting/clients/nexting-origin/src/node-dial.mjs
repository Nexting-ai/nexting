/** Verified dial for the service hosts in product.mjs.
 *
 * Happy path: one ordinary TLS handshake to the system-resolved name; the
 * chain is judged (OS trust + name + pin) on that same handshake and the
 * socket then carries the request. Pooling stays with the caller's agent.
 *
 * Only after that handshake is rejected (or the route is dead) does the walk
 * try remembered verified addresses and a lookup that skips the system cache,
 * within the caller's budget. The winning route is sticky for a while so the
 * next connection is again a single handshake. Tokens stay with the caller. */
import dns from "node:dns";
import https from "node:https";
import tls from "node:tls";
import { Readable } from "node:stream";
import { NEXTING_HOSTS, ORIGIN_BUDGET_MS, isNextingHost, pinMatches } from "./policy.mjs";
import { chainSpkiHex, classifyTrustError, connectTls, openProxySocket, probeAddress } from "./probe.mjs";
import { defaultAddressFile, rememberedFor, rememberVerified } from "./remember.mjs";
import { selectVerifiedAddress } from "./select.mjs";
import { ORIGIN_REPORT_PATH } from "./product.mjs";
import { createTelemetry, defaultTelemetryFile } from "./telemetry.mjs";

const CHECK = Symbol.for("nexting.origin.check");
const DOH_SERVERS = ["8.8.8.8", "223.5.5.5"];
const LOOKUP_TIMEOUT_MS = 1500;
/** Share of the budget the system route may use before the walk starts. */
const FIRST_ROUTE_SHARE = 0.6;
/** How long a recovered route stays first after a rejection. */
const STICKY_MS = 10 * 60 * 1000;
/** A healthy system address is remembered at most this often per host. */
const REMEMBER_EVERY_MS = 60 * 60 * 1000;

const sticky = new Map();
const rememberedAt = new Map();
// Alternate a full fallback attempt with one that leaves time for later addresses.
const rejectedHosts = new Map();
const telemetryGate = { checked: false, pending: false, nextAt: 0, inflight: undefined };

export function checkIdentity(host, cert) {
  const nameError = tls.checkServerIdentity(host, cert);
  if (nameError) return nameError;
  if (!isNextingHost(host)) return undefined;
  if (!pinMatches(chainSpkiHex(cert))) {
    const error = new Error("Nexting origin certificate was not verified");
    error.code = "ERR_TLS_CERT_ALTNAME_INVALID";
    return error;
  }
  return undefined;
}

export function installIdentityCheck() {
  globalThis[CHECK] = checkIdentity;
}

export function configuredProxy(host, env = process.env) {
  if (!isNextingHost(host)) return undefined;
  if (env.NEXTING_CC_PROXY !== undefined) return env.NEXTING_CC_PROXY.trim() || undefined;
  const noProxy = env.NO_PROXY || env.no_proxy || "";
  if (hostBypassesProxy(host, noProxy)) return undefined;
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function hostBypassesProxy(host, noProxy) {
  for (const raw of String(noProxy).split(",")) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    entry = entry.replace(/:\d+$/, "");
    const suffix = entry.startsWith(".") ? entry : `.${entry}`;
    if (host === entry || host.endsWith(suffix)) return true;
  }
  return false;
}

function canonical(host) {
  return String(host ?? "").trim().toLowerCase().replace(/\.+$/, "");
}

function deviceId(env = process.env) {
  const value = env.NEXTING_COMPUTER_DEVICE || env.NEXTING_DEVICE_ID || "unscoped";
  return String(value).trim().slice(0, 128) || "unscoped";
}

function bounded(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(1, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

async function defaultSystem(host) {
  const records = await bounded(dns.promises.lookup(host, { all: true, verbatim: true }), LOOKUP_TIMEOUT_MS, []);
  return records.map((record) => record.address);
}

async function defaultDoh(host) {
  const resolver = new dns.promises.Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 });
  resolver.setServers(DOH_SERVERS);
  const [v4, v6] = await Promise.all([
    bounded(resolver.resolve4(host), LOOKUP_TIMEOUT_MS * DOH_SERVERS.length, []),
    bounded(resolver.resolve6(host), LOOKUP_TIMEOUT_MS * DOH_SERVERS.length, []),
  ]);
  return [...v4, ...v6];
}

/** Forget a sticky route (e.g. after the caller saw the connection die). */
export function invalidate(host) {
  sticky.delete(canonical(host));
}

/** The fallback walk: system, remembered, then a non-system lookup. Each
 * candidate is one TLS handshake whose accepted socket is kept, so the
 * winner carries the request. `deps` is injectable for tests. */
export async function selectOnce(host, options = {}) {
  if (!isNextingHost(host)) return { state: "searching", elapsedMs: 0, observations: [] };
  const now = options.now ?? (() => Date.now());
  const file = options.addressFile ?? defaultAddressFile();
  const proxyUrl = options.proxyUrl;
  const deps = options.deps ?? {
    now,
    budgetMs: options.budgetMs ?? ORIGIN_BUDGET_MS,
    exclude: options.exclude,
    retry: options.retry,
    systemAddresses: options.skipSystem ? async () => [] : defaultSystem,
    remembered: (name) => rememberedFor(file, name, now()),
    dohAddresses: defaultDoh,
    probe: (name, address, timeoutMs) => probeAddress(name, address, timeoutMs, {
      proxyUrl, port: options.port, keep: options.keep, alpn: options.alpn,
    }),
  };
  const plan = await selectVerifiedAddress(host, deps);
  if (!options.deps && plan.state === "verified") {
    await rememberVerified(file, host, plan.address, now()).catch(() => {});
  }
  return plan;
}

async function recordPlan(host, plan, file = defaultTelemetryFile()) {
  if (!ORIGIN_REPORT_PATH) return;
  const telemetry = createTelemetry({ file });
  const id = deviceId();
  const occurredAt = Date.now();
  for (const observation of plan.observations ?? []) {
    await telemetry.record({
      hostname: host,
      path: observation.path,
      result: "rejected",
      rejection: observation.rejection,
      leafOrg: observation.leafOrg,
      spkiPrefix: observation.spkiPrefix,
      elapsedMs: Math.max(0, Math.round(observation.elapsedMs ?? 0)),
      deviceId: id,
      occurredAt,
    });
  }
  if (plan.state === "verified") {
    await telemetry.record({
      hostname: host,
      path: plan.path,
      result: "verified",
      winningPath: plan.path,
      elapsedMs: Math.max(0, Math.round(plan.elapsedMs ?? 0)),
      deviceId: id,
      occurredAt,
    });
  } else {
    await telemetry.record({
      hostname: host,
      path: plan.observations?.at(-1)?.path ?? "system",
      result: "exhausted",
      elapsedMs: Math.max(0, Math.round(plan.elapsedMs ?? 0)),
      deviceId: id,
      occurredAt,
    });
  }
  telemetryGate.checked = true;
  telemetryGate.pending = true;
}

/** Every route failed. `originTrustRejected` separates "a certificate that is
 * not Nexting's was presented" (interception: OS trust, name or pin) from a
 * route that never answered (DNS, TCP, proxy, timeout). The pinning decision
 * itself is unchanged; this only names why the walk ended. */
export function searchingError(observations = []) {
  const error = new Error("origin_searching");
  error.code = "ENOTFOUND";
  error.originSearching = true;
  const rejections = [...new Set(observations.map((item) => item?.rejection).filter((item) => typeof item === "string" && item !== "timeout"))];
  error.originTrustRejected = rejections.length > 0;
  if (rejections.length) error.originRejections = rejections;
  return error;
}

function noteHealthyAddress(host, socket, options) {
  if (options.proxyUrl) return;
  const address = socket.remoteAddress;
  const clock = Date.now();
  if (!address || clock - (rememberedAt.get(host) ?? 0) < REMEMBER_EVERY_MS) return;
  rememberedAt.set(host, clock);
  void rememberVerified(options.addressFile ?? defaultAddressFile(), host, address, clock).catch(() => {});
}

/** One verified TLS socket for a Nexting host. Resolves with an open,
 * judged socket or rejects with `originSearching`. Never longer than
 * `timeoutMs` (default 8 s). */
export async function dialVerified(hostname, options = {}) {
  const host = canonical(hostname);
  if (!isNextingHost(host)) throw searchingError();
  const port = Number(options.port || 443);
  const budgetMs = Math.max(1, Math.min(ORIGIN_BUDGET_MS, Number(options.timeoutMs) || ORIGIN_BUDGET_MS));
  const started = Date.now();
  const remaining = () => budgetMs - (Date.now() - started);
  const alpn = options.alpn;
  const proxyUrl = options.proxyUrl;
  const observations = [];

  const retry = rejectedHosts.get(host) === true;
  const route = sticky.get(host);
  if (route && route.until > started) {
    const kept = await probeAddress(host, route.address, Math.max(1, remaining() * FIRST_ROUTE_SHARE), {
      proxyUrl: route.via === "proxy" ? proxyUrl : undefined,
      proxyFirst: route.via === "proxy",
      port, keep: true, alpn,
    });
    if (kept?.ok && kept.socket) return kept.socket;
    sticky.delete(host);
    observations.push({ path: "remembered", rejection: kept?.rejection ?? "timeout", leafOrg: kept?.leafOrg, spkiPrefix: kept?.spkiPrefix, elapsedMs: Date.now() - started });
  } else {
    // Happy path: the system resolver's answer, one handshake, judged in place.
    const first = await probeAddress(host, host, Math.max(1, remaining() * FIRST_ROUTE_SHARE), {
      proxyUrl, proxyFirst: Boolean(proxyUrl), port, keep: true, alpn,
    });
    if (first?.ok && first.socket) {
      if (rejectedHosts.delete(host)) {
        void recordPlan(host, { state: "verified", path: "system", elapsedMs: Date.now() - started, observations: [] }, options.telemetryFile).catch(() => {});
      }
      noteHealthyAddress(host, first.socket, { proxyUrl, addressFile: options.addressFile });
      return first.socket;
    }
    observations.push({ path: "system", rejection: first?.rejection ?? "timeout", leafOrg: first?.leafOrg, spkiPrefix: first?.spkiPrefix, elapsedMs: Date.now() - started });
  }

  // Not the happy path any more: walk the alternatives inside what is left.
  const plan = remaining() > 0
    ? await selectOnce(host, {
      proxyUrl, port, alpn, keep: true,
      budgetMs: remaining(),
      retry,
      skipSystem: !route,
      exclude: route ? [route.address] : [],
      addressFile: options.addressFile,
    })
    : { state: "searching", elapsedMs: budgetMs, observations: [] };
  plan.observations = [...observations, ...(plan.observations ?? [])];
  rejectedHosts.set(host, !retry);
  void recordPlan(host, plan, options.telemetryFile).catch(() => {});
  if (plan.state === "verified" && plan.socket) {
    rejectedHosts.delete(host);
    sticky.set(host, { address: plan.address, via: plan.via, until: Date.now() + STICKY_MS });
    return plan.socket;
  }
  throw searchingError(plan.observations);
}

/** https.Agent `createConnection` hook. Completes through `callback` once a
 * judged socket exists. Non-Nexting hosts keep the default dial. */
export function connectVerified(options, extras, callback) {
  const done = typeof extras === "function" ? extras : callback;
  const settings = typeof extras === "function" ? {} : (extras ?? {});
  const servername = String(options.servername || "");
  const named = isNextingHost(servername) ? servername : String(options.host || options.hostname || "");
  if (!isNextingHost(named)) return tls.connect(options);
  void dialVerified(named, {
    port: options.port,
    proxyUrl: settings.proxyUrl,
    alpn: options.ALPNProtocols,
    timeoutMs: settings.timeoutMs ?? options.timeout,
  }).then((socket) => done(null, socket), (error) => done(error));
  return undefined;
}

/** An https.Agent that only hands out judged sockets for Nexting hosts.
 * keepAlive on: pooled reuse, one handshake per new socket. keepAlive off:
 * one-shot sockets (WebSocket upgrades must not return to a pool). */
export function createVerifiedAgent(options = {}) {
  const keepAlive = options.keepAlive !== false;
  const agent = new https.Agent(keepAlive
    ? { keepAlive: true, maxSockets: options.maxSockets ?? 8, scheduling: "lifo" }
    : { keepAlive: false, maxSockets: 1, maxCachedSessions: 0 });
  agent.createConnection = (connectionOptions, callback) => {
    if (!callback) return tls.connect(connectionOptions);
    return connectVerified(connectionOptions, { proxyUrl: options.proxyUrl, timeoutMs: options.timeoutMs }, callback);
  };
  return Object.assign(agent, { async close() { agent.destroy(); } });
}

function headerObject(input, init) {
  const headers = {};
  const source = new Headers(init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
  source.forEach((value, key) => {
    if (key === "proxy-authorization") return;
    headers[key] = value;
  });
  return headers;
}

let sharedAgent;
function sharedVerifiedAgent() {
  sharedAgent ??= createVerifiedAgent({ keepAlive: true, proxyUrl: configuredProxy(NEXTING_HOSTS[0]) });
  return sharedAgent;
}

/** fetch-shaped request over a verified agent. The default agent is a
 * shared keep-alive pool; the response body streams as it arrives. */
export function fetchVerified(input, init, options = {}) {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const headers = headerObject(input, init);
  headers.host = url.host;
  const method = init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
  const agent = options.agent ?? sharedVerifiedAgent();
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: url.hostname,
      servername: url.hostname,
      port: Number(url.port || 443),
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      agent,
      signal: init?.signal,
    }, (res) => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value == null) continue;
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else responseHeaders.append(key, value);
      }
      const status = res.statusCode ?? 0;
      const bodyless = status === 204 || status === 304 || method === "HEAD";
      if (bodyless) res.resume();
      resolve(new Response(bodyless ? null : Readable.toWeb(res), { status, headers: responseHeaders }));
    });
    req.on("error", reject);
    const body = init?.body ?? (typeof Request !== "undefined" && input instanceof Request ? input.body : undefined);
    if (body == null) req.end();
    else if (typeof body === "string" || body instanceof Uint8Array || Buffer.isBuffer(body)) req.end(body);
    else if (body instanceof ArrayBuffer) req.end(Buffer.from(body));
    else if (typeof body?.getReader === "function") Readable.fromWeb(body).pipe(req);
    else req.end(String(body));
  });
}

/** Post pending developer events at most once per backoff window. A no-op
 * (no file read) on the happy path once this process knows nothing is
 * pending. */
export function flushTelemetry(authorization, options = {}) {
  if (!authorization || !ORIGIN_REPORT_PATH) return Promise.resolve({ posted: 0 });
  const clock = Date.now();
  if (telemetryGate.inflight) return telemetryGate.inflight;
  if (telemetryGate.checked && (!telemetryGate.pending || clock < telemetryGate.nextAt)) {
    return Promise.resolve({ posted: 0, deferred: true });
  }
  const telemetry = createTelemetry({ file: options.telemetryFile ?? defaultTelemetryFile() });
  const host = isNextingHost(options.host) ? canonical(options.host) : NEXTING_HOSTS[0];
  telemetryGate.inflight = telemetry.flush(async (body) => {
    const response = await fetchVerified(`https://${host}${ORIGIN_REPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(body),
    }, options.agent ? { agent: options.agent } : {});
    await response.arrayBuffer().catch(() => undefined);
    return response.status;
  }).then((result) => {
    telemetryGate.checked = true;
    telemetryGate.pending = result.posted === 0 && Boolean(result.nextFlushAt);
    telemetryGate.nextAt = result.nextFlushAt ?? 0;
    return result;
  }, () => {
    telemetryGate.checked = true;
    telemetryGate.nextAt = Date.now() + 10 * 60 * 1000;
    return { posted: 0 };
  }).finally(() => {
    telemetryGate.inflight = undefined;
  });
  return telemetryGate.inflight;
}

export { classifyTrustError, connectTls, openProxySocket };
