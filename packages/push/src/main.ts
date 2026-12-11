#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApnsClient, createHttp2Transport, readApnsCredentials } from "./apns.js";
import { readLimits } from "./limits.js";
import { PushObservability } from "./observability.js";
import { PostgresStore } from "./postgres-store.js";
import { createPushServer } from "./server.js";
import { FileStore, type PushStore } from "./store.js";

export type GatewayConfig = {
  port: number; host: string; publicOrigin: string; databaseUrl?: string; dataFile?: string; clientIpHeader?: string; trustedProxies: string[];
};

/** Every setting comes from the environment. Nothing here names a real
 * deployment; the operator supplies the origin, database and Apple key. */
export function readGatewayConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  const origin = env.NEXTING_PUSH_PUBLIC_URL ?? "";
  let url: URL;
  try { url = new URL(origin); } catch { throw new Error("NEXTING_PUSH_PUBLIC_URL must be the gateway origin, for example https://push.example.com"); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.origin !== origin.replace(/\/$/, "") || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("NEXTING_PUSH_PUBLIC_URL must be an https origin (http only on loopback)");
  }
  if (!env.NEXTING_PUSH_DATABASE_URL && !env.NEXTING_PUSH_DATA_FILE) throw new Error("Set NEXTING_PUSH_DATABASE_URL (Postgres) or NEXTING_PUSH_DATA_FILE (single process)");
  const port = Number(env.PORT ?? env.NEXTING_PUSH_PORT ?? "8080");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("invalid port");
  return { port, host: env.NEXTING_PUSH_HOST ?? "0.0.0.0", publicOrigin: url.origin, databaseUrl: env.NEXTING_PUSH_DATABASE_URL || undefined,
    dataFile: env.NEXTING_PUSH_DATA_FILE || undefined, clientIpHeader: env.NEXTING_PUSH_CLIENT_IP_HEADER || undefined,
    trustedProxies: (env.NEXTING_PUSH_TRUSTED_PROXIES ?? "").split(",").map(value => value.trim()).filter(Boolean) };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Refuse to start before opening a port or a database.
  const credentials = readApnsCredentials(env, file => readFileSync(file, "utf8"));
  const limits = readLimits(env);
  const config = readGatewayConfig(env);
  const store: PushStore = config.databaseUrl ? await PostgresStore.connect(config.databaseUrl) : await FileStore.open(config.dataFile!);
  const transport = createHttp2Transport();
  const observability = new PushObservability();
  observability.start();
  const server = createPushServer({ store, apns: new ApnsClient(credentials, transport), limits, publicOrigin: config.publicOrigin,
    observability, clientIpHeader: config.clientIpHeader, trustedProxies: config.trustedProxies });
  const prune = setInterval(() => { void store.prune(Date.now()).catch(error => observability.error(error instanceof Error ? error.name : "Error")); }, 10 * 60_000);
  prune.unref();
  server.listen(config.port, config.host, () => console.log(JSON.stringify({ event: "nexting_push_listening", port: config.port })));
  const stop = () => {
    clearInterval(prune); observability.flush(); observability.stop();
    server.close(() => { transport.close(); void store.close().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Startup errors describe configuration only; no secret is ever echoed.
    console.error(error instanceof Error ? error.message : "nexting push gateway failed to start");
    process.exit(1);
  });
}
