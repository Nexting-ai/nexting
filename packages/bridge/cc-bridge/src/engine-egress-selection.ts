import { readFile, stat } from "node:fs/promises";
import { atomicUpdateBridgeConfig } from "./e2e/policy.js";
import type { EgressEngine } from "./engine-egress.js";

export type EngineEgressSelection = {
  engine: EgressEngine;
  direct: boolean;
  /** Proxy keys to save as engineEnv (empty when direct). */
  proxyEnv: Record<string, string>;
};

const ENGINES: readonly EgressEngine[] = ["claude", "codex", "cursor", "grok", "kimi", "pi"];
const USAGE =
  "usage: engine-egress <claude|codex|cursor|grok|kimi|pi> --direct | --from-env <VARIABLE>";

/** Explicit, local egress selection for one engine's bridge-started agents.
 * `--direct` records the user's confirmation that this agent runs without a
 * proxy; `--from-env` saves the proxy the user's own runs use. Never reads or
 * writes shell rc, system proxy or network settings, and never restarts. */
export function parseEngineEgressSelection(
  args: readonly string[],
  environment: Record<string, string | undefined> = process.env,
): EngineEgressSelection {
  const engine = args[0] as EgressEngine;
  const direct = args.length === 2 && args[1] === "--direct";
  const fromEnv =
    args.length === 3 &&
    args[1] === "--from-env" &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(args[2] ?? "");
  if (!ENGINES.includes(engine) || (!direct && !fromEnv)) throw new Error(USAGE);
  if (direct) return { engine, direct: true, proxyEnv: {} };
  const proxy = environment[args[2]]?.trim() ?? "";
  if (!proxy) throw new Error("selected proxy environment variable is missing");
  let url: URL;
  try {
    url = new URL(proxy);
  } catch {
    throw new Error("invalid selected proxy URL");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol))
    throw new Error("unsupported selected proxy protocol");
  return {
    engine,
    direct: false,
    proxyEnv: { https_proxy: proxy, http_proxy: proxy, all_proxy: proxy },
  };
}

export async function saveEngineEgressSelection(
  file: string,
  selection: EngineEgressSelection,
): Promise<void> {
  try {
    if (!(await stat(file)).isFile()) throw new Error("not a file");
  } catch {
    throw new Error(
      `bridge configuration is missing; connect ${selection.engine} before selecting its egress`,
    );
  }
  let current: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      current = parsed as Record<string, unknown>;
  } catch {
    /* unreadable config: the atomic writer below reports its own failure */
  }
  // Keep locale / non-proxy keys; the selection owns every proxy key.
  const engineEnv: Record<string, string> = {
    ...(engineEgressConfig(current).engineEnv ?? {}),
  };
  for (const key of ["https_proxy", "http_proxy", "all_proxy"]) {
    delete engineEnv[key];
    delete engineEnv[key.toUpperCase()];
  }
  Object.assign(engineEnv, selection.proxyEnv);
  await atomicUpdateBridgeConfig(file, {
    engineEnv,
    // JSON drops undefined: a proxied selection clears a prior direct one.
    engineEgress: selection.direct ? "direct" : undefined,
  });
}

/** Egress fields from one bridge config file for `startBridge` / runtimes. */
export function engineEgressConfig(cfg: Record<string, unknown>): {
  engineEnv?: Record<string, string>;
  engineEgress?: "direct";
} {
  const raw = cfg.engineEnv;
  const engineEnv =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (Object.fromEntries(
          Object.entries(raw).filter(([, value]) => typeof value === "string"),
        ) as Record<string, string>)
      : undefined;
  return {
    ...(engineEnv && Object.keys(engineEnv).length ? { engineEnv } : {}),
    ...(cfg.engineEgress === "direct" ? { engineEgress: "direct" as const } : {}),
  };
}
