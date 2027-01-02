import type { PinclawWsServer } from "./ws-server.js";

let runtime: any = null;
const wsServers = new Map<string, PinclawWsServer>();

export function setPinclawRuntime(next: any): void {
  runtime = next;
}

export function getPinclawRuntime(): any {
  if (!runtime) throw new Error("Pinclaw runtime not initialized");
  return runtime;
}

export function setPinclawWsServer(server: PinclawWsServer | null, accountId = "default"): void {
  if (server) wsServers.set(accountId, server);
  else wsServers.delete(accountId);
}

export function getPinclawWsServer(accountId = "default"): PinclawWsServer | null {
  return wsServers.get(accountId) ?? null;
}
