import { noteConnectionTermination } from "./connection-evidence.js";
import type { Agent as HttpAgent } from "node:http";
import WebSocket, { type ClientOptions } from "ws";
import type { NetworkResourceBudget } from "./network-resource-budget.js";
import { createOwnedDirectAgent, createOwnedProxyAgent } from "./owned-proxy-agent.js";

/** Reserve before allocating. Pending CONNECT is owned separately from the WS
 * facade: facade close is not proof that its physical socket has closed. */
export function createBudgetedControlSocket(
  url: string,
  options: ClientOptions,
  budget: NetworkResourceBudget,
  transport: {
    proxyUrl?: string;
    createSocket?: (target: string, config: ClientOptions) => WebSocket;
  } = {},
): WebSocket {
  const socketLease = budget.tryAcquire("controlSocket");
  if (!socketLease) throw new Error("network_socket_budget_exhausted");
  const dialLease = budget.tryAcquire("controlDial");
  if (!dialLease) { socketLease.release(); throw new Error("network_dial_budget_exhausted"); }
  let agent: (HttpAgent & { close?: () => Promise<void> }) | undefined;
  let socket: WebSocket;
  const release = async () => {
    try { await agent?.close?.(); }
    finally { dialLease.release(); socketLease.release(); }
  };
  try {
    agent = transport.proxyUrl ? createOwnedProxyAgent(transport.proxyUrl) : createOwnedDirectAgent(url);
    socket = (transport.createSocket ?? ((target, config) => new WebSocket(target, config)))(url, {
      ...options, ...(agent ? { agent } : {}),
    });
  } catch (error) { void release(); throw error; }
  // ws's request timeout may not start until an agent assigns a socket. A
  // stalled CONNECT must also expire while it is still inside the agent.
  const deadline = setTimeout(() => { noteConnectionTermination(socket, "network_dial_timeout"); socket.terminate(); }, options.handshakeTimeout ?? 15_000);
  deadline.unref?.();
  socket.once("open", () => { clearTimeout(deadline); dialLease.release(); });
  socket.once("close", () => { clearTimeout(deadline); void release(); });
  return socket;
}
