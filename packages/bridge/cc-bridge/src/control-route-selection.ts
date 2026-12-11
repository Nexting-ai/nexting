import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { detectAmbientControlProxy } from "./control-plane-transport.js";
import { atomicUpdateBridgeConfig } from "./e2e/policy.js";

export type ControlRouteSelection = {
  engine: "claude" | "codex";
  controlPlaneEnv: { NEXTING_CC_PROXY: string };
};

/** Route selection is explicit and local. Never infer Cloud intent from a
 * model's settings, modify shell configuration, or restart a worker here. */
export function parseControlRouteSelection(
  args: readonly string[],
  environment: Record<string, string | undefined> = process.env,
): ControlRouteSelection {
  const engine = args[0];
  const direct = args.length === 2 && args[1] === "--direct";
  const fromEnv = args.length === 3 && args[1] === "--from-env" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args[2]);
  if ((engine !== "claude" && engine !== "codex") || (!direct && !fromEnv))
    throw new Error("usage: control-route <claude|codex> --direct | --from-env <VARIABLE>");
  let proxy = "";
  if (fromEnv) {
    proxy = environment[args[2]]?.trim() ?? "";
    if (!proxy) throw new Error("selected control proxy environment variable is missing");
    let url: URL;
    try { url = new URL(proxy); } catch { throw new Error("invalid selected control proxy URL"); }
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error("unsupported selected control proxy protocol");
  }
  return { engine, controlPlaneEnv: { NEXTING_CC_PROXY: proxy } };
}

export async function saveControlRouteSelection(file: string, selection: ControlRouteSelection): Promise<void> {
  try {
    if (!(await stat(file)).isFile()) throw new Error("not a file");
  } catch {
    throw new Error("bridge configuration is missing; connect this engine before selecting its Cloud route");
  }
  await atomicUpdateBridgeConfig(file, { controlPlaneEnv: selection.controlPlaneEnv });
}

/** Desktop-facing choice (no CLI argv). `ambient` uses this computer's
 * generic proxy exactly as the bridge detected it; the caller never needs to
 * see or forward the proxy credentials. */
export type ControlRouteChoice =
  | { engine: "claude" | "codex"; route: "direct" }
  | { engine: "claude" | "codex"; route: "ambient"; environment?: Record<string, string | undefined> };

export const CONTROL_ROUTE_CONFIG_FILES = {
  claude: "cc-bridge.json",
  codex: "codex-bridge.json",
} as const;

/** Only Claude and Codex dial Cloud through the control-plane guard that
 * raises CONTROL_ROUTE_REQUIRED. Cursor and Grok still follow the ambient
 * proxy variables for their Cloud dial (cursor-bridge-runtime cursorProxyUrl,
 * grok/dial.ts grokCloudSocketOptions), so there is no choice to save. */
export function controlRouteSelectionFor(choice: ControlRouteChoice): ControlRouteSelection {
  if (choice.engine !== "claude" && choice.engine !== "codex")
    throw new Error("control route selection is only available for claude and codex");
  if (choice.route === "direct") return { engine: choice.engine, controlPlaneEnv: { NEXTING_CC_PROXY: "" } };
  if (choice.route !== "ambient") throw new Error("unsupported control route choice");
  const environment = choice.environment ?? process.env;
  const detected = detectAmbientControlProxy(environment);
  if (!detected) throw new Error("this computer has no proxy variable to use for the Cloud route");
  return parseControlRouteSelection([choice.engine, "--from-env", detected.sourceKey], environment);
}

/** Save the explicit Cloud route into this engine's bridge config only.
 * Never touches the system proxy, the user environment or shell files, and
 * never restarts anything: the desktop supervisor notices the config change
 * and restarts a worker that was waiting for this choice. */
export async function saveControlRoute(
  choice: ControlRouteChoice,
  options: { home?: string } = {},
): Promise<{ engine: "claude" | "codex"; route: "direct" | "proxy"; proxyHint: string | null }> {
  const selection = controlRouteSelectionFor(choice);
  const file = join(options.home ?? homedir(), ".nexting", CONTROL_ROUTE_CONFIG_FILES[selection.engine]);
  await saveControlRouteSelection(file, selection);
  const proxy = selection.controlPlaneEnv.NEXTING_CC_PROXY;
  return {
    engine: selection.engine,
    route: proxy ? "proxy" : "direct",
    proxyHint: proxy ? detectAmbientControlProxy({ HTTPS_PROXY: proxy })?.proxyHint ?? null : null,
  };
}
