import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** Explicit opt-in used only by the standalone self-hosted entrypoint. The
 * official CLI never sets it; keeping the real home preserves engine logins
 * and histories while all bridge-owned state has a separate namespace. */
export const SELF_HOSTED_STATE_ENV = "NEXTING_SELF_HOSTED_STATE_DIR";
export const SELF_HOSTED_ORIGIN_ENV = "NEXTING_SELF_HOSTED_MEDIA_ORIGIN";
export const SELF_HOSTED_SCOPE_ENV = "NEXTING_SELF_HOSTED_ACCOUNT_SCOPE";
/** Public origin of a service that runs on this computer behind a tunnel. The
 * bridge connects over loopback; media URLs name the public origin. */
export const SELF_HOSTED_PUBLIC_ORIGIN_ENV = "NEXTING_SELF_HOSTED_PUBLIC_ORIGIN";

export function selfHostedProfileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env[SELF_HOSTED_STATE_ENV] === "string" && env[SELF_HOSTED_STATE_ENV]!.length > 0;
}

let localDisplayName: string | undefined;
export function selfHostedComputerName(): string {
  if (localDisplayName) return localDisplayName;
  if (process.platform === "darwin") {
    try {
      localDisplayName = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
        encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch { /* Bonjour host name is available when the system name is unset. */ }
  }
  return localDisplayName ||= os.hostname();
}

/** The installed App's signed automation helper shares its terminal admission
 * state with the official product. Standalone profiles use their own PTYs and
 * native protocols; they cannot borrow that helper or automate external TUIs. */
export function hostTerminalAutomationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !selfHostedProfileEnabled(env);
}

export function bridgeStateDir(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[SELF_HOSTED_STATE_ENV];
  if (!configured) return path.join(home, ".nexting");
  if (!path.isAbsolute(configured)) throw new Error("selfhost_state_directory_must_be_absolute");
  const root = path.resolve(configured);
  for (const name of [".nexting", ".codex", ".claude", ".cursor", ".grok"]) {
    const official = path.join(home, name);
    if (root === official || root.startsWith(official + path.sep) || official.startsWith(root + path.sep)) {
      throw new Error("selfhost_state_directory_overlaps_official_state");
    }
  }
  return root;
}

/** The hosted open-source relay this computer was configured for. Its exact
 * origin is allowed even if it sits under a Nexting name; other Nexting names
 * stay refused. */
export const HOSTED_RELAY_ORIGIN_ENV = "NEXTING_AGENT_CONTROL_HOSTED_ORIGIN";
/** Nexting's own product hosts. Refused unconditionally, even when the hosted
 * relay variable names one of them. */
export function isReservedProductionHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.+$/, "");
  return /^(?:(?:api|bridge|media)\.)?(?:nexting|pinclaw)\.ai$/.test(name);
}
export function selfHostedServerOrigin(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const url = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const hosted = url.protocol === "https:" && !!env[HOSTED_RELAY_ORIGIN_ENV] && env[HOSTED_RELAY_ORIGIN_ENV] === url.origin &&
    !isReservedProductionHost(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      (/(^|\.)(nexting|pinclaw)\.ai\.?$/i.test(url.hostname) && !hosted)) {
    throw new Error("selfhost_server_requires_https_or_loopback_http_origin");
  }
  return url.origin;
}

/** Exact operator-selected origin, never a wildcard or a redirect authority. */
export function isSelfHostedMediaUrl(raw: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!selfHostedProfileEnabled(env)) return false;
  try {
    const url = new URL(raw);
    const origin = selfHostedServerOrigin(env[SELF_HOSTED_ORIGIN_ENV] ?? "");
    const publicOrigin = env[SELF_HOSTED_PUBLIC_ORIGIN_ENV] ? selfHostedServerOrigin(env[SELF_HOSTED_PUBLIC_ORIGIN_ENV]!) : undefined;
    return !url.username && !url.password && !url.hash && (url.origin === origin || url.origin === publicOrigin);
  } catch {
    return false;
  }
}

/** The address a bridge on the service's own computer actually fetches: a URL
 * on the public tunnel origin is read over loopback instead, so downloads never
 * depend on public DNS or leave the machine. Other URLs are unchanged. */
export function selfHostedFetchUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!selfHostedProfileEnabled(env) || !env[SELF_HOSTED_PUBLIC_ORIGIN_ENV]) return raw;
  try {
    const url = new URL(raw);
    if (url.origin !== selfHostedServerOrigin(env[SELF_HOSTED_PUBLIC_ORIGIN_ENV]!)) return raw;
    return selfHostedServerOrigin(env[SELF_HOSTED_ORIGIN_ENV] ?? "") + url.pathname + url.search;
  } catch {
    return raw;
  }
}

export function assertSelfHostedAccountScope(scope: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (selfHostedProfileEnabled(env) && (typeof scope !== "string" || scope !== env[SELF_HOSTED_SCOPE_ENV])) {
    throw new Error("selfhost_account_scope_mismatch");
  }
}

/** Reuse each runtime's normal transport while refusing self-host redirects
 * and requests outside the operator's selected service origin. */
export function profileControlFetch(transport: typeof fetch, env: NodeJS.ProcessEnv = process.env): typeof fetch {
  if (!selfHostedProfileEnabled(env)) return transport;
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!isSelfHostedMediaUrl(url, env)) throw new Error("selfhost_service_origin_rejected");
    const target = selfHostedFetchUrl(url, env);
    const request = target === url ? input : typeof input === "string" || input instanceof URL ? target : new Request(target, input);
    return transport(request, { ...init, redirect: "error" });
  };
}

/** Only profiles with a dispatcher enforcing both Codex destinations may opt in.
 * A native-only bridge must never be used as a managed terminal substitute. */
export const supportsCodexHostSelection = false;
