import {
  CODEX_REASONING_EFFORTS,
  isManagedAccessProfile,
  ManagedPtyError,
  type LaunchPermissionMode,
  type ManagedAccessProfile,
  type ReasoningEffort,
  type LaunchSessionMode,
  type ManagedAgentEngine,
  type PromptAttachmentStyle,
  type PtyMetadata,
} from "./protocol.js";

export const MANAGED_AGENT_ENGINES: readonly ManagedAgentEngine[] = [
  "claude",
  "codex",
  "pi",
  "kimi",
  "opencode",
  "gemini",
  "shell",
] as const;

export type ManagedCliEngine = Exclude<ManagedAgentEngine, "shell">;

export const MANAGED_CLI_ENGINES: readonly ManagedCliEngine[] = Object.freeze(
  MANAGED_AGENT_ENGINES.filter((engine): engine is ManagedCliEngine => engine !== "shell"),
);

export type ManagedEngineResumeSpec =
  | {
      readonly kind: "subcommand";
      readonly keyword: string;
      readonly idPattern?: RegExp;
      readonly normalizeLowercase?: boolean;
    }
  | {
      readonly kind: "flag";
      readonly flag: string;
      readonly acceptedFlags: readonly string[];
    };

export interface ManagedEngineProfile {
  readonly command: string;
  readonly binaryAliases: readonly string[];
  readonly resume: ManagedEngineResumeSpec;
  readonly nonInteractiveSubcommands?: readonly string[];
  readonly nonInteractiveFlags?: readonly string[];
}

export const DEFAULT_NON_INTERACTIVE_CLI_FLAGS: readonly string[] = Object.freeze([
  "--print",
  "-h",
  "--help",
  "-v",
  "--version",
  "--non-interactive",
  "--headless",
]);

export const DEFAULT_NON_INTERACTIVE_CLI_SUBCOMMANDS: readonly string[] = Object.freeze([
  "exec",
  "mcp",
  "login",
  "logout",
  "auth",
  "config",
  "completion",
  "help",
  "version",
  "update",
  "upgrade",
  "doctor",
  "status",
]);

const CODEX_SESSION_UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export const MANAGED_ENGINE_PROFILES: Readonly<Record<ManagedCliEngine, ManagedEngineProfile>> =
  Object.freeze({
    claude: Object.freeze({
      command: "claude",
      nonInteractiveFlags: Object.freeze(["-p"]),
      binaryAliases: Object.freeze(["claude", "claude-code"]),
      resume: Object.freeze({
        kind: "flag" as const,
        flag: "--resume",
        acceptedFlags: Object.freeze(["--resume", "--session-id"]),
      }),
    }),
    codex: Object.freeze({
      command: "codex",
      nonInteractiveSubcommands: Object.freeze(["app-server"]),
      binaryAliases: Object.freeze(["codex"]),
      resume: Object.freeze({
        kind: "subcommand" as const,
        keyword: "resume",
        idPattern: CODEX_SESSION_UUID_RE,
        normalizeLowercase: true,
      }),
    }),
    pi: Object.freeze({
      command: "pi",
      nonInteractiveFlags: Object.freeze(["-p"]),
      binaryAliases: Object.freeze(["pi", "pi-coding-agent"]),
      resume: Object.freeze({
        kind: "flag" as const,
        flag: "--session",
        acceptedFlags: Object.freeze(["--session", "--session-id"]),
      }),
    }),
    kimi: Object.freeze({
      command: "kimi",
      nonInteractiveFlags: Object.freeze(["-p"]),
      binaryAliases: Object.freeze(["kimi", "kimi-cli"]),
      resume: Object.freeze({
        kind: "flag" as const,
        flag: "--session",
        acceptedFlags: Object.freeze(["--session"]),
      }),
    }),
    opencode: Object.freeze({
      command: "opencode",
      nonInteractiveFlags: Object.freeze(["-p"]),
      binaryAliases: Object.freeze(["opencode"]),
      resume: Object.freeze({
        kind: "flag" as const,
        flag: "--session",
        acceptedFlags: Object.freeze(["--session", "-s"]),
      }),
      nonInteractiveSubcommands: Object.freeze(["run"]),
    }),
    gemini: Object.freeze({
      command: "gemini",
      binaryAliases: Object.freeze(["gemini", "gemini-cli"]),
      resume: Object.freeze({
        kind: "flag" as const,
        flag: "--resume",
        acceptedFlags: Object.freeze(["--resume"]),
      }),
      nonInteractiveFlags: Object.freeze(["-p", "--prompt"]),
    }),
  });

const MANAGED_AGENT_ENGINE_SET = new Set<string>(MANAGED_AGENT_ENGINES);
const MANAGED_CLI_ENGINE_SET = new Set<string>(MANAGED_CLI_ENGINES);

const BINARY_ALIAS_TO_ENGINE: ReadonlyMap<string, ManagedCliEngine> = (() => {
  const map = new Map<string, ManagedCliEngine>();
  for (const engine of MANAGED_CLI_ENGINES) {
    const profile = MANAGED_ENGINE_PROFILES[engine];
    for (const alias of profile.binaryAliases) {
      map.set(alias.toLowerCase(), engine);
    }
  }
  return map;
})();

const VALUE_TAKING_CLI_FLAGS: ReadonlySet<string> = new Set([
  "--model",
  "-m",
  "--cwd",
  "-C",
  "--sandbox",
  "--approval-mode",
  "--permission-mode",
  "--ask-for-approval",
  "-a",
  "-c",
  "--resume",
  "--session",
  "--session-id",
  "-s",
]);

interface CompiledNonInteractiveRules {
  readonly flags: ReadonlySet<string>;
  readonly subcommands: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
}

const NON_INTERACTIVE_RULES_BY_ENGINE: Readonly<
  Record<ManagedCliEngine, CompiledNonInteractiveRules>
> = (() => {
  const compiled = {} as Record<ManagedCliEngine, CompiledNonInteractiveRules>;
  for (const engine of MANAGED_CLI_ENGINES) {
    const profile = MANAGED_ENGINE_PROFILES[engine];
    const flags = new Set<string>(DEFAULT_NON_INTERACTIVE_CLI_FLAGS);
    if (profile.nonInteractiveFlags) {
      for (const flag of profile.nonInteractiveFlags) {
        flags.add(flag);
      }
    }
    const subcommands = new Set<string>(DEFAULT_NON_INTERACTIVE_CLI_SUBCOMMANDS);
    if (profile.nonInteractiveSubcommands) {
      for (const subcommand of profile.nonInteractiveSubcommands) {
        subcommands.add(subcommand.toLowerCase());
      }
    }
    const valueFlags = new Set<string>(VALUE_TAKING_CLI_FLAGS);
    if (engine === "codex") {
      // -p names a profile in Codex. Skip the value before classifying its subcommand.
      valueFlags.add("-p");
      valueFlags.add("--profile");
      valueFlags.add("--config");
    }
    if (profile.resume.kind === "flag") {
      for (const flag of profile.resume.acceptedFlags) {
        valueFlags.add(flag);
      }
    }
    compiled[engine] = { flags, subcommands, valueFlags };
  }
  return compiled;
})();

const BINARY_EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat)$/i;
const BINARY_VERSION_SUFFIX_RE = /^@[a-z0-9][a-z0-9._+-]*$/i;

const AGENT_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const AGENT_SERVICE_TIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const NUL_CR_LF_RE = /[\0\r\n]/;

export function isManagedAgentEngine(value: unknown): value is ManagedAgentEngine {
  return typeof value === "string" && MANAGED_AGENT_ENGINE_SET.has(value);
}

export function isManagedCliEngine(value: unknown): value is ManagedCliEngine {
  return typeof value === "string" && MANAGED_CLI_ENGINE_SET.has(value);
}

export function resolveManagedCliEngineByBinary(rawCommand: string): ManagedCliEngine | null {
  if (typeof rawCommand !== "string") return null;
  let cleaned = rawCommand.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return null;

  const normalized = cleaned.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return null;

  const lastSlash = normalized.lastIndexOf("/");
  let base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).toLowerCase();
  if (!base) return null;

  base = base.replace(BINARY_EXECUTABLE_SUFFIX_RE, "");
  const atIdx = base.indexOf("@");
  if (atIdx > 0 && BINARY_VERSION_SUFFIX_RE.test(base.slice(atIdx))) {
    base = base.slice(0, atIdx);
  }
  base = base.replace(BINARY_EXECUTABLE_SUFFIX_RE, "");

  return BINARY_ALIAS_TO_ENGINE.get(base) ?? null;
}

export function isNonInteractiveCliArgv(
  engine: ManagedCliEngine,
  argv: readonly string[],
): boolean {
  if (!isManagedCliEngine(engine) || !Array.isArray(argv) || argv.length <= 1) {
    return false;
  }

  const rules = NON_INTERACTIVE_RULES_BY_ENGINE[engine];
  let afterDoubleDash = false;
  let seenPositional = false;

  for (let i = 1; i < argv.length; i++) {
    const raw = argv[i];
    if (typeof raw !== "string") continue;
    const token = raw.trim();
    if (!token) continue;

    if (!afterDoubleDash) {
      if (token === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (token.startsWith("-")) {
        if (rules.flags.has(token)) {
          return true;
        }
        const eqIdx = token.indexOf("=");
        if (eqIdx > 0) {
          const flagName = token.slice(0, eqIdx);
          if (flagName.startsWith("--") && rules.flags.has(flagName)) {
            return true;
          }
          continue;
        }
        if (rules.valueFlags.has(token)) {
          const nextRaw = argv[i + 1];
          if (typeof nextRaw === "string") {
            const nextToken = nextRaw.trim();
            if (nextToken && !nextToken.startsWith("-")) {
              i += 1;
            }
          }
        }
        continue;
      }
    }

    if (!seenPositional) {
      seenPositional = true;
      if (!afterDoubleDash && rules.subcommands.has(token.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}

export function validateAgentModel(model: string): string {
  if (typeof model !== "string") {
    throw new ManagedPtyError("invalid_model", "Model must be a non-empty string");
  }
  if (CONTROL_CHAR_RE.test(model)) {
    throw new ManagedPtyError("invalid_model", "Model must not contain control characters");
  }
  const trimmed = model.trim();
  if (!AGENT_MODEL_RE.test(trimmed)) {
    throw new ManagedPtyError(
      "invalid_model",
      "Model must match /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/",
    );
  }
  return trimmed;
}

export function validateServiceTier(serviceTier: string): string {
  if (typeof serviceTier !== "string") {
    throw new ManagedPtyError("invalid_service_tier", "Service tier must be a non-empty string");
  }
  if (CONTROL_CHAR_RE.test(serviceTier)) {
    throw new ManagedPtyError(
      "invalid_service_tier",
      "Service tier must not contain control characters",
    );
  }
  const trimmed = serviceTier.trim();
  if (!AGENT_SERVICE_TIER_RE.test(trimmed)) {
    throw new ManagedPtyError(
      "invalid_service_tier",
      "Service tier must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/",
    );
  }
  return trimmed;
}

export function validateNativeSessionId(id: string): string {
  if (typeof id !== "string") {
    throw new ManagedPtyError("invalid_session_id", "Session ID must be a non-empty string");
  }
  if (CONTROL_CHAR_RE.test(id)) {
    throw new ManagedPtyError(
      "invalid_session_id",
      "Session ID must not contain NUL or control characters",
    );
  }
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new ManagedPtyError(
      "invalid_session_id",
      "Session ID must be a non-empty string of at most 256 characters",
    );
  }
  if (trimmed.startsWith("-")) {
    throw new ManagedPtyError("invalid_session_id", "Session ID must not start with '-'");
  }
  return trimmed;
}

export function validateLaunchCwd(cwd: string): string {
  if (typeof cwd !== "string") {
    throw new ManagedPtyError("invalid_cwd", "Working directory must be a non-empty string");
  }
  if (NUL_CR_LF_RE.test(cwd)) {
    throw new ManagedPtyError(
      "invalid_cwd",
      "Working directory must not contain NUL, CR, or LF characters",
    );
  }
  const trimmed = cwd.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new ManagedPtyError(
      "invalid_cwd",
      "Working directory must be a non-empty string of at most 2048 characters",
    );
  }
  return trimmed;
}

export function validateCommandOverride(cmd: string): string {
  if (typeof cmd !== "string") {
    throw new ManagedPtyError("invalid_command", "Command override must be a non-empty string");
  }
  if (NUL_CR_LF_RE.test(cmd)) {
    throw new ManagedPtyError(
      "invalid_command",
      "Command override must not contain NUL, CR, or LF characters",
    );
  }
  const trimmed = cmd.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    throw new ManagedPtyError(
      "invalid_command",
      "Command override must be a non-empty string of at most 512 characters",
    );
  }
  return trimmed;
}

export function resolveDefaultShell(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const effectivePlatform = platform ?? process.platform;
  const effectiveEnv = env ?? process.env;
  if (effectivePlatform === "win32") {
    const comspec = (effectiveEnv.COMSPEC || effectiveEnv.ComSpec)?.trim();
    return { command: comspec || "powershell.exe", args: [] };
  }
  const shell = effectiveEnv.SHELL?.trim();
  return { command: shell || "/bin/zsh", args: ["-l"] };
}

export function getEngineAttachmentStyle(engine?: string): PromptAttachmentStyle {
  return engine?.trim().toLowerCase() === "gemini" ? "at" : "bracketed";
}

export interface ResolveAgentLaunchSpecOptions {
  engine: ManagedAgentEngine;
  cwd: string;
  mode?: LaunchSessionMode;
  nativeSessionId?: string;
  model?: string;
  permissionMode?: LaunchPermissionMode;
  accessProfile?: ManagedAccessProfile;
  reasoningEffort?: ReasoningEffort;
  serviceTier?: string;
  commandOverride?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  metadata?: Pick<
    PtyMetadata,
    | "label"
    | "displayTitle"
    | "conversationId"
    | "workspaceName"
    | "workspaceRoot"
    | "sidebarOrder"
    | "workspaceId"
    | "matterId"
  >;
}

export interface AgentLaunchSpec {
  engine: ManagedAgentEngine;
  command: string;
  args: string[];
  cwd: string;
  attachmentStyle: PromptAttachmentStyle;
  metadata: Pick<
    PtyMetadata,
    | "engine"
    | "nativeSessionId"
    | "label"
    | "displayTitle"
    | "conversationId"
    | "workspaceName"
    | "workspaceRoot"
    | "sidebarOrder"
    | "workspaceId"
    | "matterId"
  >;
}

export function resolveAgentLaunchSpec(opts: ResolveAgentLaunchSpecOptions): AgentLaunchSpec {
  if (!isManagedAgentEngine(opts.engine)) {
    throw new ManagedPtyError("invalid_engine", `Unsupported agent engine: ${String(opts.engine)}`);
  }

  const mode: LaunchSessionMode = opts.mode ?? "new";
  if (mode !== "new" && mode !== "resume") {
    throw new ManagedPtyError("invalid_mode", `Unsupported launch mode: ${String(mode)}`);
  }

  if (
    opts.permissionMode !== undefined &&
    opts.permissionMode !== "default" &&
    opts.permissionMode !== "read-only" &&
    opts.permissionMode !== "bypass"
  ) {
    throw new ManagedPtyError(
      "invalid_permission_mode",
      `Unsupported permission mode: ${String(opts.permissionMode)}`,
    );
  }

  if (opts.accessProfile !== undefined && !isManagedAccessProfile(opts.accessProfile)) {
    throw new ManagedPtyError(
      "invalid_access_profile",
      `Unsupported access profile: ${String(opts.accessProfile)}`,
    );
  }

  if (opts.accessProfile === "read_only" && opts.permissionMode === "bypass") {
    throw new ManagedPtyError(
      "access_profile_escalation_denied",
      "Cannot launch with permissionMode 'bypass' under read_only access profile",
    );
  }

  const effectivePermissionMode: LaunchPermissionMode | undefined =
    opts.accessProfile === "read_only" ? "read-only" : opts.permissionMode;

  if (effectivePermissionMode === "read-only" && opts.engine !== "codex") {
    throw new ManagedPtyError("unsupported_permission");
  }
  if (
    opts.reasoningEffort !== undefined &&
    !CODEX_REASONING_EFFORTS.includes(opts.reasoningEffort)
  ) {
    throw new ManagedPtyError("invalid_reasoning_effort");
  }

  if (opts.engine === "shell" && mode === "resume") {
    throw new ManagedPtyError(
      "resume_unsupported",
      "Resume mode is not supported for the shell engine",
    );
  }

  const cwd = validateLaunchCwd(opts.cwd);
  const commandOverride =
    opts.commandOverride !== undefined ? validateCommandOverride(opts.commandOverride) : undefined;
  const model = opts.model !== undefined ? validateAgentModel(opts.model) : undefined;
  const serviceTier =
    opts.serviceTier !== undefined ? validateServiceTier(opts.serviceTier) : undefined;

  let sessionId: string | undefined;
  if (mode === "resume") {
    if (opts.nativeSessionId === undefined) {
      throw new ManagedPtyError(
        "invalid_session_id",
        "nativeSessionId is required when mode is 'resume'",
      );
    }
    sessionId = validateNativeSessionId(opts.nativeSessionId);
  } else if (opts.nativeSessionId !== undefined) {
    sessionId = validateNativeSessionId(opts.nativeSessionId);
  }

  const attachmentStyle = getEngineAttachmentStyle(opts.engine);
  let command: string;
  const args: string[] = [];

  if (opts.engine === "shell") {
    if (commandOverride) {
      command = commandOverride;
    } else {
      const defaultShell = resolveDefaultShell(opts.platform, opts.env);
      command = defaultShell.command;
      args.push(...defaultShell.args);
    }
  } else {
    const profile = MANAGED_ENGINE_PROFILES[opts.engine];
    command = commandOverride ?? profile.command;
    if (mode === "resume") {
      args.push(
        profile.resume.kind === "subcommand" ? profile.resume.keyword : profile.resume.flag,
        sessionId!,
      );
    }

    switch (opts.engine) {
      case "claude": {
        if (mode !== "resume" && sessionId) {
          args.push("--session-id", sessionId);
        }
        if (model) {
          args.push("--model", model);
        }
        if (effectivePermissionMode === "bypass") {
          args.push("--dangerously-skip-permissions");
        } else if (effectivePermissionMode === "default") {
          args.push("--permission-mode", "default");
        }
        break;
      }

      case "codex": {
        if (model) {
          args.push("--model", model);
        }
        if (opts.reasoningEffort) {
          args.push("-c", `model_reasoning_effort="${opts.reasoningEffort}"`);
        }
        // Omitting an explicit Standard would pick up a faster config.toml tier.
        if (serviceTier) {
          args.push("-c", `service_tier="${serviceTier}"`);
        }
        if (effectivePermissionMode === "read-only") {
          args.push("--sandbox", "read-only");
        } else if (effectivePermissionMode === "bypass") {
          args.push("--ask-for-approval", "never", "--sandbox", "danger-full-access");
        } else if (effectivePermissionMode === "default") {
          args.push("--ask-for-approval", "on-request", "--sandbox", "workspace-write");
        }
        break;
      }

      case "pi": {
        if (mode !== "resume" && sessionId) {
          args.push("--session-id", sessionId);
        }
        if (model) {
          args.push("--model", model);
        }
        break;
      }

      case "kimi": {
        if (model) {
          args.push("--model", model);
        }
        if (mode === "new" && effectivePermissionMode === "bypass") {
          args.push("--auto");
        }
        break;
      }

      case "opencode": {
        if (effectivePermissionMode === "bypass") {
          args.push("--auto");
        }
        break;
      }

      case "gemini": {
        if (model) {
          args.push("--model", model);
        }
        if (effectivePermissionMode === "bypass") {
          args.push("--approval-mode", "yolo");
        } else if (effectivePermissionMode === "default") {
          args.push("--approval-mode", "default");
        }
        break;
      }
    }
  }

  return {
    engine: opts.engine,
    command,
    args,
    cwd,
    attachmentStyle,
    metadata: {
      engine: opts.engine,
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      ...(opts.metadata?.label ? { label: opts.metadata.label } : {}),
      ...(opts.metadata?.displayTitle ? { displayTitle: opts.metadata.displayTitle } : {}),
      ...(opts.metadata?.conversationId ? { conversationId: opts.metadata.conversationId } : {}),
      ...(opts.metadata?.workspaceName ? { workspaceName: opts.metadata.workspaceName } : {}),
      ...(opts.metadata?.workspaceRoot ? { workspaceRoot: opts.metadata.workspaceRoot } : {}),
      ...(typeof opts.metadata?.sidebarOrder === "number" &&
      Number.isSafeInteger(opts.metadata.sidebarOrder) &&
      opts.metadata.sidebarOrder >= 0
        ? { sidebarOrder: opts.metadata.sidebarOrder }
        : {}),
      ...(opts.metadata?.workspaceId ? { workspaceId: opts.metadata.workspaceId } : {}),
      ...(opts.metadata?.matterId ? { matterId: opts.metadata.matterId } : {}),
    },
  };
}
