import type { Duplex } from "node:stream";

export function probeAddress(host: string, address: string, timeoutMs: number, options: {
  port?: number; proxyUrl?: string; proxyFirst?: boolean; keep?: boolean;
}): Promise<{ ok: boolean; socket?: Duplex; rejection?: string }>;
