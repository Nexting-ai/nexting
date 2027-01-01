/** TLS judgement for one route. No token is read or sent. A certificate
 * rejection never retries that address through a proxy; only a dead route may. */
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { pinMatches } from "./policy.mjs";

export function spkiSha256Hex(der) {
  const cert = new crypto.X509Certificate(der);
  const spki = cert.publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(spki).digest("hex");
}

export function chainSpkiHex(peer) {
  const hashes = [];
  const seen = new Set();
  let current = peer;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (current.raw) {
      try { hashes.push(spkiSha256Hex(current.raw)); } catch { /* unreadable link */ }
    }
    const issuer = current.issuerCertificate;
    if (!issuer || issuer === current) break;
    current = issuer;
  }
  return hashes;
}

export function leafOrg(peer) {
  const org = peer?.subject?.O;
  if (Array.isArray(org)) return typeof org[0] === "string" ? org[0] : undefined;
  return typeof org === "string" ? org : undefined;
}

const NETWORK_ERRORS = new Set([
  "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH",
  "ENETDOWN", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
]);

export function classifyTrustError(error) {
  const code = String(error?.code ?? (typeof error === "string" ? error : ""));
  const message = String(error?.message ?? error ?? "");
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || /hostname|altname|does not match/i.test(message)) return "name_mismatch";
  if (
    code === "DEPTH_ZERO_SELF_SIGNED_CERT"
    || code === "SELF_SIGNED_CERT_IN_CHAIN"
    || /SELF_SIGNED|self[- _]signed/i.test(`${code} ${message}`)
  ) return "self_signed";
  if (NETWORK_ERRORS.has(code)) return "timeout";
  return "untrusted_chain";
}

export function decideProbe({ osTrusted, authorizationError, spkiHexList, leafOrg: org, via }) {
  const first = (spkiHexList ?? []).find((item) => typeof item === "string" && item.length >= 8);
  const spkiPrefix = first ? first.slice(0, 8).toLowerCase() : undefined;
  if (!osTrusted) {
    const rejection = classifyTrustError(authorizationError);
    return { ok: false, rejection: rejection === "timeout" ? "untrusted_chain" : rejection, leafOrg: org, spkiPrefix };
  }
  if (!pinMatches(spkiHexList)) return { ok: false, rejection: "pin_mismatch", leafOrg: org, spkiPrefix };
  return { ok: true, via: via === "proxy" ? "proxy" : "direct" };
}

function peerOf(socket) {
  if (!socket || typeof socket.getPeerCertificate !== "function") return undefined;
  const peer = socket.getPeerCertificate(true);
  return peer && Object.keys(peer).length ? peer : undefined;
}

/** One TLS handshake to `address` (an IP, or the hostname itself so the
 * system resolver answers) with SNI `host`. The chain is judged here: OS
 * trust, name and pin. With `keep`, the accepted socket is returned and
 * carries the request itself, so a verified route costs exactly one
 * handshake. A rejected socket is destroyed before any request bytes. */
export function connectTls({ host, address, timeoutMs, port = 443, socket, keep = false, alpn }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let tlsSocket;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const options = {
      host: address,
      servername: host,
      port,
      // The chain is judged in `conclude` so a rejection can be named.
      // `authorized` false is a rejection and nothing is written before it.
      rejectUnauthorized: false,
    };
    if (Array.isArray(alpn) && alpn.length) options.ALPNProtocols = alpn;
    if (socket) {
      delete options.host;
      delete options.port;
      options.socket = socket;
    }
    timer = setTimeout(() => {
      tlsSocket?.destroy();
      socket?.destroy();
      finish({ ok: false, rejection: "timeout" });
    }, Math.max(1, timeoutMs));
    try {
      tlsSocket = tls.connect(options);
    } catch {
      finish({ ok: false, rejection: "timeout" });
      return;
    }
    let onSecure;
    let onError;
    const detach = () => {
      tlsSocket.off("secureConnect", onSecure);
      tlsSocket.off("error", onError);
    };
    const conclude = (osTrusted, error) => {
      detach();
      const peer = peerOf(tlsSocket);
      const decision = decideProbe({
        osTrusted,
        authorizationError: tlsSocket.authorizationError || error,
        spkiHexList: chainSpkiHex(peer),
        leafOrg: leafOrg(peer),
      });
      if (decision.ok && keep && !settled) {
        finish({ ...decision, socket: tlsSocket });
        return;
      }
      tlsSocket.destroy();
      finish(decision);
    };
    onSecure = () => conclude(Boolean(tlsSocket.authorized), tlsSocket.authorizationError);
    onError = (error) => {
      if (NETWORK_ERRORS.has(error?.code)) {
        detach();
        tlsSocket.destroy();
        finish({ ok: false, rejection: "timeout" });
        return;
      }
      conclude(false, error);
    };
    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
  });
}

export function openProxySocket(proxyUrl, address, port, timeoutMs) {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect({
      host: proxy.hostname,
      port: Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("proxy_timeout"), { code: "ETIMEDOUT" }));
    }, Math.max(1, timeoutMs));
    const fail = (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      const authority = `${net.isIPv6(address) ? `[${address}]` : address}:${port}`;
      let request = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: close\r\n`;
      if (proxy.username || proxy.password) {
        const raw = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        request += `Proxy-Authorization: Basic ${Buffer.from(raw).toString("base64")}\r\n`;
      }
      request += "\r\n";
      let buffered = Buffer.alloc(0);
      const onData = (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        socket.off("error", fail);
        clearTimeout(timer);
        const status = buffered.subarray(0, buffered.indexOf("\r\n")).toString("ascii");
        if (!/^HTTP\/1\.[01] 200(?: |$)/.test(status)) {
          socket.destroy();
          reject(new Error("proxy_connect_rejected"));
          return;
        }
        const rest = buffered.subarray(end + 4);
        if (rest.length) socket.unshift(rest);
        resolve(socket);
      };
      socket.on("data", onData);
      socket.write(request);
    });
  });
}

/** Judge one address. `connect` is injectable. The default speaks TLS and
 * never attaches an Authorization header. With `keep`, a verified result
 * carries the open socket. */
export async function probeAddress(host, address, timeoutMs, options = {}) {
  const port = options.port ?? 443;
  const connect = options.connect ?? ((args) => connectTls(args));
  const keep = Boolean(options.keep);
  const alpn = options.alpn;
  const started = Date.now();
  let direct;
  if (!options.proxyFirst || !options.proxyUrl) {
    try {
      direct = await connect({ host, address, timeoutMs, port, via: "direct", keep, alpn });
    } catch {
      direct = { ok: false, rejection: "timeout" };
    }
    if (direct?.ok || direct?.rejection !== "timeout" || !options.proxyUrl) {
      return direct?.ok ? { ...direct, via: "direct" } : direct;
    }
  }
  const remaining = Math.max(1, timeoutMs - (Date.now() - started));
  let tunnel;
  if (!options.connect) {
    try { tunnel = await openProxySocket(options.proxyUrl, address, port, remaining); }
    catch { return { ok: false, rejection: "timeout" }; }
  }
  let proxied;
  try {
    proxied = await connect({
      host, address, timeoutMs: remaining, port, via: "proxy", proxyUrl: options.proxyUrl, socket: tunnel, keep, alpn,
    });
  } catch {
    proxied = { ok: false, rejection: "timeout" };
  }
  return proxied?.ok ? { ...proxied, via: "proxy" } : proxied;
}
