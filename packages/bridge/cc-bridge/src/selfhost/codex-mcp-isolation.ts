import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "smol-toml";

type ObjectValue = Record<string, unknown>;
export type CodexMcpInspection = { fsImpl?: typeof fs; env?: NodeJS.ProcessEnv; cwd?: string };
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const basename = (value: string) => value.replace(/\\/g, "/").split("/").pop();

function installedAppMcp(command: string, args: string[], options: CodexMcpInspection): boolean {
  if (/\/Nexting\.app\/Contents\/MacOS\/Nexting$/.test(command) &&
      args[0] === "--exec-agent" && args[1] === "nexting-tui" && args[2] === "mcp") return true;
  if (args[0] !== "mcp") return false;
  const io = options.fsImpl ?? fs;
  const env = options.env ?? process.env;
  const candidates = path.isAbsolute(command) ? [command]
    : command.includes("/") ? [path.resolve(options.cwd ?? process.cwd(), command)]
    : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map(directory => path.join(directory, command));
  for (const candidate of candidates) {
    try {
      const info = io.statSync(candidate);
      if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o111) === 0)) continue;
      // Only inspect small launchers, never execute a command or load a binary.
      if (info.size > 4096) return false;
      const text = io.readFileSync(candidate, "utf8");
      return /^#!\/bin\/sh\r?\n# nexting-cli-shim v1\r?\nexec (?:'[^'\r\n]+\/Nexting\.app\/Contents\/MacOS\/Nexting'|"[^"$`\\\r\n]+\/Nexting\.app\/Contents\/MacOS\/Nexting") --exec-agent nexting-tui "\$@"\r?\n?$/.test(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error("selfhost_codex_config_unavailable");
    }
  }
  return false;
}

/** Ownership comes from the executable/proxy protocol, never a server name. */
export function privateNextingMcpNames(config: unknown, options: CodexMcpInspection = {}): string[] {
  if (!object(config)) throw new Error("selfhost_codex_config_unavailable");
  if (config.mcp_servers === undefined) return [];
  if (!object(config.mcp_servers)) throw new Error("selfhost_codex_config_unavailable");
  const names: string[] = [];
  for (const [name, entry] of Object.entries(config.mcp_servers)) {
    if (!object(entry)) throw new Error("selfhost_codex_config_unavailable");
    if (!nonempty(entry.command)) continue; // HTTP/user-owned transports stay intact.
    const args = Array.isArray(entry.args) && entry.args.every(value => typeof value === "string") ? entry.args as string[] : [];
    const env = object(entry.env) ? entry.env : {};
    // The proxy must be the Node entrypoint, not a data argument to a user's tool.
    const phoneProxy = /^node(?:\.exe)?$/.test(basename(entry.command) ?? "") &&
      /^mcp-device-proxy\.(?:js|mjs|ts)$/.test(basename(args[0] ?? "") ?? "") &&
      ["cc", "codex", "cursor", "grok"].includes(String(env.NEXTING_ENGINE)) && nonempty(env.NEXTING_SESSION_ID) &&
      ((nonempty(env.NEXTING_BUS_SOCKET) && nonempty(env.NEXTING_BUS_NONCE)) ||
       (nonempty(env.NEXTING_CLOUD_URL) && nonempty(env.NEXTING_BUS_TOKEN)));
    if (phoneProxy || installedAppMcp(entry.command, args, options)) names.push(name);
  }
  return names;
}

/** The copy belongs to selfhost. The native file is never changed. */
export function isolatedCodexConfigToml(text: string, options: CodexMcpInspection = {}): string {
  try {
    const config = parse(text, { integersAsBigInt: true, maxDepth: 100 });
    for (const name of privateNextingMcpNames(config, options)) {
      delete (config.mcp_servers as Record<string, unknown>)[name];
    }
    delete config.plugins;
    delete config.marketplaces;
    return stringify(config, { numbersAsFloat: true, maxDepth: 100 });
  } catch {
    // Parser errors may contain credential-bearing source lines.
    throw new Error("selfhost_codex_config_unavailable");
  }
}

/** config/read(includeLayers, cwd) and thread start/resume use the same native
 * loader. Session overrides outrank user/project/system layers, but legacy
 * managed layers outrank them. Refuse an unknown layer or a managed re-enable.
 * Never return or log the raw config in an error (it may contain credentials). */
export function codexMcpAdmissionOverride(response: unknown, options: CodexMcpInspection = {}, disableAll = false): ObjectValue {
  if (!object(response) || !object(response.config) || !Array.isArray(response.layers)) {
    throw new Error("selfhost_codex_config_unavailable");
  }
  const config = response.config;
  const privateNames = privateNextingMcpNames(config, options);
  const names = disableAll ? Object.keys((config.mcp_servers ?? {}) as ObjectValue) : privateNames;
  const lower = new Set(["packagedDefaults", "mdm", "system", "enterpriseManaged", "user", "project", "sessionFlags"]);
  const higher = new Set(["legacyManagedConfigTomlFromFile", "legacyManagedConfigTomlFromMdm"]);
  for (const layer of response.layers) {
    if (!object(layer) || !object(layer.name) || typeof layer.name.type !== "string" || !object(layer.config)) {
      throw new Error("selfhost_codex_config_unavailable");
    }
    if (typeof layer.disabledReason === "string" && layer.disabledReason.length > 0) continue;
    if (lower.has(layer.name.type)) continue;
    if (!higher.has(layer.name.type)) throw new Error("selfhost_codex_config_unavailable");
    const servers = layer.config.mcp_servers;
    if (servers === undefined) continue;
    if (!object(servers)) throw new Error("selfhost_codex_config_unavailable");
    for (const name of disableAll ? Object.keys(servers) : names) {
      const entry = servers[name];
      if (entry === undefined) continue;
      if (!object(entry) || (entry.enabled !== undefined && entry.enabled !== false)) {
        throw new Error("selfhost_codex_config_unavailable");
      }
    }
  }
  if (!names.length) return {};
  if (disableAll) return { mcp_servers: Object.fromEntries(names.map(name => [name, { enabled: false }])) };
  // A top-level native CLI override replaces an earlier CLI map before layer
  // merging. Preserve every user entry rather than dropping other CLI MCPs.
  // Use defineProperty so even "__proto__" stays an own enumerable key.
  const servers: ObjectValue = {};
  for (const [key, val] of Object.entries(config.mcp_servers as ObjectValue)) {
    Object.defineProperty(servers, key, { value: val, enumerable: true, writable: true, configurable: true });
  }
  for (const name of names) {
    const prev = Object.prototype.hasOwnProperty.call(servers, name) ? (servers[name] as ObjectValue) : {};
    Object.defineProperty(servers, name, {
      value: { ...prev, enabled: false },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { mcp_servers: servers };
}
