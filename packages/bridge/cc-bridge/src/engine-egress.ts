import { bridgeStateDir } from "./bridge-profile.js";
// Engine egress parity — account-ban safety. Every agent process the bridge
// starts must leave this
// computer through exactly the same network exit the user's own runs of that
// agent — and, for Claude Code, of that provider (official / Kimi / a local
// compatibility proxy …) — use. Evidence, strongest first:
//   1. the agent's own config it applies itself (Claude settings.json `env`);
//   2. the user's own running instances of the agent / provider (live process
//      env; never a Nexting child, judged by marker, isolated home and parent
//      process chain; instances that disagree are unresolved; for Codex the
//      desktop app-server, see codex-daemon-transport.ts);
//   3. the user's terminal wrapper for the agent command or provider
//      (shell-rc-egress.ts: rc function / alias / script it runs, incl.
//      ~/.nexting/bin/codex-app-link and the user egress file it sources);
//   4. a Claude provider launch the bridge captured from the user's own run
//      (positive proxy evidence only);
//   5. explicit bridge config: an `engineEnv` proxy (sync-proxy / engine-egress)
//      or `engineEgress: "direct"` — also the override for unresolvable evidence;
//   6. a proxy exported at shell-rc top level (any proxy mention in rc that did
//      not resolve is unresolved); Windows: PowerShell profile `$env:` proxy;
//   7. Windows: the persistent user / system environment.
// No evidence anywhere = the user runs this agent direct → direct (source
// `direct-default`). Evidence whose value cannot be determined statically
// fails closed with `engine_egress_unknown`. The bridge's own launchd /
// Scheduled Task env is never evidence; the bridge never injects a Nexting
// proxy, never executes rc and never edits shell rc, system or network
// settings. Logs carry categories only.

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnEngine } from "./engine-spawn.js";
import { settingsArgsFromCommand } from "./harness-env.js";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import type { ChildLike } from "./session-runner.js";
import {
  codexAppLinkEgress,
  loadRcModels,
  powershellProfileEgress,
  rcAgentWrapperEgress,
  rcGlobalExportEgress,
  type RcEgressEvidence,
  type RcUnresolvedReason,
  type ShellRcDeps,
} from "./shell-rc-egress.js";

export type EgressEngine = "claude" | "codex" | "cursor" | "grok" | "kimi" | "pi";
export type EgressCategory = "proxied" | "direct";
export type EgressSource =
  | "agent-settings"
  | "live-agent"
  | "agent-wrapper"
  | "provider-launch"
  | "engine-env"
  | "direct-confirmed"
  | "shell-export"
  | "user-environment"
  | "direct-default";

/** Evidence of special routing whose value could not be determined. */
export type UnresolvedEgressEvidence =
  | "agent-wrapper"
  | "shell-export"
  | "live-agent"
  | "user-environment";
export type UnresolvedEgressReason = RcUnresolvedReason | "unreadable";

export type ResolvedEngineEgress = {
  ok: true;
  engine: EgressEngine;
  category: EgressCategory;
  source: EgressSource;
  /** Proxy / locale keys to apply over the spawn base env. */
  env: Record<string, string>;
};

export type UnknownEngineEgress = {
  ok: false;
  engine: EgressEngine;
  category: "unknown";
  code: "engine_egress_unknown";
  evidence: UnresolvedEgressEvidence;
  reason: UnresolvedEgressReason;
  message: string;
};

export type EngineEgress = ResolvedEngineEgress | UnknownEngineEgress;

/** Explicit bridge config for one engine (its own `~/.nexting/*-bridge.json`). */
export type EngineEgressPolicy = {
  engineEnv?: Record<string, string | undefined>;
  /** `"direct"` only when the user explicitly confirmed no proxy. */
  engineEgress?: unknown;
};

/** The Claude provider a launch uses: its env (ANTHROPIC_BASE_URL …) and the
 * `--settings` file, plus where the bridge got that launch from. */
export type ClaudeProviderContext = {
  env?: Record<string, string>;
  settingsPath?: string;
  source?: string;
};

export type EngineEgressContext = { claudeProvider?: ClaudeProviderContext };

export type EngineEgressEvidence = {
  /** null = no user-owned live instance of this agent was found. */
  liveAgentEnv: Record<string, string> | null;
  /** User-owned live instances exist but use different exits. */
  liveAgentConflict?: boolean;
  /** A live instance is visible but the OS withheld its environment. */
  liveAgentUnreadable?: boolean;
  agentSettingsEnv?: Record<string, string> | null;
  /** The user's terminal wrapper for this agent command / provider. */
  agentWrapper?: RcEgressEvidence;
  /** Proxy keys of a provider launch captured from the user's own run. */
  providerLaunchEnv?: Record<string, string> | null;
  /** A proxy exported at shell-rc top level (or a PowerShell profile). */
  shellExport?: RcEgressEvidence;
  userEnvironment?: Record<string, string> | RcEgressEvidence | null;
};

export const ENGINE_EGRESS_CODE = "engine_egress_unknown";
/** Set on every gated child so a Nexting-started process is never mistaken for
 * the user's own instance on a later resolution. Value is a category. */
export const ENGINE_EGRESS_MARKER = "NEXTING_ENGINE_EGRESS";

const PROXY_URL_KEYS = ["https_proxy", "http_proxy", "all_proxy"] as const;
const PROXY_KEYS = [...PROXY_URL_KEYS, "no_proxy"] as const;
const LOCALE_KEYS = ["TZ", "LANG", "LC_ALL"] as const;
/** Every proxy variable name (both cases) the egress owns on a child. */
export const EGRESS_PROXY_KEYS: readonly string[] = PROXY_KEYS.flatMap(
  (key) => [key, key.toUpperCase()],
);
const PROXY_KEY_SET = new Set<string>(EGRESS_PROXY_KEYS);
const EGRESS_KEY_SET = new Set<string>([...PROXY_KEY_SET, ...LOCALE_KEYS]);

const DISPLAY: Record<EgressEngine, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  kimi: "Kimi Code",
  pi: "Pi Agent",
};

export class EngineEgressUnknownError extends Error {
  readonly code = ENGINE_EGRESS_CODE;
  readonly engine: EgressEngine;
  readonly egress: UnknownEngineEgress;
  constructor(egress: UnknownEngineEgress) {
    super(egress.message);
    this.name = "EngineEgressUnknownError";
    this.engine = egress.engine;
    this.egress = egress;
  }
}

/** Keep only proxy / locale keys with string values. */
export function egressEnvFrom(
  raw: Record<string, unknown> | undefined | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (typeof value === "string" && EGRESS_KEY_SET.has(key)) out[key] = value;
  }
  return out;
}

export function hasProxy(env: Record<string, string | undefined>): boolean {
  return PROXY_URL_KEYS.some(
    (key) => !!env[key]?.trim() || !!env[key.toUpperCase()]?.trim(),
  );
}

function proxyOnly(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (PROXY_KEY_SET.has(key)) out[key] = value;
  }
  return out;
}

/** Egress keys from a `ps eww` dump (command followed by its environment). */
export function egressEnvFromPsDump(dump: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of dump.split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (EGRESS_KEY_SET.has(key)) out[key] = part.slice(eq + 1);
  }
  return out;
}

function dumpValue(dump: string, key: string): string | undefined {
  const match = dump.match(new RegExp(`(?:^|\\s)${key}=(\\S*)`));
  return match ? match[1] : undefined;
}

function isNextingStarted(dump: string): boolean {
  return (
    dump.includes(`${ENGINE_EGRESS_MARKER}=`) ||
    // The Codex bridge's own daemon runs under its isolated home.
    dump.includes("/.nexting/codex-home") ||
    // Phone PTYs started by older bridges carry the media workspace grant.
    /--add-dir\s+\S*\/\.nexting\/cc-media/.test(dump)
  );
}

// A Nexting service process: the Mac app, the desktop bridge supervisor /
// worker / coordinator, or a bridge CLI daemon. `codex-app-link.js` (the
// desktop App's own Codex launcher), the terminal `claude` shim (`term`,
// `claude-shim`) are transparent: what runs under them is the user's.
const NEXTING_OWNER = [
  /\/Nexting\.app\/Contents\/MacOS\/Nexting(?:\s|$)/,
  /\/desktop-bridge\/dist\/main\.js(?:\s|$)/,
  /(?:cc-bridge\/dist\/cli\.js|(?:^|\/|\s)nexting-cc-bridge)(?:\s+(?!term\b|claude-shim\b)\S+|\s*$)/,
];
const NEXTING_EXECUTABLE =
  /^(?:\S*\/Nexting\.app\/Contents\/|.*\/Nexting\/AgentBridge\/)(?!.*codex-app-link\.js)/;

export type ProcessRow = { pid: number; ppid: number | null; command: string };

/** `ps -axww -o pid=,ppid=,command=` (ppid optional for older callers). */
export function parseProcessTable(list: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of list.split("\n")) {
    const withParent = line.match(/^\s*(\d+)\s+(\d+)\s+(\S.*)$/);
    const match = withParent ?? line.match(/^\s*(\d+)\s+(\S.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    rows.set(pid, {
      pid,
      ppid: withParent ? Number(match[2]) : null,
      command: withParent ? match[3] : match[2],
    });
  }
  return rows;
}

/** A process this bridge / Nexting started (directly or via a descendant),
 * judged by its executable and its parent chain — never by env alone. */
export function isNextingOwnedProcess(
  pid: number,
  table: Map<number, ProcessRow>,
  self: number = process.pid,
): boolean {
  const own = table.get(pid);
  if (own && NEXTING_EXECUTABLE.test(own.command)) return true;
  let current = own?.ppid ?? null;
  for (let hops = 0; current && current > 1 && hops < 24; hops++) {
    if (current === self) return true;
    const row = table.get(current);
    if (!row) return false;
    if (NEXTING_OWNER.some((pattern) => pattern.test(row.command))) return true;
    current = row.ppid;
  }
  return false;
}

/** The Agent id the computer launcher uses for an egress engine. */
const LAUNCHER_ID: Record<EgressEngine, string> = {
  claude: "cc", codex: "codex", cursor: "cursor", grok: "grok", kimi: "kimi", pi: "pi",
};

/** Commands that record this engine's network exit explicitly for the
 * standalone computer. They only write that engine's own policy file; the
 * next start re-checks it. Never the managed product's bridge command. */
export function egressFixCommands(engine: EgressEngine): { proxy: string; direct: string } {
  const base = `npm run computer -- egress ${LAUNCHER_ID[engine]}`;
  return { proxy: `${base} --proxy <proxy URL>`, direct: `${base} --direct` };
}

/** Plain-English reason only; the fix is `egressFixCommands`. */
export function egressUnknownReason(
  engine: EgressEngine,
  evidence: UnresolvedEgressEvidence,
  reason: UnresolvedEgressReason,
): string {
  const name = DISPLAY[engine];
  if (evidence === "live-agent" && reason === "unreadable") return `the running ${name} program does not expose its network settings`;
  if (evidence === "live-agent") return `the ${name} programs running on this computer use different network exits`;
  if (reason === "proxy-wrapper") return `your shell starts ${name} through a forwarding tool such as proxychains, which cannot be reproduced here`;
  if (reason === "mention") {
    return evidence === "user-environment"
      ? `your PowerShell profile sets a proxy, but which exit ${name} uses cannot be determined`
      : `your shell configuration mentions a proxy (for example a toggle function or launchctl setenv), but which exit ${name} uses cannot be determined`;
  }
  if (reason === "conflict") return `your shell configuration gives ${name} conflicting network exits`;
  if (evidence === "agent-wrapper") return `your shell gives the ${name} command its own proxy, but its address is computed when the shell starts`;
  if (evidence === "user-environment") return "your Windows environment or PowerShell profile sets a proxy whose address is computed when it starts";
  return "your shell exports a proxy whose address is computed when the shell starts";
}

function unknownMessage(
  engine: EgressEngine,
  evidence: UnresolvedEgressEvidence,
  reason: UnresolvedEgressReason,
): string {
  const name = DISPLAY[engine];
  const fix = egressFixCommands(engine);
  return (
    `${name} was not started, to protect your ${name} account: ${egressUnknownReason(engine, evidence, reason)}. ` +
    "Starting it through a different exit would show the same account from a different IP address. " +
    (evidence === "live-agent"
      ? `Keep only the ${name} you normally use running, then try again, `
      : `Open ${name} once on this computer the way you usually do, then try again, `) +
    `or name the exit on the computer: \`${fix.proxy}\` (no proxy: \`${fix.direct}\`).`
  );
}

function unknown(
  engine: EgressEngine,
  evidence: UnresolvedEgressEvidence,
  reason: UnresolvedEgressReason,
): UnknownEngineEgress {
  return {
    ok: false,
    engine,
    category: "unknown",
    code: ENGINE_EGRESS_CODE,
    evidence,
    reason,
    message: unknownMessage(engine, evidence, reason),
  };
}

function resolved(
  engine: EgressEngine,
  source: EgressSource,
  env: Record<string, string>,
): ResolvedEngineEgress {
  return {
    ok: true,
    engine,
    source,
    category: hasProxy(env) ? "proxied" : "direct",
    env,
  };
}

function localeOf(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of LOCALE_KEYS) if (env[key]) out[key] = env[key];
  return out;
}

function asEvidence(
  raw: Record<string, string> | RcEgressEvidence | null | undefined,
): RcEgressEvidence {
  if (!raw) return { kind: "none" };
  if ("kind" in raw && (raw.kind === "none" || raw.kind === "resolved" || raw.kind === "unresolved")) {
    return raw as RcEgressEvidence;
  }
  const env = egressEnvFrom(raw as Record<string, string>);
  return hasProxy(env) ? { kind: "resolved", env } : { kind: "none" };
}

/** Pure resolution over gathered evidence; see the module header for order. */
export function resolveEngineEgress(
  engine: EgressEngine,
  policy: EngineEgressPolicy,
  evidence: EngineEgressEvidence,
): EngineEgress {
  const configured = egressEnvFrom(policy.engineEnv);
  const live = evidence.liveAgentEnv
    ? egressEnvFrom(evidence.liveAgentEnv)
    : null;
  const settings = egressEnvFrom(evidence.agentSettingsEnv);
  if (hasProxy(settings)) {
    // The agent applies its own settings env over whatever we pass; locale
    // still mirrors the user's live run when there is one.
    return resolved(engine, "agent-settings", {
      ...localeOf(live ?? configured),
      ...settings,
    });
  }
  // A live user-owned instance is the truth even when it runs direct.
  if (live) return resolved(engine, "live-agent", live);
  const directConfirmed = (): ResolvedEngineEgress => ({
    ok: true,
    engine,
    source: "direct-confirmed",
    category: "direct",
    env: localeOf(configured),
  });
  if (evidence.liveAgentConflict || evidence.liveAgentUnreadable) {
    // Only the user's explicit choice settles ambiguous live instances.
    if (hasProxy(configured)) return resolved(engine, "engine-env", configured);
    if (policy.engineEgress === "direct") return directConfirmed();
    return unknown(engine, "live-agent", evidence.liveAgentUnreadable ? "unreadable" : "conflict");
  }
  const wrapper = evidence.agentWrapper ?? { kind: "none" };
  if (wrapper.kind === "resolved") {
    return resolved(engine, "agent-wrapper", {
      ...localeOf(configured),
      ...egressEnvFrom(wrapper.env),
    });
  }
  const launch = proxyOnly(egressEnvFrom(evidence.providerLaunchEnv));
  if (wrapper.kind === "none" && hasProxy(launch)) {
    return resolved(engine, "provider-launch", { ...localeOf(configured), ...launch });
  }
  // Explicit config is the user's own choice, and the override when the
  // wrapper's value cannot be determined.
  if (hasProxy(configured)) return resolved(engine, "engine-env", configured);
  if (policy.engineEgress === "direct") return directConfirmed();
  if (wrapper.kind === "unresolved") return unknown(engine, "agent-wrapper", wrapper.reason);
  const shellExport = evidence.shellExport ?? { kind: "none" };
  if (shellExport.kind === "unresolved") return unknown(engine, "shell-export", shellExport.reason);
  if (shellExport.kind === "resolved") {
    return resolved(engine, "shell-export", {
      ...localeOf(configured),
      ...egressEnvFrom(shellExport.env),
    });
  }
  const userEnvironment = asEvidence(evidence.userEnvironment);
  if (userEnvironment.kind === "unresolved") {
    return unknown(engine, "user-environment", userEnvironment.reason);
  }
  if (userEnvironment.kind === "resolved" && hasProxy(userEnvironment.env)) {
    return resolved(engine, "user-environment", {
      ...egressEnvFrom(userEnvironment.env),
      ...localeOf(configured),
    });
  }
  // No sign of special routing anywhere: the user's own runs go direct.
  return {
    ok: true,
    engine,
    source: "direct-default",
    category: "direct",
    env: localeOf(configured),
  };
}

/** A host-verified local proxy is useful when a native process hides its env.
 * Never use a pin to overwrite an observed exit or a conflict. Keep the proxy
 * out of log messages and remove bypass lists when the host pins the exit. */
export function loopbackHttpOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value);
  return !!match && Number(match[1]) <= 65535;
}

export function constrainKimiProxy(egress: EngineEgress, proxy: string | undefined): EngineEgress {
  if (egress.engine !== "kimi" || proxy === undefined) return egress;
  const conflict = () => unknown("kimi", "live-agent", "conflict");
  if (!loopbackHttpOrigin(proxy)) return conflict();
  if (egress.ok) {
    const urls = Object.entries(egress.env).filter(([key]) => /^(https?|all)_proxy$/i.test(key));
    if (egress.category !== "proxied" || !urls.length || urls.some(([, url]) => url !== proxy)) return conflict();
  } else if (egress.evidence !== "live-agent" || egress.reason !== "unreadable") return egress;
  return resolved("kimi", "engine-env", {
    ...(egress.ok ? localeOf(egress.env) : {}),
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy,
    https_proxy: proxy, http_proxy: proxy, all_proxy: proxy,
  });
}

/** Quota-only configuration must never authorize a model request. */
export function dispatchEgress(egress: EngineEgress, env: NodeJS.ProcessEnv): EngineEgress {
  const proxy = env.NEXTING_KIMI_DISPATCH_PROXY;
  if (egress.engine !== "kimi" || proxy === undefined) return egress;
  if (env.NEXTING_KIMI_USAGE_PROXY !== undefined && env.NEXTING_KIMI_USAGE_PROXY !== proxy) {
    return unknown("kimi", "live-agent", "conflict");
  }
  return constrainKimiProxy(egress, proxy);
}

/** Spawn env: every proxy key comes from the resolved egress alone (the base
 * launchd / Scheduled Task proxy and a provider launch profile's captured
 * proxy are dropped — the egress already is that provider's), locale keys are
 * overridden when the egress carries them, and the child is marked as
 * Nexting-started. */
export function applyEngineEgress<T extends Record<string, string | undefined>>(
  base: T,
  egress: ResolvedEngineEgress,
): T {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of PROXY_KEY_SET) delete env[key];
  Object.assign(env, egress.env);
  // Cursor's CLI is Node: its documented proxy setup needs NODE_USE_ENV_PROXY=1
  // besides HTTP(S)_PROXY, otherwise its analytics fetches bypass the proxy and
  // reach api2.cursor.sh from the real IP (measured: 5 direct connections per
  // ACP process without it, 0 with it).
  if ((egress.engine === "cursor" || egress.engine === "kimi") && hasProxy(env)) env.NODE_USE_ENV_PROXY = "1";
  env[ENGINE_EGRESS_MARKER] = egress.category;
  return env as T;
}

/** Category-only audit line: never a proxy URL, host or credential. */
export function describeEngineEgress(egress: EngineEgress): string {
  if (!egress.ok) {
    return `engine egress ${egress.engine}: unknown (${egress.evidence} unresolved: ${egress.reason}) — refusing to start`;
  }
  return `engine egress ${egress.engine}: ${egress.category} (source ${egress.source})`;
}

/** A child that never ran: emits the refusal as its spawn error, so callers'
 * existing spawn-failure paths carry the message to the phone. */
export function egressRefusedChild(egress: UnknownEngineEgress): ChildLike {
  const events = new EventEmitter();
  queueMicrotask(() => events.emit("error", new EngineEgressUnknownError(egress)));
  return {
    stdin: { write: () => {} },
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: (event, cb) => {
      events.on(event, cb);
    },
    kill: () => {},
  };
}

// ---------------------------------------------------------------------------
// Claude provider identity

const OFFICIAL_ANTHROPIC = /^https?:\/\/api\.anthropic\.com$/;

function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? "").trim().toLowerCase().replace(/\/+$/, "");
  return OFFICIAL_ANTHROPIC.test(value) ? "" : value;
}

function settingsEnv(file: string | undefined): Record<string, unknown> {
  if (!file) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { env?: Record<string, unknown> };
    return raw.env && typeof raw.env === "object" ? raw.env : {};
  } catch {
    return {};
  }
}

/** Provider identity: the settings file's ANTHROPIC_BASE_URL (Claude applies
 * it over the process env), else the env's; "" = official Anthropic. */
export function claudeProviderIdentity(provider: ClaudeProviderContext | undefined): string {
  const fromSettings = settingsEnv(provider?.settingsPath).ANTHROPIC_BASE_URL;
  return normalizeBaseUrl(
    typeof fromSettings === "string" ? fromSettings : provider?.env?.ANTHROPIC_BASE_URL,
  );
}


/** rc needles naming a non-official provider's wrapper: the settings file
 * name and the base URL's host. */
function providerNeedles(provider: ClaudeProviderContext | undefined, identity: string): string[] {
  const needles: string[] = [];
  if (provider?.settingsPath) needles.push(path.basename(provider.settingsPath));
  try {
    needles.push(new URL(identity).host);
  } catch {
    /* not a URL: only the settings name identifies the wrapper */
  }
  return needles.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Evidence probes

export type EgressProbeDeps = {
  platform?: NodeJS.Platform;
  home?: string;
  /** `ps -axww -o pid=,ppid=,command=` output. */
  listProcesses?: () => string;
  /** `ps eww -o command= -p <pid>` output (command + env); default: one
   * batched `ps eww` per probe, process snapshot reused for 2s. */
  readEnvDump?: (pid: number) => string;
  isPidAlive?: (pid: number) => boolean;
  sessionsDir?: string;
  /** Extra Claude settings files the launch passes via `--settings`. */
  claudeSettingsPaths?: string[];
  /** The Claude provider the launch uses (default: official Anthropic). */
  claudeProvider?: ClaudeProviderContext;
  /** Windows: `reg query <key>` output. */
  readRegistry?: (key: string) => string;
  /** Shell-rc reading seams (shell-rc-egress.ts). */
  shellRc?: Omit<ShellRcDeps, "home">;
};

function defaultListProcesses(): string {
  return execFileSync("ps", ["-axww", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 5_000,
  });
}

/** One `ps eww` for every pid (command + env per line, keyed by pid). */
function defaultReadEnvDumps(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  let text = "";
  try {
    text = execFileSync("ps", ["eww", "-o", "pid=,command=", "-p", pids.join(",")], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5_000,
    });
  } catch (error) {
    // `ps` exits 1 when some pid is gone but still prints the live ones.
    text = (error as { stdout?: string }).stdout ?? "";
  }
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (match) out.set(Number(match[1]), match[2]);
  }
  return out;
}

// A launch burst (phone send + MCP + retries) reuses one process snapshot:
// the probe runs on the bridge event loop, so it must not fork `ps` per
// session per launch. Short enough that an agent the user just opened counts.
const SNAPSHOT_TTL_MS = 2_000;
let processSnapshot: { at: number; table: Map<number, ProcessRow>; dumps: Map<number, string> } | null = null;

function liveProcessReader(deps: EgressProbeDeps): {
  table: Map<number, ProcessRow>;
  dumps: (pids: number[]) => Map<number, string>;
} {
  if (deps.listProcesses || deps.readEnvDump) {
    const table = parseProcessTable((deps.listProcesses ?? defaultListProcesses)());
    const readEnvDump = deps.readEnvDump;
    return {
      table,
      dumps: (pids) => {
        if (!readEnvDump) return defaultReadEnvDumps(pids);
        const out = new Map<number, string>();
        for (const pid of pids) {
          try {
            out.set(pid, readEnvDump(pid));
          } catch {
            /* gone or unreadable: not evidence */
          }
        }
        return out;
      },
    };
  }
  const now = Date.now();
  if (!processSnapshot || now - processSnapshot.at > SNAPSHOT_TTL_MS) {
    processSnapshot = { at: now, table: parseProcessTable(defaultListProcesses()), dumps: new Map() };
  }
  const snapshot = processSnapshot;
  return {
    table: snapshot.table,
    dumps: (pids) => {
      const missing = pids.filter((pid) => !snapshot.dumps.has(pid));
      for (const [pid, dump] of defaultReadEnvDumps(missing)) snapshot.dumps.set(pid, dump);
      for (const pid of missing) if (!snapshot.dumps.has(pid)) snapshot.dumps.set(pid, "");
      return new Map(pids.map((pid) => [pid, snapshot.dumps.get(pid) ?? ""]));
    },
  };
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultReadRegistry(key: string): string {
  return execFileSync("reg", ["query", key], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
}

// Codex: the desktop app-server is mirrored first (codex-daemon-transport.ts);
// without it a running terminal `codex` (or the App's own CLI) counts here.
const AGENT_COMMAND: Partial<Record<EgressEngine, RegExp>> = {
  codex: /^\S*(^|\/)codex(\s|$)/,
  // ~/.local/bin/cursor-agent or ~/.local/share/cursor-agent/versions/<v>/node …
  cursor: /(^|\/)cursor-agent(\/|\s|$)/,
  // grok CLI / TUI / leader: first token's basename is `grok`.
  grok: /^\S*(^|\/)grok(\s|$)/,
  // Native builds can rename the running executable to kimi-code. Count
  // only the executable or an interpreter's entry point, never a file argument.
  kimi: /^(?:(?:\S*\/)?(?:python(?:\d+(?:\.\d+)?)?|node|bun)\s+)?(?:\S*\/)?(?:kimi(?:-code)?(?:\s|$)|@moonshot-ai\/kimi-code\/\S+)/,
  pi: /(^|\/)pi(\s|$)|@earendil-works\/pi-coding-agent\//,
};

export type LiveAgentEvidence =
  | { kind: "none" }
  | { kind: "resolved"; env: Record<string, string> }
  | { kind: "unreadable" }
  | { kind: "conflict" };

/** Every user-owned instance must agree on proxy keys; locale keys are kept
 * only where they agree. Never a directory / process-list order choice. */
function aggregateLive(envs: Array<Record<string, string>>): LiveAgentEvidence {
  if (!envs.length) return { kind: "none" };
  const urlKeys = PROXY_URL_KEYS.flatMap((key) => [key, key.toUpperCase()]);
  const exitOf = (env: Record<string, string>) =>
    JSON.stringify(urlKeys.map((key) => env[key] ?? ""));
  const first = exitOf(envs[0]);
  if (envs.some((env) => exitOf(env) !== first)) return { kind: "conflict" };
  const env: Record<string, string> = {};
  for (const key of urlKeys) if (envs[0][key]) env[key] = envs[0][key];
  // Bypass lists may differ between windows; the union never adds an exit.
  for (const key of ["no_proxy", "NO_PROXY"]) {
    const hosts = new Set(
      envs.flatMap((each) => (each[key] ?? "").split(",").map((h) => h.trim()).filter(Boolean)),
    );
    if (hosts.size) env[key] = [...hosts].sort().join(",");
  }
  for (const key of LOCALE_KEYS) {
    const values = new Set(envs.map((each) => each[key]));
    if (values.size === 1 && envs[0][key]) env[key] = envs[0][key];
  }
  return { kind: "resolved", env };
}

/** User-owned (not Nexting-started) live instances of the agent — for Claude
 * only those on the same provider. macOS / Linux only: Windows cannot read
 * another process's env. */
export function findLiveAgentEgress(
  engine: EgressEngine,
  deps: EgressProbeDeps = {},
): LiveAgentEvidence {
  if ((deps.platform ?? process.platform) === "win32") return { kind: "none" };
  if (engine !== "claude" && !AGENT_COMMAND[engine]) return { kind: "none" };
  let reader: ReturnType<typeof liveProcessReader>;
  try {
    reader = liveProcessReader(deps);
  } catch {
    // Without the process table no instance can be proven user-owned.
    return { kind: "none" };
  }
  const { table } = reader;
  const candidates =
    engine === "claude"
      ? loadLiveHarnessSessions(
          deps.sessionsDir ?? defaultHarnessSessionsDir(deps.home),
          deps.isPidAlive ?? defaultIsPidAlive,
        ).map((rec) => rec.pid)
      : [...table.values()].filter((row) => AGENT_COMMAND[engine]!.test(row.command)).map((row) => row.pid);
  const owned = candidates.filter((pid) => pid !== process.pid && !isNextingOwnedProcess(pid, table));
  const dumps = reader.dumps(owned);
  const target = engine === "claude" ? claudeProviderIdentity(deps.claudeProvider) : "";
  const envs: Array<Record<string, string>> = [];
  let unreadable = false;
  for (const pid of owned) {
    const dump = dumps.get(pid) ?? "";
    if (isNextingStarted(dump)) continue;
    if (engine === "kimi") {
      // A renamed native process may expose only its command in ps eww.
      // Absence of a readable environment is not evidence of a direct exit.
      const command = table.get(pid)!.command.trimEnd();
      const environment = dump.slice(command.length);
      if (!dump.startsWith(command) || !/^\s+[a-zA-Z_]\w*=/.test(environment)) {
        unreadable = true;
        continue;
      }
      envs.push(egressEnvFromPsDump(environment));
      continue;
    }
    if (!dump.trim()) continue;
    if (engine === "claude") {
      const identity = claudeProviderIdentity({
        env: { ANTHROPIC_BASE_URL: dumpValue(dump, "ANTHROPIC_BASE_URL") ?? "" },
        settingsPath: settingsArgsFromCommand(table.get(pid)?.command ?? dump)[1],
      });
      if (identity !== target) continue;
    }
    envs.push(egressEnvFromPsDump(dump));
  }
  // An unreadable instance must not hide other, possibly contradictory
  // evidence. Pins may fill a complete absence of env data only.
  if (unreadable) return envs.length ? { kind: "conflict" } : { kind: "unreadable" };
  return aggregateLive(envs);
}

/** Env of the user-owned live instances when they agree, else null. */
export function findLiveAgentEgressEnv(
  engine: EgressEngine,
  deps: EgressProbeDeps = {},
): Record<string, string> | null {
  const live = findLiveAgentEgress(engine, deps);
  return live.kind === "resolved" ? live.env : null;
}

/** Claude Code applies settings.json `env` itself, so a proxy there is the
 * agent's own egress for every launch that reads that file. */
export function claudeSettingsEgressEnv(
  deps: EgressProbeDeps = {},
): Record<string, string> {
  const home = deps.home ?? os.homedir();
  const files = [
    path.join(home, ".claude", "settings.json"),
    ...(deps.claudeSettingsPaths ?? []),
  ];
  const out: Record<string, string> = {};
  for (const file of files) Object.assign(out, egressEnvFrom(settingsEnv(file)));
  return out;
}

/** Windows persistent environment (system, then user wins). REG_EXPAND_SZ
 * `%NAME%` references expand through the same registry values and the
 * well-known profile variables; anything else is unresolved. */
export function windowsUserEnvironment(
  deps: EgressProbeDeps = {},
): RcEgressEvidence {
  const read = deps.readRegistry ?? defaultReadRegistry;
  const values = new Map<string, { value: string; expand: boolean }>();
  for (const key of [
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
    "HKCU\\Environment",
  ]) {
    let text = "";
    try {
      text = read(key);
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s+(\S+)\s+REG_(EXPAND_)?SZ\s+(.*?)\s*$/);
      if (!match) continue;
      // Windows env names are case-insensitive; keep the lower-case key.
      values.set(match[1].toLowerCase(), { value: match[3], expand: !!match[2] });
    }
  }
  const builtins: Record<string, string | undefined> = {
    userprofile: deps.home ?? os.homedir(),
    username: (() => {
      try {
        return os.userInfo().username;
      } catch {
        return undefined;
      }
    })(),
  };
  const expand = (value: string, depth = 0): string | null => {
    if (depth > 4) return null;
    let failed = false;
    const out = value.replace(/%([^%\s]+)%/g, (_all, name: string) => {
      const key = name.toLowerCase();
      const entry = values.get(key);
      const resolvedValue = entry
        ? entry.expand
          ? expand(entry.value, depth + 1)
          : entry.value
        : builtins[key] ?? null;
      if (resolvedValue == null) failed = true;
      return resolvedValue ?? "";
    });
    return failed ? null : out;
  };
  const env: Record<string, string> = {};
  for (const name of PROXY_KEYS) {
    const entry = values.get(name);
    if (!entry || !entry.value) continue;
    const value = entry.expand ? expand(entry.value) : entry.value;
    if (value == null) {
      if (name !== "no_proxy") return { kind: "unresolved", reason: "dynamic" };
      continue;
    }
    env[name] = value;
  }
  return hasProxy(env) ? { kind: "resolved", env } : { kind: "none" };
}

const POLICY_FILE: Record<EgressEngine, string> = {
  claude: "cc-bridge.json",
  codex: "codex-bridge.json",
  cursor: "cursor-bridge.json",
  grok: "grok-bridge.json",
  kimi: "kimi-bridge.json",
  pi: "pi-bridge.json",
};

/** The engine's current explicit egress config, re-read so an
 * `engine-egress` / `sync-proxy` change applies to the next start without a
 * bridge restart. null when the file is absent or unreadable. */
export function readEngineEgressPolicyFile(
  engine: EgressEngine,
  home: string = os.homedir(),
): EngineEgressPolicy | null {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(bridgeStateDir(home), POLICY_FILE[engine]), "utf8"),
    ) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const env = raw.engineEnv;
    return {
      engineEnv:
        env && typeof env === "object" && !Array.isArray(env)
          ? egressEnvFrom(env as Record<string, unknown>)
          : {},
      engineEgress: raw.engineEgress,
    };
  } catch {
    return null;
  }
}

/** Gather evidence for `engine` on this computer and resolve. The startup
 * policy is superseded by the engine's config file when it is readable. */
export function probeEngineEgress(
  engine: EgressEngine,
  startupPolicy: EngineEgressPolicy,
  deps: EgressProbeDeps = {},
): EngineEgress {
  const platform = deps.platform ?? process.platform;
  const policy = readEngineEgressPolicyFile(engine, deps.home) ?? startupPolicy;
  const rcDeps: ShellRcDeps = { ...deps.shellRc, home: deps.home };
  // One rc read / parse per probe; files are cached per identity across probes.
  const rc = loadRcModels(rcDeps);
  const provider = engine === "claude" ? deps.claudeProvider : undefined;
  const identity = engine === "claude" ? claudeProviderIdentity(provider) : "";
  let agentWrapper: RcEgressEvidence;
  if (identity) {
    // A provider-routed launch (claude-kimi …) follows that provider's own
    // wrapper; the official `claude` wrapper never speaks for it.
    agentWrapper = rcAgentWrapperEgress("claude", rc, {
      providerNeedles: providerNeedles(provider, identity),
    });
  } else {
    agentWrapper = { kind: "none" };
    if (engine === "codex") agentWrapper = codexAppLinkEgress(rcDeps);
    if (agentWrapper.kind === "none") agentWrapper = rcAgentWrapperEgress(engine, rc);
  }
  const live = findLiveAgentEgress(engine, { ...deps, platform });
  let shellExport = rcGlobalExportEgress(rc);
  if (platform === "win32" && shellExport.kind === "none") {
    shellExport = powershellProfileEgress(rcDeps);
  }
  return resolveEngineEgress(engine, policy, {
    agentSettingsEnv:
      engine === "claude"
        ? claudeSettingsEgressEnv({
            ...deps,
            claudeSettingsPaths: [
              ...(deps.claudeSettingsPaths ?? []),
              ...(provider?.settingsPath && !deps.claudeSettingsPaths?.includes(provider.settingsPath)
                ? [provider.settingsPath]
                : []),
            ],
          })
        : null,
    liveAgentEnv: live.kind === "resolved" ? live.env : null,
    liveAgentConflict: live.kind === "conflict",
    liveAgentUnreadable: live.kind === "unreadable",
    agentWrapper,
    providerLaunchEnv:
      provider && (provider.source === "live-tui" || provider.source === "session-store")
        ? provider.env ?? null
        : null,
    shellExport,
    userEnvironment: platform === "win32" ? windowsUserEnvironment(deps) : null,
  });
}

export type EngineEgressResolver = (
  engine: EgressEngine,
  policy: EngineEgressPolicy,
  context?: EngineEgressContext,
) => EngineEgress;

/** A `spawnEngine`-shaped launcher that resolves the engine's egress at spawn
 * time and throws `EngineEgressUnknownError` instead of starting a child on an
 * unknown egress. The caller's env stays the base; proxy keys are replaced. */
export function egressGatedSpawn(
  engine: EgressEngine,
  policy: EngineEgressPolicy,
  options: {
    spawn?: typeof spawnEngine;
    resolve?: EngineEgressResolver;
    log?: (line: string) => void;
  } = {},
): typeof spawnEngine {
  const spawn = options.spawn ?? spawnEngine;
  return (command, args, spawnOptions) => {
    const egress = (options.resolve ?? probeEngineEgress)(engine, policy);
    options.log?.(describeEngineEgress(egress));
    if (!egress.ok) throw new EngineEgressUnknownError(egress);
    return spawn(command, args, {
      ...spawnOptions,
      env: applyEngineEgress(
        (spawnOptions.env ?? process.env) as Record<string, string | undefined>,
        egress,
      ),
    });
  };
}
