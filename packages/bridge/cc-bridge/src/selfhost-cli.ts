#!/usr/bin/env node
import { isAcpEngine, isSchedulerChannel } from "./selfhost/agent-engines.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { readSelfHostedConnection, prepareSelfHostedState, selfHostedBridgeUrl, selfHostedStateNamespace, configureSelfHostedEnvironment } from "./selfhost/config.js";
import { acquireSelfHostedRuntimeOwnership } from "./selfhost/runtime-ownership.js";
import type { DeviceKeyPair } from "./e2e/crypto.js";

/** Non-secret: written next to the bridge state whenever its identity is
 * read or created. */
export const PUBLIC_KEY_FILE = "bridge-public-key.json";
export const SELFHOST_CLEANUP_UNCONFIRMED_EXIT_CODE = 75;
export function announcingPublicKey<T extends { load(): DeviceKeyPair | null; save(kp: DeviceKeyPair): void }>(store: T, file: string, connection: { engine: string; bridgeId: string }): T {
  const announce = (pair: DeviceKeyPair | null) => {
    if (!pair) return;
    const body = JSON.stringify({ version: 1, engine: connection.engine, bridgeId: connection.bridgeId, publicKey: pair.publicKeyB64 }) + "\n";
    try {
      if (fs.readFileSync(file, "utf8") === body) return;
    } catch { /* first announcement */ }
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, body, { mode: 0o600 });
    fs.renameSync(temporary, file);
  };
  const load = () => { const pair = store.load(); announce(pair); return pair; };
  const save = (pair: DeviceKeyPair) => { store.save(pair); announce(pair); };
  // Every other member is the store's own, bound to it.
  return new Proxy(store, { get(target, property) {
    if (property === "load") return load;
    if (property === "save") return save;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

/** Separate foreground entry: no daemon installation, official config reader,
 * automatic update, logout, or product repair command is imported. */
export async function selfHostedMain(args: string[] = process.argv.slice(2), options: { ownershipHome?: string } = {}): Promise<void> {
  if (args.length === 0 || args.includes("--help")) {
    console.log("nexting-agent-bridge --config <private connection-bundle.json> --engine <engine> [--state-dir <absolute private directory>]");
    return;
  }
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!["--config", "--engine", "--state-dir"].includes(name) || !value || values.has(name)) throw new Error("selfhost_arguments_invalid");
    values.set(name, value);
  }
  if (!values.has("--config") || !values.has("--engine")) throw new Error("selfhost_config_and_engine_required");
  const configPath = path.resolve(values.get("--config")!);
  const stateBaseDir = values.get("--state-dir") ?? path.join(os.homedir(), ".nexting-agent-control");
  const connection = readSelfHostedConnection(configPath, values.get("--engine")!);
  const state = prepareSelfHostedState(stateBaseDir, connection);
  // The runtime owns this per-engine lock itself. A guardian crash or a direct
  // CLI invocation cannot race the old bridge's state, keys or local sockets.
  const ownership = await acquireSelfHostedRuntimeOwnership(state,
    { namespace: selfHostedStateNamespace(connection), engine: connection.engine },
    { home: options.ownershipHome });
  let stop: () => void | Promise<void>;
  try {
    // Only these non-secret profile settings are inherited by bridge helpers.
    // Pairing credentials remain in this process and never enter child env.
    configureSelfHostedEnvironment(connection, state, process.env);
    const { createSelfHostedE2EStores } = await import("./selfhost/e2e-storage.js");
    const service = `ai.nexting.selfhost.${selfHostedStateNamespace(connection)}.${connection.engine}`;
    const stores = createSelfHostedE2EStores(service, state);
    const { persistence } = stores;
    // The computer launcher reads this public key to put it in the pairing
    // code; the phone then trusts only this key, never the relay's directory.
    const identity = announcingPublicKey(stores.identity, path.join(state, PUBLIC_KEY_FILE), connection);
    const url = selfHostedBridgeUrl(connection);
    if (isAcpEngine(connection.engine)) {
      const [{ startAcpBridge }, { SessionKeyStore }] = await Promise.all([import("./selfhost/acp-bridge.js"), import("./e2e/key-store.js")]);
      const store = new SessionKeyStore(identity, { accountScope: null, engine: connection.engine, persistence });
      ownership.markRuntimeStarting();
      stop = startAcpBridge(connection, connection.engine, store).stop;
    } else if (connection.engine === "grok") {
      const [{ startGrokRuntime }, { createGrokE2EKeys }, { SessionKeyStore }, { SelfHostedGrokChannel }] = await Promise.all([
        import("./engine/grok/runtime.js"), import("./engine/grok/e2e-keys.js"), import("./e2e/key-store.js"), import("./selfhost/grok-channel.js"),
      ]);
      const keyStore = new SessionKeyStore(identity, { accountScope: null, engine: "grok", persistence });
      const e2eKeys = createGrokE2EKeys({ url, token: connection.token, bridgeId: connection.bridgeId, keyStore });
      ownership.markRuntimeStarting();
      const handle = await startGrokRuntime({ url, token: connection.token, sourceDeviceId: connection.accountDeviceId,
        machineFingerprint: null, e2eEnabled: true,
        e2eKeys, selfHostedChannel: new SelfHostedGrokChannel(e2eKeys, keyStore, connection.bridgeId),
      });
      stop = handle.stop;
    } else if (isSchedulerChannel(connection.engine)) {
      const [{ startSchedulerBridge }, { SessionKeyStore }, { ByokStore }, { defaultSchedulerHome, processAlive, readSchedulerEndpoint, schedulerEndpointPath }] = await Promise.all([
        import("./selfhost/scheduler-bridge.js"),
        import("./e2e/key-store.js"),
        import("./scheduler/index.js"),
        import("./selfhost/scheduler-local-client.js"),
      ]);
      const store = new SessionKeyStore(identity, { accountScope: null, engine: connection.engine, persistence });
      ownership.markRuntimeStarting();
      const localEndpointFile = schedulerEndpointPath() ?? undefined;
      let schedulerRuntimeDir: string | undefined;
      if (localEndpointFile) {
        const sharedDir = path.join(defaultSchedulerHome(), "scheduler");
        // If an idle standalone local host holds the shared ledger, ask it to step aside cleanly
        // so the paired bridge takes over the exact same ledger and MCP/phone share one board.
        const existing = readSchedulerEndpoint(localEndpointFile);
        if (existing && existing.owner === "local" && existing.pid !== process.pid && processAlive(existing.pid)) {
          try { process.kill(existing.pid, "SIGTERM"); } catch { /* already gone */ }
          const deadline = Date.now() + 1_500;
          while (Date.now() < deadline && processAlive(existing.pid)) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        schedulerRuntimeDir = sharedDir;
      }
      stop = startSchedulerBridge(connection, state, store, {
        planningMode: "v2",
        ...(connection.schedulerEngines ? { allowedEngines: connection.schedulerEngines,
          allowedRoots: [process.cwd()], quotaSources: {} } : {}),
        configPath, stateBaseDir, byok: new ByokStore(), localEndpointFile, schedulerRuntimeDir,
      }).stop;
    } else {
      const { startBridge } = await import("./bridge.js");
      ownership.markRuntimeStarting();
      const handle = startBridge({ url, token: connection.token, bridgeId: connection.bridgeId,
        accountDeviceId: connection.accountDeviceId, hardwareDeviceId: null, machineFingerprint: null,
        engine: connection.engine === "cc" ? "claude" : connection.engine,
        // Keep completed managed threads reachable before the Desktop catalog
        // imports them. The profile above scopes this ledger and its backfill.
        codexManagedLedger: connection.engine === "codex",
        endpoints: [url], fallbackIps: [], e2eEnabled: true,
        controlPlaneEnv: { NEXTING_CC_PROXY: "" },
        e2eIdentityStore: identity, e2eSessionKeyPersistence: persistence,
        // Web terminals use the in-process hub. The wrapped-shell CLI that
        // consumes a filesystem hub socket is not part of this distribution.
      });
      stop = handle.stop;
    }
  } catch (error) {
    await ownership.startupFailed();
    throw error;
  }
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void ownership.stop(stop).then(
      () => { process.exitCode = 0; },
      () => { process.exitCode = SELFHOST_CLEANUP_UNCONFIRMED_EXIT_CODE; },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(`Self-hosted ${connection.engine} bridge started for ${connection.serverUrl}. Encrypted synchronization is required.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void selfHostedMain().catch((error: unknown) => {
    // Error text is limited to fixed codes; never echo the config or credential.
    const message = error instanceof Error && /^(?:selfhost_[a-z_]+|e2e_storage_unavailable|e2e_storage_corrupt)$/.test(error.message) ? error.message : "selfhost_start_failed";
    console.error(message);
    process.exitCode = 1;
  });
}
