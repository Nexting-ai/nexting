import path from "node:path";
import {
  ManagedPtyError,
  validateBoardHandle,
  validateBoardScopeId,
  type BoardAccessProfile,
} from "@nexting/managed-pty";
import {
  defaultManagedPtyDir,
  isProcessAlive,
  readDescriptor,
  resolveEndpointPaths,
} from "../endpoint.js";

export type AgentAuthMode = "scoped_member" | "root";

export interface AgentEnvConfig {
  readonly authMode: AgentAuthMode;
  readonly scopedToken?: string;
  readonly ptyId?: string;
  readonly workspaceId?: string;
  readonly memberHandle?: string;
  readonly accessProfile?: BoardAccessProfile;
  readonly dir: string;
  readonly socketPathOverride?: string;
}

export interface ResolvedDaemonAuth {
  readonly authMode: AgentAuthMode;
  readonly socketPath: string;
  readonly scopedToken?: string;
  readonly rootToken?: string;
}

const VALID_ACCESS_PROFILES = new Set<string>(["read_only", "workspace_write", "full"]);

function trimNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveAgentEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { dir?: string; socketPath?: string },
): AgentEnvConfig {
  const scopedToken = trimNonEmpty(env.NEXTING_MEMBER_TOKEN);
  const ptyId = trimNonEmpty(env.NEXTING_MANAGED_PTY_ID);
  const workspaceId = trimNonEmpty(env.NEXTING_WORKSPACE_ID);
  const memberHandle = trimNonEmpty(env.NEXTING_MEMBER_HANDLE);
  const rawAccess = trimNonEmpty(env.NEXTING_ACCESS_PROFILE);
  const accessProfile =
    rawAccess && VALID_ACCESS_PROFILES.has(rawAccess)
      ? (rawAccess as BoardAccessProfile)
      : undefined;

  const envDir = trimNonEmpty(env.NEXTING_MANAGED_PTY_DIR);
  const dir = overrides?.dir
    ? path.resolve(overrides.dir)
    : envDir
      ? path.resolve(envDir)
      : defaultManagedPtyDir();

  const socketPathOverride =
    trimNonEmpty(overrides?.socketPath) ?? trimNonEmpty(env.NEXTING_DAEMON_SOCKET);

  // Fail closed whenever any managed-member identity marker is present in env
  // (including an empty/whitespace NEXTING_MEMBER_TOKEN) so a member process
  // can NEVER silently fall back to reading the host root daemon descriptor.
  const hasMemberContext =
    (Object.hasOwn(env, "NEXTING_MEMBER_TOKEN") && env.NEXTING_MEMBER_TOKEN !== undefined) ||
    Boolean(ptyId || memberHandle || rawAccess);

  return {
    authMode: hasMemberContext ? "scoped_member" : "root",
    ...(scopedToken ? { scopedToken } : {}),
    ...(ptyId ? { ptyId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(memberHandle ? { memberHandle } : {}),
    ...(accessProfile ? { accessProfile } : {}),
    dir,
    ...(socketPathOverride ? { socketPathOverride } : {}),
  };
}

/**
 * Resolves daemon connection endpoint + authentication credential.
 *
 * SECURITY CONTRACT: When any managed member context is present (`authMode === "scoped_member"`),
 * this function NEVER reads `daemon.json` and NEVER falls back to the host root token.
 */
export function resolveDaemonAuth(config: AgentEnvConfig): ResolvedDaemonAuth {
  if (config.authMode === "scoped_member") {
    if (!config.scopedToken) {
      throw new ManagedPtyError(
        "missing_member_token",
        "NEXTING_MEMBER_TOKEN is required in a managed member environment (refusing root fallback)",
      );
    }
    const socketPath =
      config.socketPathOverride ?? resolveEndpointPaths(config.dir).socketPath;
    return {
      authMode: "scoped_member",
      socketPath,
      scopedToken: config.scopedToken,
    };
  }

  const paths = resolveEndpointPaths(config.dir);
  const desc = readDescriptor(paths.descriptorPath);
  if (!desc || !isProcessAlive(desc.pid)) {
    throw new ManagedPtyError(
      "daemon_not_running",
      `Managed PTY daemon is not running in ${paths.dir}`,
    );
  }
  return {
    authMode: "root",
    socketPath: config.socketPathOverride ?? desc.socketPath,
    rootToken: desc.token,
  };
}

export function resolveDefaultScope(
  config: AgentEnvConfig,
  explicitScope?: string,
): string {
  const explicit = trimNonEmpty(explicitScope);
  if (explicit) {
    return validateBoardScopeId(explicit);
  }
  if (config.workspaceId) {
    const candidate = config.workspaceId.startsWith("ws:")
      ? config.workspaceId
      : `ws:${config.workspaceId}`;
    return validateBoardScopeId(candidate);
  }
  return "global-main";
}

export function resolveWorkspaceIdForSpawn(
  config: AgentEnvConfig,
  explicitWorkspaceId?: string,
  explicitScope?: string,
): string | undefined {
  const ws = trimNonEmpty(explicitWorkspaceId);
  if (ws) return ws;
  if (config.workspaceId) return config.workspaceId;
  const scope = trimNonEmpty(explicitScope);
  if (scope && scope.startsWith("ws:") && scope.length > 3) {
    return scope.slice(3);
  }
  return undefined;
}

export function resolveDefaultHandle(
  config: AgentEnvConfig,
  explicitHandle?: string,
  serverActorHandle?: string,
): string {
  const candidate =
    trimNonEmpty(explicitHandle) ??
    (config.authMode === "scoped_member"
      ? (trimNonEmpty(serverActorHandle) ?? trimNonEmpty(config.memberHandle))
      : (trimNonEmpty(config.memberHandle) ?? trimNonEmpty(serverActorHandle))) ??
    (config.authMode === "root"
      ? "coordinator"
      : config.ptyId
        ? `pty-${config.ptyId.replace(/^pty_/, "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 16) || "member"}`
        : "member");
  return validateBoardHandle(candidate, { allowBroadcast: false });
}
