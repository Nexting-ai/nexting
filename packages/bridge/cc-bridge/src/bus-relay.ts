/** The standalone distribution has no phone capability relay. */
export type BusRelayEngine = "cc" | "codex" | "grok" | "cursor";
export type BusRelayCredential = { socketPath: string; nonce: string };
export type BusRelayIssuer = {
  issue(sessionId: string): BusRelayCredential | null;
  revoke(nonce: string): void;
};
export type BusRelayLease = {
  credentialFor(sessionId: string): BusRelayCredential | null;
  release(): void;
};
export type BusRelayOptions = {
  dir: string;
  cloudUrl: string;
  token: string;
  engine: BusRelayEngine;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  upstreamTimeoutMs?: number;
};
export type LazyBusRelay = BusRelayIssuer & { close(): Promise<void> };
export function createRelayLease(_issuer: BusRelayIssuer): BusRelayLease {
  throw new Error("Phone capability relay is not available in this distribution");
}
/** Absence is the existing capability contract; callers must omit device tools. */
export function createLazyBusRelay(_options: Omit<BusRelayOptions, "dir"> & {
  home?: string;
  dir?: string;
  platform?: NodeJS.Platform;
}): LazyBusRelay | undefined {
  return undefined;
}
