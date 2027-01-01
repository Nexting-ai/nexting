import type { Agent } from "node:https";
export function configuredProxy(host: string, env?: NodeJS.ProcessEnv): string | undefined;
export function createVerifiedAgent(options?: { keepAlive?: boolean; maxSockets?: number; proxyUrl?: string; timeoutMs?: number }): Agent & { close(): Promise<void> };
export function searchingError(observations?: Array<{ rejection?: string }>): Error & {
  code: "ENOTFOUND";
  originSearching: true;
  originTrustRejected: boolean;
  originRejections?: string[];
};
