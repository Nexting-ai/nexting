// Cloudflare Worker entry for the bootstrap service. Configuration comes from
// vars and secrets (see wrangler.example.jsonc); nothing here names a real
// deployment.
import { cloudflareApi } from "./cloudflare.ts";
import { edge, inTunnelZone } from "./edge.ts";
import { DEFAULT_LIMITS, challenge, reap, tunnel, type Config, type Db } from "./service.ts";

export interface Env {
  DB: D1Database;
  PUBLIC_ORIGIN: string;
  TUNNEL_ZONE: string;
  TUNNEL_ZONE_ID: string;
  HOST_PREFIX?: string;
  LOCAL_PORT?: string;
  MAX_TUNNELS?: string;
  IDLE_DAYS?: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  /** The web client build served at computer addresses (optional). */
  ASSETS?: Fetcher;
}

function d1(db: D1Database): Db {
  return {
    first: (sql, ...params) => db.prepare(sql).bind(...params).first(),
    run: async (sql, ...params) => ({ changes: (await db.prepare(sql).bind(...params).run()).meta.changes ?? 0 }),
  };
}
function config(env: Env): Config {
  const number = (value: string | undefined, fallback: number) => {
    const parsed = Number(value ?? fallback);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error("connect_config_invalid");
    return parsed;
  };
  const origin = new URL(env.PUBLIC_ORIGIN);
  const loopback = origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname); // wrangler dev only
  if ((origin.protocol !== "https:" && !loopback) || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("connect_config_invalid");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(env.TUNNEL_ZONE) || !/^[a-z0-9-]*$/.test(env.HOST_PREFIX ?? "")) throw new Error("connect_config_invalid");
  return { origin: origin.origin, tunnelZone: env.TUNNEL_ZONE, hostPrefix: env.HOST_PREFIX ?? "", localPort: number(env.LOCAL_PORT, 7799),
    maxTunnels: number(env.MAX_TUNNELS, 900), idleDays: number(env.IDLE_DAYS, 30), limits: DEFAULT_LIMITS };
}
function api(env: Env) {
  return cloudflareApi({ token: env.CLOUDFLARE_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID, zoneId: env.TUNNEL_ZONE_ID });
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cfg = config(env);
    const url = new URL(request.url);
    // Computer addresses reach this Worker through a route on the zone.
    if (url.origin !== cfg.origin && inTunnelZone(url.hostname, cfg.tunnelZone)) {
      return edge(request, cfg.tunnelZone, { forward: r => fetch(r), assets: env.ASSETS });
    }
    if (url.origin !== cfg.origin) return json(404, { error: "not_found" });
    if (request.method === "GET" && url.pathname === "/health") return json(200, { ok: true });
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (Number(request.headers.get("content-length") ?? "0") > 4096) return json(413, { error: "too_large" });
    let body: unknown;
    try { body = JSON.parse(await request.text()); } catch { return json(400, { error: "bad_request" }); }
    const source = request.headers.get("cf-connecting-ip") ?? "unknown";
    const db = d1(env.DB);
    try {
      if (url.pathname === "/connect/v1/challenge") { const r = await challenge(db, cfg, body, source); return json(r.status, r.body); }
      if (url.pathname === "/connect/v1/tunnel") { const r = await tunnel(db, api(env), cfg, body, source); return json(r.status, r.body); }
    } catch (error) {
      // Names only; request bodies, proofs and tokens are never logged.
      console.error(`connect_internal ${url.pathname} ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown"}`);
      return json(500, { error: "internal" });
    }
    return json(404, { error: "not_found" });
  },
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const result = await reap(d1(env.DB), api(env), config(env));
    console.log(`connect_reap removed=${result.removed} failed=${result.failed}`);
  },
};
