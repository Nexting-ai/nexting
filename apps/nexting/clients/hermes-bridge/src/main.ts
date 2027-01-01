import { bootSecrets } from "./boot-secrets.js";
import {
  loadConfig,
  DEFAULT_CONFIG_PATH,
  type ResolvedHermesBridgeConfig,
} from "./config.js";
import { HermesProvider } from "./provider.js";
import { SessionStore } from "./session-store.js";
import { createTextHandler } from "./text-handler.js";
import { HermesRelayClient, type RpcAnswer } from "./relay-client.js";

const BRIDGE_VERSION = "0.1.0";
const PROBE_INTERVAL_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveConfigPath(argv: string[]): string {
  const flagIndex = argv.indexOf("--config");
  if (flagIndex !== -1) {
    const value = argv[flagIndex + 1];
    if (!value) {
      throw new Error("--config requires a path argument");
    }
    return value;
  }
  const fromEnv = process.env.HERMES_BRIDGE_CONFIG;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return DEFAULT_CONFIG_PATH;
}

function createRpcHandler(store: SessionStore) {
  return async (method: string, params: unknown): Promise<RpcAnswer> => {
    if (method === "sessions.list") {
      return { kind: "payload", payload: { sessions: store.listSessions() } };
    }
    if (method === "chat.history") {
      const p = isRecord(params) ? params : {};
      const sessionKey =
        typeof p.sessionKey === "string" && p.sessionKey.length > 0
          ? p.sessionKey
          : "main";
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit)
          ? Math.max(0, Math.min(200, Math.floor(p.limit)))
          : undefined;
      return {
        kind: "payload",
        payload: { messages: store.history(sessionKey, limit) },
      };
    }
    return { kind: "error", error: "unknown method" };
  };
}

async function main(): Promise<void> {
  const configPath = resolveConfigPath(process.argv.slice(2));
  let config: ResolvedHermesBridgeConfig;
  try {
    config = await loadConfig(configPath, bootSecrets);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(`[hermes-bridge] ${message}`);
    process.exit(2);
  }

  const provider = new HermesProvider({
    baseURL: config.providerBaseURL,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.model ? { model: config.model } : {}),
  });
  const store = new SessionStore();

  let ready = false;
  const probe = async (): Promise<void> => {
    const result = await provider.probe();
    const next = result.kind === "ready";
    if (next !== ready) {
      ready = next;
      client.sendStatus();
    }
    if (result.kind === "ready") {
      console.log(`[hermes-bridge] provider ready (model=${result.model})`);
    }
  };

  const client = new HermesRelayClient({
    relayUrl: config.relayUrl,
    relayToken: config.relayToken,
    version: BRIDGE_VERSION,
    endpointPort: config.providerPort,
    getReady: () => ready,
    onText: createTextHandler(store, provider, config.subdomain),
    onRpc: createRpcHandler(store),
  });

  // Initial probe BEFORE connecting so the first bridge_status is truthful.
  await probe();
  client.start();

  const probeTimer = setInterval(() => {
    probe().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "probe failed";
      console.warn(`[hermes-bridge] periodic probe error: ${message}`);
    });
  }, PROBE_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[hermes-bridge] ${signal} received, shutting down`);
    clearInterval(probeTimer);
    client
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  process.on("uncaughtException", (error) => {
    console.error(`[hermes-bridge] uncaught exception: ${error.message}`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    console.error(`[hermes-bridge] unhandled rejection: ${message}`);
    process.exit(1);
  });

  console.log(
    `[hermes-bridge] started (subdomain=${config.subdomain}, provider=${config.providerBaseURL})`,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "fatal error";
  console.error(`[hermes-bridge] ${message}`);
  process.exit(1);
});
