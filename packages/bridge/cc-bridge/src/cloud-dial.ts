/** Hung CONNECT through a TUN/proxy black hole never emits close.
 *  `ws` only aborts that state when handshakeTimeout is set. */
import { selfHostedServerOrigin } from "./bridge-profile.js";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ClientOptions } from "ws";

export const CLOUD_HANDSHAKE_TIMEOUT_MS = 15_000;

const PROXY_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;
const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;

export function cloudBridgeEndpoints(url: string): string[] {
  const endpoint = new URL(url);
  if (!["wss:", "ws:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error("selfhost_bridge_websocket_url_required");
  }
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  selfHostedServerOrigin(endpoint.origin);
  return [url];
}

function firstEnv(keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function hostBypassesProxy(targetUrl: string, noProxy?: string): boolean {
  if (!noProxy) return false;
  let host: string;
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  for (const raw of noProxy.split(",")) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    entry = entry.replace(/:\d+$/, "");
    const suffix = entry.startsWith(".") ? entry : `.${entry}`;
    if (host === entry || host.endsWith(suffix)) return true;
  }
  return false;
}

/** Cloud WSS must not ride the residential proxy (`NODE_USE_ENV_PROXY=1`
 *  would, when `agent` is omitted). A keepAlive `https.Agent` is also wrong:
 *  `ws` upgrades, the pool reclaims the TCP and the service sees 1006. Hosts
 *  outside NO_PROXY use HttpsProxyAgent.
 *  `ws` accepts `agent: false` at runtime; `@types/ws` only lists Agent. */
export type CloudBridgeSocketOptions = Omit<ClientOptions, "agent"> & {
  agent?: ClientOptions["agent"] | false;
};

export function cloudBridgeSocketOptions(
  targetUrl: string,
): CloudBridgeSocketOptions {
  const proxyUrl = firstEnv(PROXY_KEYS);
  const noProxy = firstEnv(NO_PROXY_KEYS);
  if (proxyUrl && !hostBypassesProxy(targetUrl, noProxy)) {
    return {
      handshakeTimeout: CLOUD_HANDSHAKE_TIMEOUT_MS,
      agent: new HttpsProxyAgent(proxyUrl),
    };
  }
  return {
    handshakeTimeout: CLOUD_HANDSHAKE_TIMEOUT_MS,
    agent: false,
  };
}
