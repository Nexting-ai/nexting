import { bridgeStateDir } from "./bridge-profile.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import { loadProviderLaunches } from "./harness-env.js";

type Environment = Readonly<Record<string, string | undefined>>;
export type SessionNetworkContext = {
  sessionId: string;
  runtimeInstanceId: string;
  channelId: string;
  proxyUrl?: string;
  unavailable?: boolean;
};
export type SessionNetworkRegistration = {
  cwd?: string;
  settingsPath?: string;
  settingsArgs?: string[];
};
export type SessionNetworkDiscovery = (() => SessionNetworkContext[]) & {
  canPrepare(sessionId: string): boolean;
  /** Prepare a future managed resume without claiming a live PID. Only missing
   * historical evidence may be filled; live and failed evidence wins. */
  prepare(
    sessionId: string,
    env: Environment,
    options: SessionNetworkRegistration & { cwd: string },
  ): SessionNetworkContext;
  register(
    sessionId: string,
    runtimeInstanceId: string,
    env: Environment,
    options?: SessionNetworkRegistration,
  ): SessionNetworkContext;
  /** Capture the process birth immediately after spawn. The disposer removes
   * only this owner, including after session rekeying. */
  recordOwner(
    sessionId: string,
    runtimeInstanceId: string,
    pid: number,
  ): (() => void) | undefined;
  routeFor(sessionId: string): SessionNetworkContext | undefined;
  rekey(
    oldSessionId: string,
    newSessionId: string,
  ): SessionNetworkContext | undefined;
  unregister(sessionId: string): void;
};
const proxyKeys = [
  "https_proxy",
  "HTTPS_PROXY",
  "http_proxy",
  "HTTP_PROXY",
] as const;
const relevant =
  /^(https?_proxy|HTTPS?_PROXY|all_proxy|ALL_PROXY|no_proxy|NO_PROXY|ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY|CLAUDE_CODE_REMOTE|CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)$/;
const unknown = (): never => {
  throw new Error("session_network_unknown");
};
const truthy = (value: string | undefined) =>
  !!value && value !== "0" && value !== "false";

/** A configured route is evidence about configuration, never about public IP.
 * Unsupported or ambiguous configuration must not turn into a direct route. */
export function sessionProxy(env: Environment): string | undefined {
  if (
    [
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_REMOTE",
      "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    ].some((key) => truthy(env[key]))
  )
    unknown();
  const value = proxyKeys.map((key) => env[key]?.trim()).find(Boolean);
  if (!value) {
    if (env.all_proxy?.trim() || env.ALL_PROXY?.trim()) unknown();
    return undefined;
  }
  let proxy: URL;
  let target: URL;
  try {
    proxy = new URL(value);
    target = new URL(env.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
  } catch {
    return unknown();
  }
  if (
    !["http:", "https:"].includes(proxy.protocol) ||
    !proxy.hostname ||
    proxy.hash ||
    proxy.search ||
    proxy.pathname !== "/" ||
    /\s/.test(value)
  )
    unknown();
  if (!["http:", "https:"].includes(target.protocol)) unknown();
  if (env.no_proxy && env.NO_PROXY && env.no_proxy !== env.NO_PROXY) unknown();
  const bypass = env.no_proxy ?? env.NO_PROXY ?? "";
  const host = target.hostname.toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  let matched = false;
  for (const raw of bypass.split(/[\s,]+/).filter(Boolean)) {
    const token = raw.toLowerCase();
    if (token === "*") {
      matched = true;
      continue;
    }
    // A literal IPv6 bypass (commonly ::1) cannot match a DNS hostname.
    // Keep literal model endpoints fail-closed: SDK IPv6 matching/port
    // normalization is not established by this configuration evidence.
    const bracketed = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(token);
    if (isIP(token) === 6 || (bracketed && isIP(bracketed[1]) === 6)) {
      if (host.startsWith("[") || isIP(host)) unknown();
      continue;
    }
    // CIDR, URL forms and vendor wildcard syntaxes cannot be proven here.
    const match =
      /^(\*\.|\.)?([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?::([0-9]+))?$/.exec(token);
    if (!match) return unknown();
    if (match[3] && match[3] !== port) continue;
    if (host === match[2] || (match[1] && host.endsWith(`.${match[2]}`)))
      matched = true;
    else if (!match[1] && host.endsWith(`.${match[2]}`)) unknown();
  }
  return matched ? undefined : proxy.toString();
}

function processHeader(raw: string): { birth: string; body: string } {
  const line = raw.trim();
  if (/[\r\n]/.test(line)) unknown();
  const start =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s+/.exec(
      line,
    );
  if (!start || !Number.isFinite(Date.parse(start[0]))) return unknown();
  return {
    birth: start[0].trim().replace(/\s+/g, " "),
    body: line.slice(start[0].length),
  };
}

function processDetails(raw: string): {
  birth: string;
  command: string;
  env: Record<string, string>;
} {
  const { birth, body } = processHeader(raw);
  const assignments = [
    ...body.matchAll(/(?:^|[\s\0])([A-Za-z_][A-Za-z0-9_]*)=/g),
  ];
  const command = body.slice(0, assignments[0]?.index ?? body.length).trim();
  if (
    !/(?:^|[\s/])claude(?:\.exe)?(?:\s|$)|[/\\](?:claude[/\\]versions|claude-code[/\\]cli\.js)(?:[/\\]|\s|$)/.test(
      command,
    )
  )
    unknown();
  const env: Record<string, string> = {};
  for (let i = 0; i < assignments.length; i++) {
    const entry = assignments[i];
    if (!relevant.test(entry[1])) continue;
    if (Object.hasOwn(env, entry[1])) unknown();
    env[entry[1]] = body
      .slice(
        entry.index! + entry[0].length,
        assignments[i + 1]?.index ?? body.length,
      )
      .trim();
  }
  return { birth, command, env };
}

function commandSettings(command: string): string[] {
  if (/--settings-sources(?:=|\s)|--remote(?:\s|$)/.test(command)) unknown();
  const result: string[] = [];
  const regex = /(?:^|\s)--settings(?:=|\s+)("[^"]*"|'[^']*'|\S+)/g;
  for (const match of command.matchAll(regex)) {
    let value = match[1];
    if (value.startsWith('"') || value.startsWith("'"))
      value = value.slice(1, -1);
    result.push(value);
  }
  if (
    result.length > 1 ||
    (/--settings(?:=|\s|$)/.test(command) && !result.length)
  )
    unknown();
  return result;
}

function settingsEnv(
  pathOrJson: string,
  required: boolean,
): Record<string, string> {
  let raw: string;
  try {
    raw = pathOrJson.trimStart().startsWith("{")
      ? pathOrJson
      : readFileSync(pathOrJson, "utf8");
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT")
      return {};
    return unknown();
  }
  if (raw.length > 1024 * 1024) unknown();
  try {
    const json = JSON.parse(raw);
    if (!json || typeof json !== "object" || Array.isArray(json)) unknown();
    if (json.env === undefined) return {};
    if (!json.env || typeof json.env !== "object" || Array.isArray(json.env))
      unknown();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(json.env)) {
      if (!relevant.test(key)) continue;
      if (typeof value !== "string") unknown();
      env[key] = value as string;
    }
    return env;
  } catch {
    return unknown();
  }
}

export function createSessionNetworkDiscovery(
  options: {
    sessionsDir?: string;
    providerStorePath?: string;
    readProcess?: (pid: number) => string;
    isPidAlive?: (pid: number) => boolean;
    home?: string;
    managedSettingsPaths?: string[];
    pollMs?: number;
    now?: () => number;
    maxProcessReads?: number;
    maxChannels?: number;
    scanBudgetMs?: number;
  } = {},
): SessionNetworkDiscovery {
  const salt = randomBytes(32);
  const id = (value: string) =>
    createHmac("sha256", salt).update(value).digest("hex");
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const managedPaths =
    options.managedSettingsPaths ??
    (process.platform === "darwin"
      ? ["/Library/Application Support/ClaudeCode/managed-settings.json"]
      : ["/etc/claude-code/managed-settings.json"]);
  const readProcess =
    options.readProcess ??
    ((pid: number) =>
      execFileSync("ps", ["eww", "-p", String(pid), "-o", "lstart=,command="], {
        encoding: "utf8",
        timeout: 250,
        maxBuffer: 512 * 1024,
      }));
  const isPidAlive =
    options.isPidAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const known = new Map<string, SessionNetworkContext>();
  const registered = new Map<string, SessionNetworkContext>();
  const prepared = new Map<string, SessionNetworkContext>();
  // Missing stored proxy is not the same evidence as an unsupported route or
  // a failed live inspection. Only the former can gain a launch recipe.
  const provenance = new Map<
    string,
    "stored_missing_proxy" | "stored" | "live" | "registered" | "prepared"
  >();
  type Owner = {
    sessionId: string;
    runtimeInstanceId: string;
    pid: number;
    birth: string;
  };
  const owners = new Map<string, Set<Owner>>();
  let cached: SessionNetworkContext[] = [];
  let nextPoll = -Infinity;
  const unavailable = (
    sid: string,
    runtime?: string,
  ): SessionNetworkContext => ({
    sessionId: sid,
    runtimeInstanceId:
      runtime ?? known.get(sid)?.runtimeInstanceId ?? id(`unknown:${sid}`),
    channelId: id(`unavailable:${sid}`),
    unavailable: true,
  });

  function context(
    sid: string,
    runtime: string,
    env: Environment,
    config: SessionNetworkRegistration = {},
  ): SessionNetworkContext {
    try {
      if (
        process.platform === "win32" &&
        options.managedSettingsPaths === undefined
      )
        unknown();
      const effective: Record<string, string | undefined> = { ...env };
      const root = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
      if (!isAbsolute(root)) unknown();
      const sources: Array<{
        value: string;
        required: boolean;
        project?: boolean;
      }> = [{ value: join(root, "settings.json"), required: false }];
      if (config.cwd) {
        let dir = resolve(config.cwd);
        for (let n = 0; n < 32; n++) {
          if (dir === home) break;
          sources.push(
            {
              value: join(dir, ".claude", "settings.json"),
              required: false,
              project: true,
            },
            {
              value: join(dir, ".claude", "settings.local.json"),
              required: false,
              project: true,
            },
          );
          if (dir === dirname(dir) || dir === home) break;
          dir = dirname(dir);
        }
      }
      for (const value of [
        ...(config.settingsPath ? [config.settingsPath] : []),
        ...(config.settingsArgs ?? []),
      ])
        sources.push({
          value:
            value.trimStart().startsWith("{") || isAbsolute(value)
              ? value
              : config.cwd
                ? resolve(config.cwd, value)
                : unknown(),
          required: true,
        });
      for (const value of managedPaths)
        sources.push({ value, required: false });
      for (const source of sources) {
        const additions = settingsEnv(source.value, source.required);
        for (const [key, value] of Object.entries(additions)) {
          // Conflicting scopes or unverified project trust are not guessed.
          if (effective[key] !== undefined && effective[key] !== value)
            unknown();
          if (source.project && env[key] !== value) unknown();
        }
        const before = sessionProxy(effective);
        Object.assign(effective, additions);
        if (
          proxyKeys.some((key) => env[key]?.trim()) &&
          sessionProxy(effective) !== before
        )
          unknown();
      }
      const proxyUrl = sessionProxy(effective);
      return {
        sessionId: sid,
        runtimeInstanceId: runtime,
        channelId: id(proxyUrl ?? "direct"),
        ...(proxyUrl ? { proxyUrl } : {}),
      };
    } catch {
      return unavailable(sid, runtime);
    }
  }
  function limit(contexts: SessionNetworkContext[]): SessionNetworkContext[] {
    const channels = new Set<string>();
    return contexts.map((value) => {
      if (value.unavailable) return value;
      if (
        !channels.has(value.channelId) &&
        channels.size >= Math.min(32, options.maxChannels ?? 32)
      )
        return unavailable(value.sessionId, value.runtimeInstanceId);
      channels.add(value.channelId);
      return value;
    });
  }
  const discovery = (() => {
    if (now() < nextPoll) return cached.map((value) => ({ ...value }));
    const started = now();
    nextPoll = started + Math.max(1_000, options.pollMs ?? 10_000);
    const grouped = new Map<
      string,
      ReturnType<typeof loadLiveHarnessSessions>
    >();
    for (const row of loadLiveHarnessSessions(
      options.sessionsDir ?? defaultHarnessSessionsDir(home),
      isPidAlive,
    ))
      grouped.set(row.sessionId, [...(grouped.get(row.sessionId) ?? []), row]);
    const result = new Map<string, SessionNetworkContext>();
    let reads = 0;
    for (const [sid, rows] of grouped) {
      // Once a real owner is observed, its inspection supersedes launch intent.
      registered.delete(sid);
      let value = unavailable(sid);
      let matchedOwner = false;
      if (
        rows.length === 1 &&
        (owners.get(sid)?.size ?? 0) <= 1 &&
        reads < (options.maxProcessReads ?? 32) &&
        now() - started <= (options.scanBudgetMs ?? 500)
      ) {
        reads++;
        try {
          const row = rows[0];
          const details = processDetails(readProcess(row.pid));
          const owner = [...(owners.get(sid) ?? [])].find(
            (owner) => owner.pid === row.pid && owner.birth === details.birth,
          );
          // A different actual process is a migration even on the same proxy.
          // Retire the old alias so returning to a former PID cannot revive it.
          if (!owner) owners.delete(sid);
          matchedOwner = !!owner;
          value = context(
            sid,
            owner?.runtimeInstanceId ??
              id(`process:${row.pid}:${details.birth}`),
            details.env,
            { cwd: row.cwd, settingsArgs: commandSettings(details.command) },
          );
        } catch {
          /* Inspection failure invalidates the previous lease. */
        }
      }
      if (rows.length > 1) owners.delete(sid);
      const recipe = prepared.get(sid);
      if (
        recipe &&
        (!matchedOwner || value.unavailable ||
          value.runtimeInstanceId !== recipe.runtimeInstanceId ||
          value.channelId !== recipe.channelId)
      )
        prepared.delete(sid);
      provenance.set(sid, "live");
      known.set(sid, value);
      result.set(sid, value);
    }
    for (const [sid, value] of registered)
      if (!result.has(sid))
        result.set(
          sid,
          (owners.get(sid)?.size ?? 0) > 1 ? unavailable(sid) : value,
        );
    // An owned child exiting does not erase its verified launch recipe, even
    // for direct access. This is controller provenance, never a live PID claim.
    for (const [sid, value] of prepared) {
      if (result.has(sid)) continue;
      result.set(sid, value);
      known.set(sid, value);
      provenance.set(sid, "prepared");
    }
    for (const [sid, launch] of Object.entries(
      loadProviderLaunches(
        options.providerStorePath ??
          join(bridgeStateDir(home), "cc-provider-launch.json"),
      ),
    )) {
      if (result.has(sid)) continue;
      const previous = known.get(sid);
      // A failed live inspection cannot be resurrected from older launch data.
      if (previous?.unavailable) {
        result.set(sid, previous);
        continue;
      }
      const explicitProxy = proxyKeys.some((key) => launch.env[key]?.trim());
      const value = context(
        sid,
        previous?.runtimeInstanceId ?? id(`stored:${sid}`),
        launch.env,
        { settingsPath: launch.settingsPath },
      );
      const historical = explicitProxy && value.proxyUrl
        ? value
        : unavailable(sid, value.runtimeInstanceId);
      provenance.set(
        sid,
        !explicitProxy && !value.unavailable ? "stored_missing_proxy" : "stored",
      );
      known.set(sid, historical);
      result.set(sid, historical);
    }
    for (const [sid, value] of known)
      if (!result.has(sid))
        result.set(
          sid,
          value.proxyUrl || value.unavailable
            ? value
            : unavailable(sid, value.runtimeInstanceId),
        );
    cached = limit([...result.values()]);
    return cached.map((value) => ({ ...value }));
  }) as SessionNetworkDiscovery;
  discovery.canPrepare = (sid) => {
    if (!sid) return false;
    const current = discovery().find((value) => value.sessionId === sid);
    return !current || provenance.get(sid) === "stored_missing_proxy";
  };
  discovery.prepare = (sid, env, config) => {
    if (!sid) throw new Error("invalid_session_network_identity");
    const current = discovery().find((value) => value.sessionId === sid);
    if (current && provenance.get(sid) !== "stored_missing_proxy")
      return { ...current };
    const runtime = randomUUID();
    const value = config?.cwd && isAbsolute(config.cwd)
      ? context(sid, runtime, env, config)
      : unavailable(sid, runtime);
    provenance.set(sid, "prepared");
    known.set(sid, value);
    cached = limit([
      ...cached.filter((entry) => entry.sessionId !== sid),
      value,
    ]);
    const admitted = cached.find((entry) => entry.sessionId === sid)!;
    // A capacity rejection is evidence, not a dormant recipe which could win
    // a higher priority on the next poll and displace an existing route.
    known.set(sid, admitted);
    if (!admitted.unavailable) prepared.set(sid, admitted);
    return { ...admitted };
  };
  discovery.register = (sid, runtime, env, config) => {
    if (!sid || !runtime) throw new Error("invalid_session_network_identity");
    const value = context(sid, runtime, env, config);
    provenance.set(sid, "registered");
    cached = limit([
      ...cached.filter((entry) => entry.sessionId !== sid),
      value,
    ]);
    const admitted = cached.find((entry) => entry.sessionId === sid)!;
    registered.set(sid, admitted);
    known.set(sid, admitted);
    // Actual managed launch recipes also cover brand-new sessions which have
    // never passed through prepare or a catalog snapshot.
    if (admitted.unavailable) prepared.delete(sid);
    else prepared.set(sid, admitted);
    return { ...admitted };
  };
  discovery.recordOwner = (sid, runtime, pid) => {
    const route = registered.get(sid) ?? known.get(sid);
    if (!route || route.unavailable || route.runtimeInstanceId !== runtime)
      return undefined;
    const failedOwner = () => {
      if (!prepared.has(sid)) return;
      prepared.delete(sid);
      registered.delete(sid);
      provenance.set(sid, "live");
      const value = unavailable(sid, runtime);
      known.set(sid, value);
      cached = cached.map((entry) => entry.sessionId === sid ? value : entry);
      nextPoll = -Infinity;
    };
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      failedOwner();
      return undefined;
    }
    let birth: string;
    try {
      birth = processHeader(readProcess(pid)).birth;
    } catch {
      failedOwner();
      return undefined;
    }
    const entries = owners.get(sid) ?? new Set<Owner>();
    const owner = { sessionId: sid, runtimeInstanceId: runtime, pid, birth };
    entries.add(owner);
    owners.set(sid, entries);
    if (entries.size > 1) {
      prepared.delete(sid);
      provenance.set(sid, "live");
      const value = unavailable(sid, runtime);
      known.set(sid, value);
      cached = cached.map((entry) => (entry.sessionId === sid ? value : entry));
    }
    nextPoll = -Infinity;
    return () => {
      const current = owners.get(owner.sessionId);
      if (!current?.delete(owner)) return;
      if (!current.size) {
        owners.delete(owner.sessionId);
        if (
          registered.get(owner.sessionId)?.runtimeInstanceId ===
          owner.runtimeInstanceId
        )
          registered.delete(owner.sessionId);
      }
      nextPoll = -Infinity;
    };
  };
  discovery.routeFor = (sid) =>
    discovery().find((value) => value.sessionId === sid);
  discovery.rekey = (oldId, newId) => {
    const previous = registered.get(oldId) ?? known.get(oldId);
    if (!previous || !newId) return undefined;
    const value = { ...previous, sessionId: newId };
    const previousOwners = owners.get(oldId);
    if (previousOwners) {
      const nextOwners = owners.get(newId) ?? new Set<Owner>();
      for (const owner of previousOwners) {
        owner.sessionId = newId;
        nextOwners.add(owner);
      }
      owners.delete(oldId);
      owners.set(newId, nextOwners);
    }
    const recipe = prepared.get(oldId);
    if (recipe) {
      prepared.delete(oldId);
      prepared.set(newId, { ...recipe, sessionId: newId });
    }
    const evidence = provenance.get(oldId);
    provenance.delete(oldId);
    if (evidence) provenance.set(newId, evidence);
    registered.delete(oldId);
    known.delete(oldId);
    registered.set(newId, value);
    known.set(newId, value);
    cached = cached.filter(
      (entry) => entry.sessionId !== oldId && entry.sessionId !== newId,
    );
    cached = limit([value, ...cached]);
    return { ...value };
  };
  discovery.unregister = (sid) => {
    prepared.delete(sid);
    provenance.set(sid, "registered");
    registered.delete(sid);
    owners.delete(sid);
    const previous = known.get(sid);
    if (previous && !previous.proxyUrl)
      known.set(sid, unavailable(sid, previous.runtimeInstanceId));
    nextPoll = -Infinity;
  };
  return discovery;
}
