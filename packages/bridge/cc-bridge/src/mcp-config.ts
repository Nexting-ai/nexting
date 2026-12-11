import type { BusRelayLease } from "./bus-relay.js";

/** Standalone Agent control never configures the private phone capability proxy. */
export type McpConfigInput = {
  engine: "claude" | "codex";
  sessionId: string;
  routeSessionId?: string;
  cloudUrl: string;
  busToken: string;
  home?: string;
  relay?: BusRelayLease;
};
export function proxyEngine(engine: "claude" | "codex"): "cc" | "codex" { return engine === "codex" ? "codex" : "cc"; }
export type StdioDeviceMcpServer = {
  type: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
};
export function writeMcpConfig(_input: McpConfigInput): string | null { return null; }
/** Explicit absence for callers of the legacy writer; no successful write is reported. */
export function writeCodexMcpConfig(_input: McpConfigInput): false { return false; }
export function cleanupMcpConfig(_engine: "claude" | "codex", _sessionId: string, _home?: string): void {}
export function releaseMcpRelay(input: McpConfigInput | undefined): void { input?.relay?.release(); }
export function buildStdioDeviceMcpServers(_input: {
  engine: "grok" | "cursor";
  sessionId: string;
  cloudUrl: string;
  busToken: string;
  relay?: BusRelayLease;
}): StdioDeviceMcpServer[] { return []; }
/** No standalone-owned legacy proxy configuration exists to scrub. */
export function scrubLegacyBusTokenConfigsAtStart(_options: { home?: string; log: (line: string) => void }): void {}
export function scrubLegacyBusTokenConfigs(_options: { home?: string } = {}): { removedFiles: number; strippedCodexBlocks: number } {
  return { removedFiles: 0, strippedCodexBlocks: 0 };
}
export function removeAllCodexMcpConfig(_home?: string): void {}
export function cloudHttpBaseFromWsUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("Expected a WebSocket endpoint");
  return `${url.protocol === "ws:" ? "http:" : "https:"}//${url.host}`;
}
