import { Agent, ProxyAgent, type Dispatcher } from "undici";
import { createOwnedProxyAgent } from "./owned-proxy-agent.js";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { createNetworkResourceBudget, fetchWithResourceBudget, type NetworkResourceBudget } from "./network-resource-budget.js";
import { selfHostedProfileEnabled } from "./bridge-profile.js";

type Environment = Record<string, string | undefined>;

function repeatableBody(body: BodyInit | null | undefined): boolean {
  const limit = 8 * 1024 * 1024;
  if (typeof body === "string") return Buffer.byteLength(body) <= limit;
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString()) <= limit;
  if (body instanceof Blob) return body.size <= limit;
  return (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) && body.byteLength <= limit;
}

/** Generic proxy variables, in the precedence the origin dial uses. */
export const AMBIENT_PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;

export type AmbientControlProxy = {
  /** Variable names that carried a value (names only, never values). */
  ambientKeys: string[];
  /** The first present variable, by precedence. */
  sourceKey: string;
  /** host:port of that proxy; never userinfo, path or query. Null when unparseable. */
  proxyHint: string | null;
  /** True when the bridge can route Cloud traffic through it (http/https). */
  usable: boolean;
};

/** Read-only view of this process's generic proxy variables. */
export function detectAmbientControlProxy(ambient: Environment = process.env): AmbientControlProxy | null {
  const ambientKeys = AMBIENT_PROXY_KEYS.filter(key => ambient[key]?.trim());
  if (ambientKeys.length === 0) return null;
  const sourceKey = ambientKeys[0];
  let proxyHint: string | null = null;
  let usable = false;
  try {
    const url = new URL(ambient[sourceKey]!.trim());
    const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
    if (url.hostname) proxyHint = port ? `${url.hostname}:${port}` : url.hostname;
    usable = url.protocol === "http:" || url.protocol === "https:";
  } catch { /* hint stays null; the value is never echoed */ }
  return { ambientKeys: [...ambientKeys], sourceKey, proxyHint, usable };
}

/** Generic proxy variables are present but the bridge has no explicit Cloud
 * route. Carries only names and host:port, never credentials. */
export class ControlRouteRequiredError extends Error {
  readonly code = "CONTROL_ROUTE_REQUIRED";
  readonly proxyHint: string | null;
  readonly ambientKeys: string[];
  readonly proxyUsable: boolean;
  constructor(detected: AmbientControlProxy) {
    super("control_proxy_selection_required: set NEXTING_CC_PROXY to a Cloud proxy or an explicit empty string for system routing");
    this.name = "ControlRouteRequiredError";
    this.proxyHint = detected.proxyHint;
    this.ambientKeys = detected.ambientKeys;
    this.proxyUsable = detected.usable;
  }
}

/** Only the dedicated control setting may route Cloud traffic. Model and
 * ambient generic proxy variables remain private to their existing consumers. */
export function controlPlaneProxy(configured: Environment = {}, ambient: Environment = process.env): string | undefined {
  const value = configured.NEXTING_CC_PROXY ?? ambient.NEXTING_CC_PROXY;
  const detected = value === undefined ? detectAmbientControlProxy(ambient) : null;
  if (detected) throw new ControlRouteRequiredError(detected);
  if (!value?.trim()) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("invalid control-plane proxy URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("unsupported control-plane proxy protocol");
  return value;
}

export function createBoundedNetworkFetch(options: {
  budget: NetworkResourceBudget;
  kind: "controlHttp" | "dataHttp";
  proxyUrl?: string;
  /** Self-host control bootstrap only; admission still owns a bounded HTTP
   * permit and the original request deadline while the dial bank cools. */
  waitForControlDial?: boolean;
  onRequestStart?: () => (() => void);
}): typeof fetch & { close(): Promise<void> } {
  const active = new Map<AbortController, Promise<void>>();
  let closed = false;
  const boundedFetch: typeof fetch = (input, init) => {
    if (closed) return Promise.reject(new Error("network_transport_closed"));
    const controller = new AbortController();
    let finishActivity!: () => void;
    const done = new Promise<void>(resolve => { finishActivity = resolve; });
    active.set(controller, done);
    const finish = () => { active.delete(controller); finishActivity(); };
    const signal = AbortSignal.any([controller.signal, init?.signal, input instanceof Request ? input.signal : undefined].filter((value): value is AbortSignal => !!value));
    let disposeHop: (() => Promise<void>) | undefined;
    let releaseActivity: (() => void) | undefined;
    const fetchHops: typeof fetch = async (initial, requestInit) => {
      releaseActivity = options.onRequestStart?.();
      let request = new Request(initial, requestInit);
      const redirectMode = request.redirect;
      const originalBody = requestInit?.body;
      for (let hop = 0; ; hop++) {
        request.signal.throwIfAborted();
        const scope = options.kind === "controlHttp" ? "control" : "data";
        let socketLease = options.budget.tryAcquire(`${scope}Socket`);
        if (!socketLease) throw new Error("network_socket_budget_exhausted");
        let dialLease = options.budget.tryAcquire(`${scope}Dial`);
        while (!dialLease) {
          socketLease.release();
          if (options.kind !== "controlHttp" || !options.waitForControlDial)
            throw new Error("network_dial_budget_exhausted");
          // No dispatcher/socket exists during this wait. The HTTP permit caps
          // waiters at two; its original signal covers deadline, caller abort,
          // generation replacement and transport close without restarting work.
          try { await delay(100, undefined, { signal: request.signal }); }
          catch (error) { request.signal.throwIfAborted(); throw error; }
          request.signal.throwIfAborted();
          socketLease = options.budget.tryAcquire(`${scope}Socket`);
          if (!socketLease) throw new Error("network_socket_budget_exhausted");
          dialLease = options.budget.tryAcquire(`${scope}Dial`);
        }
        try { request.signal.throwIfAborted(); }
        catch (error) { dialLease.release(); socketLease.release(); throw error; }
        let dispatcher: Dispatcher;
        try {
          dispatcher = options.proxyUrl
            ? new ProxyAgent({ uri: options.proxyUrl, proxyTunnel: true, connections: 1, pipelining: 0 })
            : new Agent({ connections: 1, pipelining: 0, maxCachedSessions: 0 });
        } catch (error) { dialLease.release(); socketLease.release(); throw error; }
        let dialReleased = false;
        const releaseDial = () => { if (!dialReleased) { dialReleased = true; dialLease.release(); } };
        let socketReleased = false;
        const releaseSocket = () => { if (!socketReleased) { socketReleased = true; socketLease.release(); } };
        let disposal: Promise<void> | undefined;
        disposeHop = () => disposal ??= (async () => {
          try { await dispatcher.destroy(); }
          finally { releaseDial(); releaseSocket(); }
        })();
        let response: Response;
        try {
          response = await fetch(request, { redirect: "manual", dispatcher } as RequestInit & { dispatcher: Dispatcher });
        } catch (error) {
          releaseDial();
          releaseSocket();
          throw error;
        } finally { releaseDial(); }
        const location = response.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(response.status) || !location || redirectMode === "manual") {
          if (hop) Object.defineProperty(response, "redirected", { value: true });
          return response;
        }
        await response.body?.cancel();
        await disposeHop();
        disposeHop = undefined;
        if (redirectMode === "error" || hop >= 3) {
          throw new Error("network_redirect_limit");
        }
        const next = new URL(location, request.url);
        if (!/^https?:$/.test(next.protocol) || next.username || next.password) throw new Error("network_redirect_invalid");
        const headers = new Headers(request.headers);
        if (next.origin !== new URL(request.url).origin) {
          for (const name of ["authorization", "cookie", "proxy-authorization", "host"]) headers.delete(name);
        }
        const toGet = (response.status === 303 && request.method !== "HEAD") || ([301, 302].includes(response.status) && request.method === "POST");
        if (toGet) {
          for (const name of ["content-encoding", "content-language", "content-location", "content-type", "content-length"]) headers.delete(name);
        }
        // Never tee a streaming upload in anticipation of a redirect: its
        // unread branch would buffer the entire body. Only reuse a small,
        // already-resident original body after an explicit redirect response.
        if (!toGet && request.body && !repeatableBody(originalBody))
          throw new Error("network_redirect_body_unreplayable");
        request = new Request(next, {
          method: toGet ? "GET" : request.method,
          headers, body: toGet || !request.body ? undefined : originalBody,
          signal: request.signal, redirect: "manual", duplex: "half",
        } as RequestInit);
        // A redirect is a new physical dial, not permission to bypass the host
        // retry-rate bank. The three-hop limit also bounds these waits.
        await delay(1000, undefined, { signal: request.signal });
      }
    };
    return fetchWithResourceBudget(fetchHops, options.budget, options.kind, input, { ...init, signal }, async () => {
      try { await disposeHop?.(); } finally { try { releaseActivity?.(); } finally { finish(); } }
    }).catch(error => { finish(); throw error; });
  };
  return Object.assign(boundedFetch, { async close() {
    closed = true;
    const pending = [...active.values()];
    for (const controller of active.keys()) controller.abort(new Error("network_transport_closed"));
    await Promise.allSettled(pending);
  } });
}

export function createControlPlaneTransport(configured?: Environment, options: { resourceBudget?: NetworkResourceBudget; budgetDirectory?: string } = {}) {
  const proxyUrl = controlPlaneProxy(configured);
  const budget = options.resourceBudget ?? createNetworkResourceBudget({ directory: options.budgetDirectory });
  const ownedProxyAgent = proxyUrl ? createOwnedProxyAgent(proxyUrl) : undefined;
  const agent = ownedProxyAgent ?? new HttpsAgent({ keepAlive: false, maxSockets: 1, maxTotalSockets: 1 });
  const httpAgent = proxyUrl ? agent : new HttpAgent({ keepAlive: false, maxSockets: 1, maxTotalSockets: 1 });
  const fetchControl = createBoundedNetworkFetch({ budget, kind: "controlHttp", proxyUrl, waitForControlDial: selfHostedProfileEnabled() });
  return {
    proxyUrl,
    agent,
    agentFor: (url: string | URL) => {
      const parsed = new URL(url);
      return ["http:", "ws:"].includes(parsed.protocol) ? httpAgent : agent;
    },
    fetch: fetchControl,
    close: async () => {
      agent.destroy(); httpAgent.destroy();
      try { await Promise.all([ownedProxyAgent?.close(), fetchControl.close()]); }
      finally { if (!options.resourceBudget) budget.close(); }
    },
  };
}
