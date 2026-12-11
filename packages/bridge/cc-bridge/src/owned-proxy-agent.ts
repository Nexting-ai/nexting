import net from "node:net";
import tls from "node:tls";
import { Agent as HttpAgent, type ClientRequest } from "node:http";
import { Agent as HttpsAgent, type AgentOptions } from "node:https";
import { HttpsProxyAgent, type HttpsProxyAgentOptions } from "https-proxy-agent";

type ConnectOptions = Parameters<HttpsProxyAgent<string>["connect"]>[1];
const MAX_CONNECT_HEADERS = 16 * 1024;

class PhysicalSocketLifetime {
  private readonly physical = new Map<net.Socket, Promise<void>>();
  closed = false;
  track(socket: net.Socket): net.Socket {
    const completion = new Promise<void>(resolve => socket.once("close", () => {
      this.physical.delete(socket);
      resolve();
    }));
    this.physical.set(socket, completion);
    // Cancellation may precede ClientRequest's error listener attachment.
    socket.on("error", () => {});
    return socket;
  }
  destroy(): void {
    this.closed = true;
    for (const socket of this.physical.keys()) socket.destroy();
  }
  async close(): Promise<void> {
    const pending = [...this.physical.values()];
    this.destroy();
    await Promise.all(pending);
  }
}

/** One WS dial owns this agent. Unlike the upstream agent's pending CONNECT,
 * every transport is tracked before the first async wait, including proxy TLS.
 * Release admission only after close() resolves; destroy() starts cancellation. */
export class OwnedProxyAgent extends HttpsProxyAgent<string> {
  private readonly lifetime = new PhysicalSocketLifetime();
  private connected = false;

  constructor(proxy: string, options?: HttpsProxyAgentOptions<string>) {
    let parsed: URL;
    try { parsed = new URL(proxy); } catch { throw new Error("invalid_control_proxy_url"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error("unsupported_control_proxy_protocol");
    super(parsed, { ...options, keepAlive: false, maxSockets: 1, maxTotalSockets: 1 });
  }

  override destroy(): void { this.lifetime.destroy(); super.destroy(); }
  async close(): Promise<void> { this.destroy(); await this.lifetime.close(); }

  override async connect(request: ClientRequest, options: ConnectOptions): Promise<net.Socket> {
    if (this.lifetime.closed || this.connected || request.destroyed)
      throw new Error("proxy_dial_closed");
    this.connected = true;
    if (!options.host || /[\r\n]/.test(options.host)) throw new Error("proxy_target_invalid");
    const proxyOptions = { ...this.connectOpts };
    if (!proxyOptions.servername && proxyOptions.host && !net.isIP(proxyOptions.host))
      proxyOptions.servername = proxyOptions.host;
    const socket = this.lifetime.track(this.proxy.protocol === "https:"
      ? tls.connect(proxyOptions) : net.connect(proxyOptions));
    const cancel = () => socket.destroy();
    request.once("close", cancel);
    try {
      const host = net.isIPv6(options.host) ? `[${options.host}]` : options.host;
      const authority = `${host}:${options.port}`;
      const headers = typeof this.proxyHeaders === "function" ? this.proxyHeaders() : { ...this.proxyHeaders };
      if (this.proxy.username || this.proxy.password) {
        const credentials = `${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`;
        headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
      }
      headers.Host = authority;
      headers["Proxy-Connection"] = "close";
      let connect = `CONNECT ${authority} HTTP/1.1\r\n`;
      for (const [name, value] of Object.entries(headers)) {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(String(value)))
          throw new Error("proxy_header_invalid");
        connect += `${name}: ${value}\r\n`;
      }
      const accepted = this.readConnect(socket);
      socket.write(`${connect}\r\n`);
      await accepted;
      if (this.lifetime.closed || request.destroyed) throw new Error("proxy_dial_closed");
      request.once("socket", assigned => assigned.resume());
      if (!options.secureEndpoint) return socket;
      // Target TLS keeps the original CA/Host/SNI/verification settings. Only
      // the already-connected tunnel replaces target DNS and TCP allocation.
      const { host: _host, path: _path, port: _port, ...targetOptions } = options;
      const servername = targetOptions.servername ?? (net.isIP(options.host) ? undefined : options.host);
      return this.lifetime.track(tls.connect({ ...targetOptions, servername, socket }));
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      request.removeListener("close", cancel);
    }
  }

  private readConnect(socket: net.Socket): Promise<void> {
    return new Promise((resolve, reject) => {
      let buffered = Buffer.alloc(0);
      const cleanup = () => {
        socket.removeListener("data", data);
        socket.removeListener("error", failure);
        socket.removeListener("close", closed);
        socket.removeListener("end", closed);
      };
      const failure = () => { cleanup(); reject(new Error("proxy_connect_failed")); };
      const closed = () => { cleanup(); reject(new Error("proxy_connect_closed")); };
      const data = (chunk: Buffer) => {
        if (buffered.length + chunk.length > MAX_CONNECT_HEADERS) {
          cleanup(); reject(new Error("proxy_connect_headers_too_large")); return;
        }
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) return;
        cleanup();
        const first = buffered.subarray(0, buffered.indexOf("\r\n")).toString("ascii");
        if (!/^HTTP\/1\.[01] 200(?: |$)/.test(first)) {
          reject(new Error("proxy_connect_rejected")); return;
        }
        socket.pause();
        const remainder = buffered.subarray(end + 4);
        if (remainder.length) socket.unshift(remainder);
        resolve();
      };
      socket.on("data", data);
      socket.once("error", failure);
      socket.once("close", closed);
      socket.once("end", closed);
    });
  }
}

export function createOwnedProxyAgent(proxyUrl: string, options?: HttpsProxyAgentOptions<string>): OwnedProxyAgent {
  return new OwnedProxyAgent(proxyUrl, options);
}


/** Direct WS/WSS uses private native agents, with the same physical-close
 * admission boundary. Native createConnection exposes its raw socket before
 * DNS/TCP/TLS completion; target lookup, Host and TLS options remain intact. */
export function createOwnedDirectAgent(targetUrl: string | URL, options?: AgentOptions): HttpAgent & { close(): Promise<void> } {
  const protocol = new URL(targetUrl).protocol;
  if (!["http:", "https:", "ws:", "wss:"].includes(protocol)) throw new Error("direct_target_invalid");
  const lifetime = new PhysicalSocketLifetime();
  const settings = { ...options, keepAlive: false, maxSockets: 1, maxTotalSockets: 1, maxCachedSessions: 0 };
  const agent: HttpAgent = ["https:", "wss:"].includes(protocol) ? new HttpsAgent(settings) : new HttpAgent(settings);
  const createConnection = agent.createConnection.bind(agent);
  const destroy = agent.destroy.bind(agent);
  let connected = false;
  agent.createConnection = (config, callback) => {
    if (lifetime.closed || connected) throw new Error("direct_dial_closed");
    connected = true;
    const socket = createConnection(config, callback);
    if (!(socket instanceof net.Socket)) throw new Error("direct_socket_unavailable");
    return lifetime.track(socket);
  };
  agent.destroy = () => { lifetime.destroy(); destroy(); };
  return Object.assign(agent, { async close() { agent.destroy(); await lifetime.close(); } });
}
