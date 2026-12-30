import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AGENT_BOARD_LIMITS,
  isManagedAgentEngine,
  ManagedPtyError,
  type BoardAccessProfile,
  type BoardEvent,
  type BoardEventKind,
  type BoardListScopesResult,
  type BoardPostResult,
  type BoardReadResult,
  type BoardReadSessionResult,
  type BoardResolveResult,
  type BoardResolveStateFilter,
  type BoardStatusResult,
  type BoardWaitResult,
  type BoardWakePromptKind,
  type BoardWakeSessionResult,
  type ManagedAgentEngine,
} from "@nexting/managed-pty";
import {
  assertSkillInstallTarget,
  inspectSkillInstall,
  installSkill,
  uninstallSkill,
  type SkillInspectResult,
  type SkillInstallResult,
  type SkillInstallTarget,
  type SkillUninstallResult,
} from "../skill-installer.js";
import {
  resolveDefaultHandle,
  resolveDefaultScope,
  resolveWorkspaceIdForSpawn,
  type AgentEnvConfig,
} from "./env.js";
import {
  withAgentRpcClient,
  type AgentRpcClient,
  type CleanupWorkspaceResult,
  type ExtendedPtySummary,
  type ExtendedStopPtyResult,
  type GetOwnershipTreeResult,
  type PtyOwnershipInput,
  type WorkspaceIsolationMode,
  type WorkspaceIsolationRequest,
  type WorkspaceIsolationState,
} from "./rpc-client.js";

const POSTABLE_EVENT_KINDS = new Set<string>(["brief", "msg", "done", "blocked"]);
const VALID_ISOLATION_MODES = new Set<string>(["inherit", "share", "branch"]);
const VALID_ACCESS_PROFILES = new Set<string>(["read_only", "workspace_write", "full"]);

export interface SpawnActionInput {
  engine: string;
  cwd: string;
  handle?: string;
  isolation?: WorkspaceIsolationMode;
  baseRef?: string;
  branch?: string;
  access?: BoardAccessProfile;
  canSpawnHelpers?: boolean;
  brief?: string;
  scope?: string;
  workspaceId?: string;
  model?: string;
  command?: string;
  args?: string[];
}

export interface SpawnActionResult {
  pty: ExtendedPtySummary;
  created: boolean;
  reused: boolean;
  workspaceIsolation?: WorkspaceIsolationState;
  briefEvent?: BoardEvent;
  scopeId?: string;
}

export interface PostActionInput {
  to: string[];
  summary: string;
  kind?: "brief" | "msg" | "done" | "blocked";
  body?: string;
  bodyFile?: string;
  refs?: string[];
  idempotencyKey?: string;
  scope?: string;
  handle?: string;
}

export interface ReadActionInput {
  since?: number;
  seqs?: number[];
  includeArtifacts?: boolean;
  limit?: number;
  scope?: string;
}

export interface WaitActionInput {
  since: number;
  mentionsOnly?: boolean;
  timeoutMs?: number;
  scope?: string;
  handle?: string;
}

export interface StatusActionInput {
  scope?: string;
  includeHistory?: boolean;
}

export interface ResolveActionInput {
  title: string;
  engine?: string;
  state?: BoardResolveStateFilter;
  includeHistory?: boolean;
  scope?: string;
}

export interface ReadSessionActionInput {
  title?: string;
  target?: string;
  engine?: string;
  state?: BoardResolveStateFilter;
  lines?: number;
  maxBytes?: number;
  scope?: string;
}

export interface WakeSessionActionInput {
  title?: string;
  target?: string;
  engine?: string;
  prompt?: string;
  kind?: BoardWakePromptKind;
  refs?: string[];
  idempotencyKey?: string;
  reuseIfRunning?: boolean;
  scope?: string;
}

export interface SendSessionActionInput extends Omit<WakeSessionActionInput, "prompt" | "reuseIfRunning"> {
  prompt: string;
}

export interface TreeActionInput {
  workspaceId?: string;
}

export interface ScopesActionInput {
  accountKey?: string;
}

export interface StopActionInput {
  target: string;
  cleanupWorkspace?: boolean;
  force?: boolean;
  signal?: string;
  scope?: string;
}

export interface CleanupActionInput {
  target: string;
  force?: boolean;
}

export interface SkillActionInput {
  action: "status" | "install" | "uninstall";
  target: string;
  dryRun?: boolean;
  force?: boolean;
  targetRoot?: string;
  homeDir?: string;
}

export type SkillActionResult =
  | SkillInspectResult
  | SkillInstallResult
  | SkillUninstallResult;

function assertValidEngine(engine: string): ManagedAgentEngine {
  if (!isManagedAgentEngine(engine)) {
    throw new ManagedPtyError(
      "invalid_engine",
      `Unsupported engine "${engine}". Expected one of: claude, codex, pi, kimi, opencode, gemini, shell`,
    );
  }
  return engine;
}

function assertValidIsolation(isolation?: string): WorkspaceIsolationMode | undefined {
  if (isolation === undefined) return undefined;
  if (!VALID_ISOLATION_MODES.has(isolation)) {
    throw new ManagedPtyError(
      "invalid_args",
      `Unsupported isolation "${isolation}". Expected one of: inherit, share, branch`,
    );
  }
  return isolation as WorkspaceIsolationMode;
}

function assertValidAccessProfile(access?: string): BoardAccessProfile | undefined {
  if (access === undefined) return undefined;
  if (!VALID_ACCESS_PROFILES.has(access)) {
    throw new ManagedPtyError(
      "invalid_args",
      `Unsupported access profile "${access}". Expected one of: read_only, workspace_write, full`,
    );
  }
  return access as BoardAccessProfile;
}

function deriveFallbackMemberHandle(summary: ExtendedPtySummary): string {
  const owned = summary.metadata.ownership?.handle;
  if (owned) return owned;
  const rawPrefix = (summary.metadata.engine ?? "pty").replace(/[^a-zA-Z0-9._-]/g, "");
  const prefix = rawPrefix && /^[a-zA-Z0-9]/.test(rawPrefix) ? rawPrefix.slice(0, 24) : "pty";
  const suffix = summary.ptyId
    .replace(/^pty_/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .slice(0, 16);
  return `${prefix}-${suffix || "member"}`;
}

function defaultShellCommand(): string {
  if (process.platform === "win32") {
    return process.env.COMSPEC?.trim() || "cmd.exe";
  }
  return process.env.SHELL?.trim() || "/bin/sh";
}

async function resolveTargetPtyId(
  client: AgentRpcClient,
  envConfig: AgentEnvConfig,
  target: string,
  explicitScope?: string,
): Promise<string> {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new ManagedPtyError("missing_args", "Target <ptyId-or-handle> is required");
  }
  if (trimmed.startsWith("pty_")) {
    return trimmed;
  }

  // 1. Check live PTY summaries for matching ownership handle or label.
  try {
    const sessions = await client.listPtys(true);
    const matching = sessions.filter(
      (s) =>
        s.metadata.ownership?.handle === trimmed ||
        s.metadata.label === trimmed,
    );
    const runningMatch = matching.find((s) => s.state === "running");
    if (runningMatch) return runningMatch.ptyId;
    if (matching[0]) return matching[0].ptyId;
  } catch {
    // Fall through to board status lookup if pty.list is restricted or unavailable.
  }

  // 2. Fallback to board roster handle -> binding.ptyId.
  try {
    const scopeId = resolveDefaultScope(envConfig, explicitScope);
    const status = await client.boardStatus({ scopeId });
    const member = status.members.find((m) => m.handle === trimmed);
    if (member?.binding.ptyId) {
      return member.binding.ptyId;
    }
  } catch {
    // Ignore and surface clear not-found error below.
  }

  throw new ManagedPtyError(
    "pty_not_found",
    `No managed PTY found matching "${trimmed}"`,
  );
}

export async function actionSpawn(
  envConfig: AgentEnvConfig,
  input: SpawnActionInput,
): Promise<SpawnActionResult> {
  const engine = assertValidEngine(input.engine);
  if (!input.cwd || !input.cwd.trim()) {
    throw new ManagedPtyError("missing_args", "--cwd <dir> is required for spawn");
  }
  const cwd = path.resolve(input.cwd);
  const isolation = assertValidIsolation(input.isolation);
  const access = assertValidAccessProfile(input.access);
  const handle = input.handle?.trim() || undefined;
  const baseRef = input.baseRef?.trim() || undefined;
  const branchName = input.branch?.trim() || undefined;
  const brief = input.brief?.trim() || undefined;
  const workspaceId = resolveWorkspaceIdForSpawn(envConfig, input.workspaceId, input.scope);
  let briefScopeId: string | undefined;
  if (brief) {
    // A worker token is scoped to one workspace. Never start the process and
    // then publish its task to global-main or another workspace.
    if (!workspaceId) {
      throw new ManagedPtyError("missing_args", "A brief requires a workspace ID or ws:<id> scope");
    }
    const workspaceScope = workspaceId.startsWith("ws:") ? workspaceId : `ws:${workspaceId}`;
    briefScopeId = resolveDefaultScope(envConfig, input.scope ?? workspaceScope);
    if (
      briefScopeId !== workspaceScope ||
      (envConfig.authMode === "scoped_member" && resolveDefaultScope(envConfig) !== workspaceScope)
    ) {
      throw new ManagedPtyError("board_access_denied", "Brief scope must match the worker workspace");
    }
  }

  const workspaceIsolation: WorkspaceIsolationRequest | undefined =
    isolation !== undefined || baseRef !== undefined || branchName !== undefined
      ? {
          mode: isolation ?? "inherit",
          ...(baseRef ? { baseRef } : {}),
          ...(branchName ? { branchName } : {}),
          ...(handle ? { label: handle } : {}),
        }
      : undefined;

  const ownership: PtyOwnershipInput | undefined =
    handle !== undefined ||
    access !== undefined ||
    input.canSpawnHelpers !== undefined ||
    workspaceId !== undefined
      ? {
          ...(handle ? { handle } : {}),
          ...(workspaceId ? { rootWorkspaceId: workspaceId } : {}),
          ...(access ? { accessProfile: access } : {}),
          ...(input.canSpawnHelpers !== undefined
            ? { canSpawnHelpers: input.canSpawnHelpers }
            : {}),
        }
      : undefined;

  return withAgentRpcClient(envConfig, async (client) => {
    let pty: ExtendedPtySummary;
    let created = true;
    let reused = false;
    let isolationState: WorkspaceIsolationState | undefined;

    if (engine === "shell") {
      const cmd = input.command?.trim() || defaultShellCommand();
      pty = await client.spawnPty({
        command: cmd,
        ...(input.args && input.args.length > 0 ? { args: input.args } : {}),
        cwd,
        ...(workspaceIsolation ? { workspaceIsolation } : {}),
        ...(ownership ? { ownership } : {}),
        metadata: {
          engine: "shell",
          ...(handle ? { label: handle } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        },
      });
      isolationState = pty.metadata.workspaceIsolation;
    } else {
      const res = await client.launchSession({
        engine,
        cwd,
        ...(input.model ? { model: input.model } : {}),
        ...(access === "read_only" ? { permissionMode: "read-only" } : {}),
        ...(input.command ? { commandOverride: input.command } : {}),
        ...(workspaceIsolation ? { workspaceIsolation } : {}),
        ...(ownership ? { ownership } : {}),
        metadata: {
          ...(handle ? { label: handle } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        },
      });
      pty = res.summary;
      created = res.created;
      reused = res.reused;
      isolationState = res.workspaceIsolation ?? res.summary.metadata.workspaceIsolation;
    }

    let briefEvent: BoardEvent | undefined;

    if (brief && briefScopeId) {
      const scopeId = briefScopeId;
      const explicitOrServerActorHandle =
        envConfig.authMode === "scoped_member"
          ? (client.helloAck?.actorHandle?.trim() || envConfig.memberHandle?.trim() || undefined)
          : resolveDefaultHandle(envConfig, undefined, client.helloAck?.actorHandle);
      const actorPtyId = envConfig.ptyId ?? client.helloAck?.actorPtyId;
      const targetHandle = handle ?? deriveFallbackMemberHandle(pty);

      // Register non-shell agent workers on the board so delivery & status match `targetHandle`.
      // Shell PTYs are projected automatically by the daemon and are intentionally blocked from
      // interactive board doorbell delivery to prevent shell command injection.
      if (engine !== "shell") {
        await client.boardRegisterMember({
          scopeId,
          handle: targetHandle,
          ...(explicitOrServerActorHandle ? { ownerHandle: explicitOrServerActorHandle } : {}),
          ...(access ? { accessProfile: access } : {}),
          binding: {
            transport: "managed_pty",
            engine,
            ptyId: pty.ptyId,
            ...(isolationState?.workspaceIsolationId
              ? { workspaceIsolationId: isolationState.workspaceIsolationId }
              : {}),
          },
          state: "idle_alive",
          ...(envConfig.authMode === "root" ? { scopeMeta: { projectRoot: pty.cwd } } : {}),
        });
      }

      const needsSplit = brief.length > AGENT_BOARD_LIMITS.maxSummaryLength;
      const summary = needsSplit
        ? `${brief.slice(0, AGENT_BOARD_LIMITS.maxSummaryLength - 3)}...`
        : brief;
      const posted = await client.boardPost({
        scopeId,
        author: {
          handle: explicitOrServerActorHandle ?? "",
          ...(actorPtyId ? { ptyId: actorPtyId } : {}),
        },
        to: [targetHandle],
        kind: "brief",
        summary,
        ...(needsSplit ? { body: brief } : {}),
      });
      briefEvent = posted.event;
    }

    return {
      pty,
      created,
      reused,
      ...(isolationState ? { workspaceIsolation: isolationState } : {}),
      ...(briefEvent ? { briefEvent, scopeId: briefScopeId } : {}),
    };
  });
}

export async function actionPost(
  envConfig: AgentEnvConfig,
  input: PostActionInput,
): Promise<BoardPostResult> {
  const summary = input.summary?.trim();
  if (!summary) {
    throw new ManagedPtyError("missing_args", "--summary <text> is required for post");
  }
  const kind = input.kind ?? "msg";
  if (!POSTABLE_EVENT_KINDS.has(kind)) {
    throw new ManagedPtyError(
      "invalid_args",
      `Invalid post kind "${kind}". Expected one of: brief, msg, done, blocked`,
    );
  }
  if (input.body !== undefined && input.bodyFile !== undefined) {
    throw new ManagedPtyError(
      "invalid_args",
      "Specify either --body or --body-file, not both",
    );
  }
  const body =
    input.bodyFile !== undefined
      ? readFileSync(path.resolve(input.bodyFile), "utf8")
      : input.body;
  const scopeId = resolveDefaultScope(envConfig, input.scope);

  return withAgentRpcClient(envConfig, async (client) => {
    const authorHandle =
      envConfig.authMode === "scoped_member" && !input.handle?.trim()
        ? (client.helloAck?.actorHandle?.trim() || envConfig.memberHandle?.trim() || "")
        : resolveDefaultHandle(envConfig, input.handle, client.helloAck?.actorHandle);
    const actorPtyId = envConfig.ptyId ?? client.helloAck?.actorPtyId;
    return client.boardPost({
      scopeId,
      author: {
        handle: authorHandle,
        ...(actorPtyId ? { ptyId: actorPtyId } : {}),
      },
      to: input.to,
      kind: kind as BoardEventKind,
      summary,
      ...(body !== undefined ? { body } : {}),
      ...(input.refs && input.refs.length > 0 ? { refs: input.refs } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
  });
}

export async function actionRead(
  envConfig: AgentEnvConfig,
  input: ReadActionInput,
): Promise<BoardReadResult> {
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardRead({
      scopeId,
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.seqs !== undefined ? { seqs: input.seqs } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.includeArtifacts !== undefined
        ? { includeArtifacts: input.includeArtifacts }
        : {}),
    }),
  );
}

export async function actionWait(
  envConfig: AgentEnvConfig,
  input: WaitActionInput,
): Promise<BoardWaitResult> {
  if (!Number.isSafeInteger(input.since) || input.since < 0) {
    throw new ManagedPtyError(
      "missing_args",
      "--since <seq> must be a non-negative integer (pass the highest #seq you have seen)",
    );
  }
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) => {
    const handle =
      envConfig.authMode === "scoped_member" && !input.handle?.trim()
        ? (client.helloAck?.actorHandle?.trim() || envConfig.memberHandle?.trim() || "")
        : resolveDefaultHandle(envConfig, input.handle, client.helloAck?.actorHandle);
    return client.boardWait({
      scopeId,
      since: input.since,
      handle,
      ...(input.mentionsOnly !== undefined ? { mentionsOnly: input.mentionsOnly } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
  });
}

export async function actionStatus(
  envConfig: AgentEnvConfig,
  input: StatusActionInput = {},
): Promise<BoardStatusResult> {
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardStatus({
      scopeId,
      ...(input.includeHistory !== undefined ? { includeHistory: input.includeHistory } : {}),
    }),
  );
}

export async function actionResolve(
  envConfig: AgentEnvConfig,
  input: ResolveActionInput,
): Promise<BoardResolveResult> {
  const title = input.title?.trim();
  if (!title) {
    throw new ManagedPtyError("missing_args", "--title <title> is required for resolve");
  }
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardResolve({
      scopeId,
      title,
      ...(input.engine ? { engine: input.engine } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(input.includeHistory !== undefined ? { includeHistory: input.includeHistory } : {}),
    }),
  );
}

export async function actionReadSession(
  envConfig: AgentEnvConfig,
  input: ReadSessionActionInput,
): Promise<BoardReadSessionResult> {
  const title = input.title?.trim();
  const target = input.target?.trim();
  if (!title && !target) {
    throw new ManagedPtyError(
      "missing_args",
      "--title <title> or --target <handle|ptyId> is required for session read",
    );
  }
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardReadSession({
      scopeId,
      ...(title ? { title } : {}),
      ...(target ? { target } : {}),
      ...(input.engine ? { engine: input.engine } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(input.lines !== undefined ? { lines: input.lines } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    }),
  );
}

export async function actionWake(
  envConfig: AgentEnvConfig,
  input: WakeSessionActionInput,
): Promise<BoardWakeSessionResult> {
  const title = input.title?.trim();
  const target = input.target?.trim();
  if (!title && !target) {
    throw new ManagedPtyError(
      "missing_args",
      "--title <title> or --target <handle|ptyId> is required for wake",
    );
  }
  if (input.kind !== undefined && input.kind !== "brief" && input.kind !== "msg") {
    throw new ManagedPtyError(
      "invalid_args",
      `Invalid kind "${String(input.kind)}". Expected one of: brief, msg`,
    );
  }
  if (input.prompt !== undefined && !input.prompt.trim()) {
    throw new ManagedPtyError("invalid_args", "--prompt must not be empty");
  }
  const scopeId = resolveDefaultScope(envConfig, input.scope);
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardWakeSession({
      scopeId,
      ...(title ? { title } : {}),
      ...(target ? { target } : {}),
      ...(input.engine ? { engine: input.engine } : {}),
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.refs && input.refs.length > 0 ? { refs: input.refs } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.reuseIfRunning !== undefined ? { reuseIfRunning: input.reuseIfRunning } : {}),
    }),
  );
}

export async function actionSend(
  envConfig: AgentEnvConfig,
  input: SendSessionActionInput,
): Promise<BoardWakeSessionResult> {
  if (!input.prompt || !input.prompt.trim()) {
    throw new ManagedPtyError("missing_args", "--prompt <text> is required for send");
  }
  return actionWake(envConfig, {
    ...input,
    prompt: input.prompt,
    reuseIfRunning: true,
  });
}

export async function actionTree(
  envConfig: AgentEnvConfig,
  input: TreeActionInput = {},
): Promise<GetOwnershipTreeResult> {
  return withAgentRpcClient(envConfig, async (client) =>
    client.getOwnershipTree(input.workspaceId),
  );
}

export async function actionScopes(
  envConfig: AgentEnvConfig,
  input: ScopesActionInput = {},
): Promise<BoardListScopesResult> {
  return withAgentRpcClient(envConfig, async (client) =>
    client.boardListScopes(
      input.accountKey ? { accountKey: input.accountKey } : undefined,
    ),
  );
}

export async function actionStop(
  envConfig: AgentEnvConfig,
  input: StopActionInput,
): Promise<ExtendedStopPtyResult> {
  return withAgentRpcClient(envConfig, async (client) => {
    const ptyId = await resolveTargetPtyId(client, envConfig, input.target, input.scope);
    return client.stopPty(ptyId, {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.cleanupWorkspace === true ? { cleanupWorkspace: true } : {}),
      ...(input.cleanupWorkspace === true && input.force === true
        ? { forceCleanupWorkspace: true }
        : {}),
    });
  });
}

export async function actionCleanup(
  envConfig: AgentEnvConfig,
  input: CleanupActionInput,
): Promise<CleanupWorkspaceResult> {
  const trimmed = input.target.trim();
  if (!trimmed) {
    throw new ManagedPtyError(
      "missing_args",
      "Target <workspaceIsolationId-or-ptyId> is required for cleanup",
    );
  }
  const byPty = trimmed.startsWith("pty_");
  return withAgentRpcClient(envConfig, async (client) =>
    client.cleanupWorkspace({
      ...(byPty ? { ptyId: trimmed } : { workspaceIsolationId: trimmed }),
      ...(input.force === true ? { force: true } : {}),
    }),
  );
}

export function actionSkill(input: SkillActionInput): SkillActionResult {
  const target: SkillInstallTarget = assertSkillInstallTarget(input.target);
  const baseOpts = {
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  };

  switch (input.action) {
    case "status":
      return inspectSkillInstall(target, baseOpts);
    case "install":
      return installSkill(target, {
        ...baseOpts,
        ...(input.dryRun === true ? { dryRun: true } : {}),
        ...(input.force === true ? { force: true } : {}),
      });
    case "uninstall":
      return uninstallSkill(target, {
        ...baseOpts,
        ...(input.dryRun === true ? { dryRun: true } : {}),
      });
    default:
      throw new ManagedPtyError(
        "invalid_args",
        `Unknown skill subcommand "${String(input.action)}". Expected: status, install, uninstall`,
      );
  }
}
