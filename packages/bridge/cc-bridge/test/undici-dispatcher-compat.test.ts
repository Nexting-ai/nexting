import { afterEach, expect, test } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { Agent, ProxyAgent } from "undici";
import { createBoundedNetworkFetch } from "../src/control-plane-transport.js";
import type { NetworkResourceBudget } from "../src/network-resource-budget.js";

// The bridge hands dispatchers from the `undici` package to the runtime's
// built-in fetch, which bundles its own undici (6 on Node 22, 7 on Node 24,
// 8 on Node 26). The dispatcher must accept the handler shape every supported
// runtime passes, or every control-plane request fails with "fetch failed".

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function origin(): Promise<string> {
  return `http://${await listen(http.createServer((_req, res) => res.end("ok")))}`;
}

async function connectProxy(): Promise<{ url: string; tunnels: () => number }> {
  let tunnels = 0;
  const proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    tunnels++;
    const [host, port] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return { url: `http://${await listen(proxy)}`, tunnels: () => tunnels };
}

const unlimited: NetworkResourceBudget = { tryAcquire: () => ({ release() {} }), close() {} } as unknown as NetworkResourceBudget;

test(`runtime fetch accepts an undici Agent (Node ${process.versions.node}, built-in undici ${process.versions.undici})`, async () => {
  const dispatcher = new Agent({ connections: 1, pipelining: 0 });
  closers.push(() => dispatcher.destroy());
  const res = await fetch(await origin(), { dispatcher } as RequestInit & { dispatcher: Agent });
  expect(await res.text()).toBe("ok");
});

test("runtime fetch accepts an undici ProxyAgent and tunnels through it", async () => {
  const proxy = await connectProxy();
  const dispatcher = new ProxyAgent({ uri: proxy.url, proxyTunnel: true, connections: 1, pipelining: 0 });
  closers.push(() => dispatcher.destroy());
  const res = await fetch(await origin(), { dispatcher } as RequestInit & { dispatcher: ProxyAgent });
  expect(await res.text()).toBe("ok");
  expect(proxy.tunnels()).toBe(1);
});

test("bounded control-plane fetch reaches a loopback origin directly and via an explicit proxy", async () => {
  const target = await origin();
  const direct = createBoundedNetworkFetch({ budget: unlimited, kind: "controlHttp" });
  closers.push(() => direct.close());
  expect(await (await direct(target)).text()).toBe("ok");

  const proxy = await connectProxy();
  const proxied = createBoundedNetworkFetch({ budget: unlimited, kind: "controlHttp", proxyUrl: proxy.url });
  closers.push(() => proxied.close());
  expect(await (await proxied(target)).text()).toBe("ok");
  expect(proxy.tunnels()).toBe(1);
});
