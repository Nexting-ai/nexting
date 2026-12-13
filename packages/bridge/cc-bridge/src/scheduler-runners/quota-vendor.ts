import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import { probeEngineEgress } from "../engine-egress.js";
import type { QuotaReadersDeps } from "./quota-readers.js";
import type { QuotaVendorRequest } from "./types.js";

function networkFailure(error: unknown, proxied: boolean): string {
  const err = error as { name?: string; code?: string; cause?: { code?: string } };
  const code = String(err?.cause?.code ?? err?.code ?? "");
  if (err?.name === "TimeoutError" || /TIMEOUT|ETIMEDOUT/.test(code)) return "fetch_timeout";
  if (/TLS|SSL|CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return "tls_error";
  if (proxied || /PROXY/.test(code)) return "proxy_error";
  return "network_error";
}

// Tide owns retries. A provider may return either delay-seconds or an HTTP date.
function retryDelay(raw: string | null, now: number): number | undefined {
  if (!raw) return;
  const delay = /^\d+$/.test(raw) ? Number(raw) * 1000 :
    /^[A-Za-z]{3}, .* GMT$/.test(raw) ? Date.parse(raw) - now : NaN;
  if (Number.isSafeInteger(delay) && delay > 0 && Number.isSafeInteger(now + delay)) return delay;
}

const MAX_BODY = 1024 * 1024;
async function readPayload(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return Buffer.concat(chunks, bytes).toString("utf8");
    bytes += next.value.byteLength;
    if (bytes > MAX_BODY) {
      await reader.cancel().catch(() => {});
      throw new SyntaxError("oversized_response");
    }
    chunks.push(next.value);
  }
}

export function vendorReader(deps: QuotaReadersDeps, home: string, now: () => number): QuotaVendorRequest {
  const fetchFn = deps.fetchImpl ?? undiciFetch;
  const makeDispatcher = deps.createProxyDispatcher ?? ((uri: string) => new ProxyAgent(uri));
  const probeEgress = deps.probeEgressImpl ?? probeEngineEgress;
  return async (engine, url, init) => {
    let egress;
    try { egress = engine ? probeEgress(engine, deps.egressPolicy?.[engine] ?? {}, deps.egressDeps ?? { home }) : undefined; }
    catch { return { ok: false, error: "egress_unresolved" }; }
    if (egress && !egress.ok) return { ok: false, error: "egress_unresolved" };
    const routed = egress?.env ?? {};
    const proxyUri = (routed.HTTPS_PROXY || routed.https_proxy || routed.HTTP_PROXY || routed.http_proxy || routed.ALL_PROXY || routed.all_proxy)?.trim();
    let dispatcher: Dispatcher | undefined;
    try {
      dispatcher = proxyUri ? makeDispatcher(proxyUri) : undefined;
      const res = await fetchFn(url, { ...init, method: init.method ?? "GET", dispatcher, redirect: "error", signal: AbortSignal.timeout(12_000) });
      if (!res.ok) {
        // Never return vendor error text, proxy URLs, or request headers.
        await res.body?.cancel().catch(() => {});
        const retryAfterMs = retryDelay(res.headers.get("retry-after"), now());
        return { ok: false, error: res.status === 407 ? "proxy_error" : "http_" + res.status,
          ...(retryAfterMs ? { retryAfterMs } : {}) };
      }
      const text = await readPayload(res);
      return { ok: true, body: text ? JSON.parse(text) : {}, headers: res.headers };
    } catch (err) {
      return { ok: false, error: err instanceof SyntaxError ? "parse_failed" : networkFailure(err, !!proxyUri) };
    } finally {
      if (dispatcher) await dispatcher.close().catch(() => {});
    }
  };
}
