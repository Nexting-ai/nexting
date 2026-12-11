// The Cloudflare calls this service makes: remotely managed named tunnels in
// the operator's account and one proxied CNAME per computer in the tunnel
// zone. The interface is small so tests can replace it with a fake.

export type Tunnel = { id: string; name: string; deleted: boolean };
export type Ingress = { hostname?: string; service: string };
export type DnsRecord = { id: string; name: string; type: string; content: string; proxied: boolean };

export interface CloudflareApi {
  findTunnel(name: string): Promise<Tunnel | null>;
  getTunnel(id: string): Promise<Tunnel | null>;
  createTunnel(name: string): Promise<Tunnel>;
  getIngress(id: string): Promise<Ingress[] | null>;
  putIngress(id: string, ingress: Ingress[]): Promise<void>;
  tunnelToken(id: string): Promise<string>;
  deleteTunnel(id: string): Promise<void>;
  findDns(name: string): Promise<DnsRecord[]>;
  createCname(name: string, target: string): Promise<DnsRecord>;
  updateCname(id: string, name: string, target: string): Promise<DnsRecord>;
  deleteDns(id: string): Promise<void>;
}

export class CloudflareError extends Error {
  constructor(readonly status: number, readonly operation: string, readonly codes: number[]) {
    super(`cloudflare_${operation}_${status}${codes.length ? `_${codes.join(",")}` : ""}`);
  }
}

type Envelope<T> = { success: boolean; result: T; errors?: Array<{ code: number }> };

/** Real API. `token` needs Account › Cloudflare Tunnel › Edit and
 * Zone › DNS › Edit on the tunnel zone only. */
export function cloudflareApi(options: { token: string; accountId: string; zoneId: string; fetchImpl?: typeof fetch; base?: string }): CloudflareApi {
  const base = options.base ?? "https://api.cloudflare.com/client/v4";
  const doFetch = options.fetchImpl ?? fetch;
  async function call<T>(operation: string, method: string, path: string, body?: unknown, allow404 = false): Promise<T | null> {
    const response = await doFetch(base + path, {
      // Workers accept only "follow" or "manual"; a redirect is treated as a failure below.
      method, redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${options.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status >= 300 && response.status < 400) throw new CloudflareError(response.status, operation, []);
    if (allow404 && response.status === 404) return null;
    let envelope: Envelope<T> | null = null;
    try { envelope = await response.json() as Envelope<T>; } catch { /* not json */ }
    if (!response.ok || !envelope?.success) throw new CloudflareError(response.status, operation, (envelope?.errors ?? []).map(e => e.code));
    return envelope.result;
  }
  const account = `/accounts/${options.accountId}/cfd_tunnel`;
  const zone = `/zones/${options.zoneId}/dns_records`;
  const tunnel = (raw: { id: string; name: string; deleted_at?: string | null }): Tunnel => ({ id: raw.id, name: raw.name, deleted: !!raw.deleted_at });
  const record = (raw: DnsRecord): DnsRecord => ({ id: raw.id, name: raw.name, type: raw.type, content: raw.content, proxied: raw.proxied });
  return {
    async findTunnel(name) {
      const list = await call<Array<{ id: string; name: string; deleted_at?: string | null }>>("list_tunnels", "GET", `${account}?name=${encodeURIComponent(name)}&is_deleted=false`);
      const match = (list ?? []).map(tunnel).find(t => t.name === name && !t.deleted);
      return match ?? null;
    },
    async getTunnel(id) {
      const raw = await call<{ id: string; name: string; deleted_at?: string | null }>("get_tunnel", "GET", `${account}/${id}`, undefined, true);
      return raw ? tunnel(raw) : null;
    },
    async createTunnel(name) {
      return tunnel((await call<{ id: string; name: string }>("create_tunnel", "POST", account, { name, config_src: "cloudflare" }))!);
    },
    async getIngress(id) {
      const raw = await call<{ config?: { ingress?: Ingress[] } | null }>("get_configuration", "GET", `${account}/${id}/configurations`, undefined, true);
      return raw?.config?.ingress ?? null;
    },
    async putIngress(id, ingress) {
      await call("put_configuration", "PUT", `${account}/${id}/configurations`, { config: { ingress } });
    },
    async tunnelToken(id) {
      const token = await call<string>("get_token", "GET", `${account}/${id}/token`);
      if (typeof token !== "string" || !token) throw new CloudflareError(200, "get_token", []);
      return token;
    },
    async deleteTunnel(id) {
      // Live connectors must be dropped before the tunnel can be deleted.
      await call("cleanup_connections", "DELETE", `${account}/${id}/connections`, undefined, true);
      await call("delete_tunnel", "DELETE", `${account}/${id}`, undefined, true);
    },
    async findDns(name) {
      return ((await call<DnsRecord[]>("list_dns", "GET", `${zone}?name=${encodeURIComponent(name)}`)) ?? []).map(record);
    },
    async createCname(name, target) {
      return record((await call<DnsRecord>("create_dns", "POST", zone, { type: "CNAME", name, content: target, proxied: true, ttl: 1, comment: "agent-control connect" }))!);
    },
    async updateCname(id, name, target) {
      return record((await call<DnsRecord>("update_dns", "PUT", `${zone}/${id}`, { type: "CNAME", name, content: target, proxied: true, ttl: 1, comment: "agent-control connect" }))!);
    },
    async deleteDns(id) {
      await call("delete_dns", "DELETE", `${zone}/${id}`, undefined, true);
    },
  };
}
