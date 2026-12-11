#!/usr/bin/env node
import { readFile, lstat } from "node:fs/promises";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { isIP } from "node:net";
import { initializeState, writePrivateJson } from "./state.js";
import { inspectService } from "./doctor.js";
import { recoverServiceLock } from "./ownership.js";
import { createAgentControlService } from "./server.js";
import { DEFAULT_ENGINES, isAcpEngine, isSchedulerChannel, type BridgeBundle, type Engine, type OwnerBundle, identifier, isEngine, isRecord } from "./types.js";

function argumentsFor(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]; const value = argv[index + 1];
    if (!name?.startsWith("--") || !value || args.has(name)) throw new Error("expected_unique_named_arguments");
    args.set(name, value);
  }
  return args;
}
function required(args: Map<string, string>, name: string): string {
  const value = args.get(name); if (!value) throw new Error(`missing_${name}`); return value;
}
function normalizeOrigin(raw: string, hostedOperator = false): string {
  const url = new URL(raw);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("https_origin_or_loopback_required");
  // Self-hosted services never claim a Nexting production name. The operator
  // of the hosted open-source relay chooses its own public name.
  // The computer may name the hosted relay it was configured for, exactly.
  // Nexting's own product hosts are never accepted, by anyone.
  const hostedRelay = process.env.NEXTING_AGENT_CONTROL_HOSTED_ORIGIN;
  if (/^(?:(?:api|bridge|media)\.)?(?:nexting|pinclaw)\.ai\.?$/i.test(url.hostname)) throw new Error("use_your_self_hosted_origin");
  if (!hostedOperator && /(^|\.)(nexting|pinclaw)\.ai\.?$/i.test(url.hostname) && !(hostedRelay && url.protocol === "https:" && hostedRelay === url.origin)) throw new Error("use_your_self_hosted_origin");
  return url.origin;
}
async function ownerBundle(file: string): Promise<OwnerBundle> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 || (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("owner_bundle_must_be_private");
  const contents = await readFile(file, "utf8");
  let value: unknown;
  try { value = JSON.parse(contents); } catch { throw new Error("invalid_owner_bundle"); }
  if (!isRecord(value) || value.version !== 1 || typeof value.adminToken !== "string" || typeof value.serverUrl !== "string") throw new Error("invalid_owner_bundle");
  normalizeOrigin(value.serverUrl);
  return value as unknown as OwnerBundle;
}

async function serveHosted(args: Map<string, string>): Promise<void> {
  const permitted = ["--url", "--host", "--port", "--web-dir", "--allow-origin", "--client-ip-header", "--trusted-proxy", "--memory-store"];
  if ([...args.keys()].some(key => !permitted.includes(key))) throw new Error("unknown_hosted_argument");
  const publicUrl = normalizeOrigin(required(args, "--url"), true);
  const port = Number(args.get("--port") ?? "7799");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("invalid_port");
  const clientIpHeader = args.get("--client-ip-header");
  if (clientIpHeader !== undefined && !/^[a-z0-9-]{1,64}$/i.test(clientIpHeader)) throw new Error("invalid_client_ip_header");
  const trustedProxies = args.get("--trusted-proxy")?.split(",") ?? [];
  if (trustedProxies.some(value => !isIP(value))) throw new Error("invalid_trusted_proxy");
  const { createHostedRelayService } = await import("./hosted/service.js");
  const { hostedLimitsFromEnv } = await import("./admission.js");
  let backend;
  if (args.get("--memory-store") === "yes") {
    const { MemoryBackend } = await import("./hosted/store.js");
    console.error("Hosted relay with an in-memory store: every computer must register again after a restart. For trying it out only.");
    backend = new MemoryBackend();
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error("hosted_requires_DATABASE_URL");
    const { PostgresBackend } = await import("./hosted/postgres.js");
    backend = new PostgresBackend(databaseUrl);
  }
  const service = await createHostedRelayService({ publicUrl, backend, limits: hostedLimitsFromEnv(), clientIpHeader, trustedProxies,
    staticDirectory: args.get("--web-dir"), webOrigins: args.has("--allow-origin") ? [normalizeOrigin(required(args, "--allow-origin"), true)] : [] });
  try { await service.listen(port, args.get("--host") ?? "127.0.0.1"); }
  catch (error) { await service.close(); throw error; }
  console.log(`Hosted Agent Control relay listening. Public origin: ${publicUrl}`);
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; void service.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; }); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(`Nexting Agent Control self-hosted service

init --url ORIGIN --owner-output FILE --web-output FILE [--data-dir DIR] [--engines ENGINE[,ENGINE...]]
serve --hosted --url ORIGIN [--host 0.0.0.0] [--port 7799] [--web-dir DIR] [--client-ip-header NAME] [--trusted-proxy IP[,IP...]] [--memory-store yes]
  (reads DATABASE_URL; admission overrides from NAC_LIMIT_* variables)
serve --url ORIGIN [--data-dir DIR] [--host 127.0.0.1] [--port 7799] [--web-dir DIR] [--allow-origin ORIGIN] [--local-url http://127.0.0.1:PORT] [--client-ip-header NAME]
pair --owner-bundle FILE --output FILE --label NAME [--engines ENGINE[,ENGINE...]]
bridge-config --owner-bundle FILE --output FILE --engines ENGINE[,ENGINE...] [--public-url ORIGIN]
invite --owner-bundle FILE --label NAME --engines ENGINE[,ENGINE...] [--format qr|link]
devices --owner-bundle FILE
revoke --owner-bundle FILE --device-id ID
doctor --data-dir DIR
recover-lock --data-dir DIR --expected-lock UUID --expected-state SHA256

Long-lived credentials are saved to owner-only files. Display invitations in a private terminal. The owner bundle is
administrative; give browsers only their separate web bundle. Public access
requires an HTTPS reverse proxy that preserves Host and WebSocket upgrades.
With init, --engines limits the first browser's grant. More browsers can be paired later.
If init was interrupted, run doctor on that directory. For missing_state, repeat
init with unused output filenames. For valid_local_snapshot, keep the original bundles.
The service never installs or starts a computer bridge.`);
    return;
  }
  // `serve --hosted` is the one flag without a value.
  const hosted = command === "serve" && rest.includes("--hosted");
  const args = argumentsFor(hosted ? rest.filter((value, index) => !(value === "--hosted" && rest.indexOf("--hosted") === index)) : rest);
  if (hosted) { await serveHosted(args); return; }
  const dataDirectory = path.resolve(args.get("--data-dir") ?? path.join(os.homedir(), ".nexting-agent-control-service"));
  if (command === "doctor" || command === "recover-lock") {
    required(args, "--data-dir");
    const permitted = command === "doctor" ? ["--data-dir"] : ["--data-dir", "--expected-lock", "--expected-state"];
    if ([...args.keys()].some(key => !permitted.includes(key))) throw new Error("unknown_diagnostic_argument");
    if (command === "doctor") console.log(JSON.stringify(await inspectService(dataDirectory), null, 2));
    else {
      await recoverServiceLock(dataDirectory, required(args, "--expected-lock"), required(args, "--expected-state"));
      console.log("Recovered the stale service owner sentinel. State and receipts are unchanged. Run doctor, then explicitly serve when ready; no service or model was started.");
    }
    return;
  }
  if (command === "init") {
    const permitted = ["--url", "--owner-output", "--web-output", "--data-dir", "--engines"];
    if ([...args.keys()].some(key => !permitted.includes(key))) throw new Error("unknown_init_argument");
    const serverUrl = normalizeOrigin(required(args, "--url"));
    const ownerOutput = path.resolve(required(args, "--owner-output"));
    const webOutput = path.resolve(required(args, "--web-output"));
    await initializeState(dataDirectory, serverUrl, args.get("--engines")?.split(","), { ownerOutput, webOutput });
    console.log(`Initialized service state. Owner bundle: ${ownerOutput}\nBrowser bundle: ${webOutput}`);
    return;
  }
  if (command === "serve") {
    const publicUrl = normalizeOrigin(required(args, "--url"));
    const port = Number(args.get("--port") ?? "7799");
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("invalid_port");
    const localUrl = args.has("--local-url") ? normalizeOrigin(required(args, "--local-url")) : undefined;
    const clientIpHeader = args.get("--client-ip-header");
    if (clientIpHeader !== undefined && !/^[a-z0-9-]{1,64}$/i.test(clientIpHeader)) throw new Error("invalid_client_ip_header");
    const service = await createAgentControlService({ dataDirectory, publicUrl, localUrl, clientIpHeader, staticDirectory: args.get("--web-dir"), webOrigins: args.has("--allow-origin") ? [normalizeOrigin(required(args, "--allow-origin"))] : [] });
    try { await service.listen(port, args.get("--host") ?? "127.0.0.1"); }
    catch (error) { await service.close(); throw error; }
    console.log(`Agent Control service listening. Public origin: ${publicUrl}`);
    let stopping = false;
    const stop = () => { if (stopping) return; stopping = true; void service.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; }); };
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
    return;
  }
  if (command === "bridge-config") {
    if ([...args.keys()].some(key => !["--owner-bundle", "--output", "--engines", "--public-url"].includes(key))) throw new Error("unknown_bridge_config_argument");
    const publicServerUrl = args.has("--public-url") ? normalizeOrigin(required(args, "--public-url")) : undefined;
    if (publicServerUrl && !publicServerUrl.startsWith("https:")) throw new Error("public_url_requires_https");
    const engines = required(args, "--engines").split(",");
    if (!engines.every(isEngine) || new Set(engines).size !== engines.length) throw new Error("invalid_bridge_engine_selection");
    const output = path.resolve(required(args, "--output"));
    const owner = await ownerBundle(required(args, "--owner-bundle"));
    if (!identifier(owner.accountScope) || !isRecord(owner.bridges)) throw new Error("invalid_owner_bundle");
    const bridges: Partial<Record<Engine, BridgeBundle>> = {};
    for (const engine of engines) {
      let entry = owner.bridges[engine];
      if (!entry && (isAcpEngine(engine) || isSchedulerChannel(engine))) {
        const provision = await fetch(owner.serverUrl + "/selfhost/add-engine", { method: "POST",
          headers: { authorization: "Bearer " + owner.adminToken, "content-type": "application/json" },
          body: JSON.stringify({ engine, accountScope: owner.accountScope }), redirect: "error", signal: AbortSignal.timeout(15000) });
        if (!provision.ok) throw new Error("bridge_provision_failed_" + provision.status);
        entry = await provision.json() as BridgeBundle;
      }
      if (!entry || entry.engine !== engine || !identifier(entry.bridgeId) || !identifier(entry.accountDeviceId) ||
        typeof entry.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(entry.token)) throw new Error("invalid_owner_bridge_credential");
      bridges[engine] = { engine, bridgeId: entry.bridgeId, accountDeviceId: entry.accountDeviceId, token: entry.token };
    }
    await writePrivateJson(output, { version: 1, serverUrl: owner.serverUrl, ...(publicServerUrl ? { publicServerUrl } : {}), accountScope: owner.accountScope, bridges }, true);
    console.log(`Computer bridge configuration saved: ${output}`);
    return;
  }
  if (!["pair", "invite", "devices", "revoke"].includes(command)) throw new Error("unknown_command");
  if (command === "pair") {
    try { await lstat(path.resolve(required(args, "--output"))); throw new Error("output_exists"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (command === "invite") {
    if (!process.stdout.isTTY) throw new Error("show_invitation_in_private_terminal");
    required(args, "--engines");
    if (!["qr", "link"].includes(args.get("--format") ?? "qr")) throw new Error("invalid_invitation_format");
  }
  const owner = await ownerBundle(required(args, "--owner-bundle"));
  const createsGrant = command === "pair" || command === "invite";
  const endpoint = command === "invite" ? "/selfhost/invitations" : command === "pair" ? "/selfhost/pair" : command === "revoke" ? `/selfhost/devices/${encodeURIComponent(required(args, "--device-id"))}` : "/selfhost/devices";
  const engines = (args.get("--engines") ?? DEFAULT_ENGINES.join(",")).split(",");
  const result = await fetch(owner.serverUrl + endpoint, {
    method: createsGrant ? "POST" : command === "revoke" ? "DELETE" : "GET",
    headers: { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json" },
    ...(createsGrant ? { body: JSON.stringify({ label: required(args, "--label"), engines }) } : {}),
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!result.ok) throw new Error(`management_request_failed_${result.status}`);
  const value: unknown = await result.json();
  if (command === "invite") {
    if (!isRecord(value) || typeof value.url !== "string" || !value.url.startsWith(owner.serverUrl + "/#invite=")) throw new Error("invalid_invitation_response");
    const qr = createRequire(import.meta.url)("qrcode-terminal");
    console.log("Scan to pair. This code expires in five minutes and works once.");
    if (args.get("--format") === "link") console.log(value.url);
    else qr.generate(value.url, { small: true });
    return;
  }
  if (command === "pair") {
    const file = path.resolve(required(args, "--output"));
    await writePrivateJson(file, value, true);
    console.log(`Browser bundle saved: ${file}`);
  } else console.log(JSON.stringify(value, null, 2));
}
void main().catch((error: unknown) => {
  // Error messages are local codes. Never dump network request objects,
  // headers, pairing responses or stack-local credential material.
  console.error(error instanceof Error ? error.message : "service_failed");
  process.exitCode = 1;
});
