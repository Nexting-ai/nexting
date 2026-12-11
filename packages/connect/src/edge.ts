// Edge in front of the computer addresses (`<label>.<TUNNEL_ZONE>`).
//
// Each address leads through a Cloudflare Tunnel to a relay on someone's
// computer, and that computer decides what it answers. When TUNNEL_ZONE sits
// under the operator's own domain, nothing a computer sends may look like a
// page of that domain, and nothing the browser holds for that domain may reach
// a computer. So:
//   - only the relay's API is forwarded; its replies must be data (JSON or
//     ciphertext), never a page, script or image the browser would render;
//   - the web client at `/` and `/assets/` is served by this Worker from the
//     operator's published build, never by the computer;
//   - cookies go neither way.
// WebSocket upgrades pass through unchanged: the relay protocol rides on them.

export const FORWARDED_PATHS = /^\/(?:health$|selfhost\/|api\/v1\/)/;
const DATA_TYPES = new Set(["", "application/json", "application/octet-stream"]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const WEB_HEADERS: Record<string, string> = {
  "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
// Forwarded replies are data; should a browser open one anyway, it runs nothing.
const DATA_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
};

export interface EdgeDeps {
  /** Sends the request on to the computer through its tunnel. */
  forward(request: Request): Promise<Response>;
  /** The operator's build of the web client; absent: no web client here. */
  assets?: { fetch(request: Request): Promise<Response> };
}

/** True when `hostname` is the zone itself or a name below it. */
export function inTunnelZone(hostname: string, zone: string): boolean {
  const host = hostname.toLowerCase();
  return host === zone || host.endsWith("." + zone);
}

const plain = (status: number, text: string) => new Response(text, {
  status, headers: { "content-type": "text/plain; charset=utf-8", ...DATA_HEADERS, "cache-control": "no-store" } });

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function edge(request: Request, zone: string, deps: EdgeDeps): Promise<Response> {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  // The zone itself and anything deeper than one label are not addresses.
  if (host === zone || !LABEL.test(host.slice(0, -(zone.length + 1)))) return plain(404, "not found");
  if (url.protocol !== "https:") return plain(400, "https only");

  if (!FORWARDED_PATHS.test(url.pathname)) {
    const web = url.pathname === "/" || url.pathname.startsWith("/assets/");
    if (!web || !deps.assets || (request.method !== "GET" && request.method !== "HEAD")) return plain(404, "not found");
    const asset = await deps.assets.fetch(new Request(url.origin + url.pathname, { method: request.method }));
    return withHeaders(asset, WEB_HEADERS);
  }

  const headers = new Headers(request.headers);
  headers.delete("cookie");
  const upstream = await deps.forward(new Request(request, { headers }));
  if (upstream.status === 101) return upstream;
  const type = (upstream.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!DATA_TYPES.has(type)) {
    await upstream.body?.cancel();
    return plain(502, "the computer answered with content this address does not carry");
  }
  return withHeaders(upstream, DATA_HEADERS);
}
