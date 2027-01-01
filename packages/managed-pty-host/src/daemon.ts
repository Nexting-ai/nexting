import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, realpathSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_BOARD_LIMITS,
  canGrantAccessProfile,
  compareAccessProfile,
  encodeLengthPrefixed,
  hasOccupancyProbeFailure,
  isBoardCoordinatorHandle,
  isManagedAccessProfile,
  isManagedCliEngine,
  LengthPrefixedDecoder,
  MANAGED_PTY_CAPABILITIES,
  PA_HARNESS_CAPABILITY,
  MANAGED_PTY_LIMITS,
  MANAGED_PTY_PROTOCOL_VERSION,
  ManagedPtyError,
  resolveAgentLaunchSpec,
  sanitizeBoardDisplayText,
  validateBoardHandle,
  validateBoardLeaderHandoverInput,
  validateBoardLeaderStatusInput,
  validateBoardLeaderStepDownInput,
  validateBoardPeerRpcRequest,
  validateBoardReadSessionInput,
  validateBoardResolveInput,
  validateBoardScopeId,
  validateBoardStatusInput,
  validateBoardSyncSessionDirectoryInput,
  validateBoardWakeSessionInput,
  validateNativeSessionId,
  validateOwnershipHandle,
  validateTerminalTheme,
  validateWorkspaceIsolationId,
  validateWorkspaceIsolationRequest,
  type AgentLaunchSpec,
  type AgentOscState,
  type BoardPostRequest,
  type BoardPrincipalContext,
  type BoardReadSessionResult,
  type BoardRegisterMemberRequest,
  type BoardRegisterMemberResult,
  type BoardResolveResult,
  type BoardSessionKind,
  type BoardSessionView,
  type BoardStatusResult,
  type BoardWaitRequest,
  type BoardWakeSessionInput,
  type BoardWakeSessionRequest,
  type BoardWakeSessionResult,
  type CleanupWorkspaceResult,
  type ClientKind,
  type ClientMessage,
  type DaemonRetireIfIdleResult,
  type InterruptPtyResult,
  type LaunchPermissionMode,
  type LaunchSessionResult,
  type ManagedAccessProfile,
  type OscProgramStatus,
  type PtySummary,
  type PutAttachmentResult,
  type ServerMessage,
  type SessionOccupancyReport,
  type TerminalThemeSpec,
  type StopPtyResult,
  type WorkspaceIsolationMode,
  type WorkspaceIsolationRequest,
  type WorkspaceIsolationState,
} from "@nexting/managed-pty";
import { ManagedPtyManager, type PtySpawner } from "@nexting/managed-pty/host";
import {
  AgentBoardService,
  applyBoundedTail,
  buildSessionDiscoveryView,
  derivePtyWorkspaceRoot,
  DistributedBoardCoordinator,
  findSessionByTarget,
  isPathWithinWorkspaceRoot,
  isSessionArchivedInDirectory,
  normalizeCanonicalWorkspaceRoot,
  nativeTranscriptExists,
  readNativeTranscriptTail,
  resolveSessionByTitle,
  stripAnsiEscapeSequences,
  type BoardLeadershipCoordinator,
  type DistributedBoardCoordinatorOptions,
  type NativeTranscriptReaderDirs,
  type SessionDiscoveryActor,
} from "./agent-board/index.js";
import { macTerminalAppearance } from "./mac-terminal-appearance.js";
import { AttachmentStore } from "./attachment-store.js";
import { MANAGED_PTY_DAEMON_VERSION } from "./daemon-lifecycle.js";
import {
  defaultManagedPtyDir,
  ensurePrivateDirectory,
  isProcessAlive,
  readDescriptor,
  resolveEndpointPaths,
  safeUnlink,
  writeDescriptorAtomic,
  type DaemonDescriptor,
  type DaemonEndpointPaths,
} from "./endpoint.js";
import {
  OwnershipAuthManager,
  type AuthPrincipal,
  type MemberPrincipal,
  type PreparedSpawn,
  type ValidatedSpawnPlan,
} from "./ownership-auth.js";
import { createRealPtySpawner, resolveSpawnCommand } from "./pty-backend.js";
import { ForegroundStatusGuard, type ForegroundStatusGuardDeps } from "./foreground-tracker.js";
import { CliCreations, matchesNewLaunch, rejectRawResume } from "./cli-creation.js";
import { ResumeJournal } from "./resume-journal.js";
import { probeSessionOccupancy, type SessionOccupancyDeps } from "./session-occupancy.js";
import {
  reconcileExitedPtySession,
  reconcileManagedSessions,
  reconcileOscResumeSpec,
  extractNativeSessionIdFromResumeArgv,
  type LiveSessionsListener,
} from "./session-reconciler.js";
import { WorkspaceProvisioner } from "./workspace-provisioner.js";
import { defaultLocalLead } from "./host-profile.js";
import {
  planLocalLead,
  prepareLocalLead,
  requireEnforceableAccess,
  type LocalLeadProvider,
} from "./local-lead.js";

const MEMBER_ALLOWED_BOARD_EVENT_KINDS = new Set<string>(["brief", "msg", "done", "blocked"]);
const MEMBER_FORBIDDEN_METADATA_PATCH_KEYS = [
  "engine",
  "nativeSessionId",
  "nativeSessionVerified",
  "conversationId",
  "workspaceRoot",
  "workspaceName",
  "sidebarOrder",
] as const;
const CODEX_NO_DAEMON_FLAG_RE = /(?:^|\s)--no-daemon(?:\s|$)/;
const CODEX_NO_DAEMON_PROBE_TIMEOUT_MS = 1500;
const defaultCodexNoDaemonCache = new Map<string, boolean>();

const MAC_LOGIN_SHELL_EXEC_SCRIPT =
  'if [[ -n "${NEXTING_AGENT_BIN_DIR:-}" ]]; then export PATH="$NEXTING_AGENT_BIN_DIR:$PATH"; fi; if [[ "${1:t}" == claude ]] && typeset -f _claude-anthropic >/dev/null; then shift; _claude-anthropic "$@"; else exec "$@"; fi';

const CODEX_MCP_ENV_VARS = [
  "NEXTING_MEMBER_TOKEN",
  "NEXTING_MANAGED_PTY_ID",
  "NEXTING_WORKSPACE_ID",
  "NEXTING_MEMBER_HANDLE",
  "NEXTING_ACCESS_PROFILE",
  "NEXTING_MANAGED_PTY_DIR",
  "NEXTING_DAEMON_SOCKET",
] as const;

/**
 * Nobody sits at a terminal that a phone opened or another agent woke, so nobody
 * can answer Codex's update menu there. Only this child gets the setting, also on resume.
 * Approvals, trust prompts and the user's own Codex settings stay as they are.
 */
function skipCodexUpdateMenu(spec: { engine: string; command: string; args: string[] }): void {
  const binary = path.basename(spec.command).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (spec.engine === "codex" && binary === "codex") {
    spec.args.unshift("-c", "check_for_update_on_startup=false");
  }
}

/**
 * Probes whether a Codex binary supports `--no-daemon` (introduced in Codex 0.180+
 * to bypass the shared `app-server --managed-daemon` that otherwise leaks env vars
 * across PTYs). Cached per `(platform, command)`.
 */
export function probeCodexNoDaemonSupport(
  command: string,
  opts?: HelpProbeOptions,
): boolean {
  return probeHelpFlag(command, CODEX_NO_DAEMON_FLAG_RE, defaultCodexNoDaemonCache, opts);
}

type HelpProbeOptions = { platform?: NodeJS.Platform; timeoutMs?: number; useCache?: boolean };
const piMcpCache = new Map<string, boolean>();

export function probePiMcpConfigSupport(command: string, opts?: HelpProbeOptions): boolean {
  return probeHelpFlag(command, /(?:^|\s)--mcp-config(?:\s|=|$)/, piMcpCache, opts);
}

function probeHelpFlag(
  command: string,
  flag: RegExp,
  cache: Map<string, boolean>,
  opts?: HelpProbeOptions,
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const platform = opts?.platform ?? process.platform;
  const useCache = opts?.useCache !== false;
  const cacheKey = `${platform}\0${trimmed}`;
  if (useCache && cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  let supported = false;
  try {
    const timeout = opts?.timeoutMs ?? CODEX_NO_DAEMON_PROBE_TIMEOUT_MS;
    const runDarwinLoginProbe = () =>
      spawnSync("/bin/zsh", ["-lic", 'exec "$1" --help', "nexting-probe", trimmed], {
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

    let res;
    if (platform === "darwin" && !path.isAbsolute(trimmed)) {
      res = runDarwinLoginProbe();
    } else {
      const resolved = resolveSpawnCommand(trimmed, ["--help"], platform);
      res = spawnSync(resolved.file, resolved.args, {
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      // Absolute npm/shebang wrappers (e.g. `#!/usr/bin/env node`) on macOS GUI
      // LaunchServices PATH may fail with exit 127; retry inside login shell once.
      if (
        platform === "darwin" &&
        path.isAbsolute(trimmed) &&
        res.status === 127 &&
        existsSync(trimmed)
      ) {
        res = runDarwinLoginProbe();
      }
    }
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    supported = !res.error && res.status === 0 && flag.test(combined);
  } catch {
    supported = false;
  }

  if (useCache) {
    cache.set(cacheKey, supported);
  }
  return supported;
}

export function resolveBundledAgentRuntimePaths(opts?: {
  daemonDirs?: readonly string[];
  platform?: NodeJS.Platform;
}): { agentBinDir?: string; agentScript?: string } {
  const platform = opts?.platform ?? process.platform;
  const candidateDirs: string[] = [];
  if (opts?.daemonDirs) {
    for (const d of opts.daemonDirs) {
      const resolved = path.resolve(d);
      if (!candidateDirs.includes(resolved)) candidateDirs.push(resolved);
    }
  } else {
    try {
      candidateDirs.push(path.dirname(fileURLToPath(import.meta.url)));
    } catch {
      // Ignore if import.meta.url cannot be resolved to a file path
    }
    if (typeof process.argv[1] === "string" && process.argv[1].trim()) {
      const argvDir = path.dirname(path.resolve(process.argv[1]));
      if (!candidateDirs.includes(argvDir)) {
        candidateDirs.push(argvDir);
      }
    }
  }

  const binName = platform === "win32" ? "nexting-agent.cmd" : "nexting-agent";
  let agentBinDir: string | undefined;
  let agentScript: string | undefined;

  for (const dir of candidateDirs) {
    if (!agentBinDir) {
      const candidateBinDir = path.resolve(dir, "../bin");
      if (existsSync(path.join(candidateBinDir, binName))) {
        agentBinDir = candidateBinDir;
      }
    }
    if (!agentScript) {
      const bundledScript = path.resolve(dir, "nexting-agent.mjs");
      const devScript = path.resolve(dir, "agent-cli/bin.js");
      if (existsSync(bundledScript)) {
        agentScript = bundledScript;
      } else if (existsSync(devScript)) {
        agentScript = devScript;
      }
    }
  }

  return {
    ...(agentBinDir ? { agentBinDir } : {}),
    ...(agentScript ? { agentScript } : {}),
  };
}

function findKeyCaseInsensitive(obj: Record<string, string>, target: string): string | undefined {
  const upper = target.toUpperCase();
  return Object.keys(obj).find((k) => k.toUpperCase() === upper);
}

type SessionReconciler = (
  manager: ManagedPtyManager,
  onLiveSessions: LiveSessionsListener,
) => void | Promise<void>;

export interface ManagedPtyDaemonOptions {
  dir?: string;
  workspacesDir?: string;
  gitQueryTimeoutMs?: number;
  gitMutationTimeoutMs?: number;
  workspaceGcIntervalMs?: number;
  workspaceRetainedCleanTtlMs?: number;
  workspaceMaxCleanedHistory?: number;
  spawnPty?: PtySpawner;
  daemonVersion?: string;
  capabilities?: readonly string[];
  reconcileIntervalMs?: number;
  foregroundSweepIntervalMs?: number;
  attachmentSweepIntervalMs?: number;
  attachmentTtlMs?: number;
  attachmentMaxBytes?: number;
  resumeJournalMaxAgeMs?: number;
  foregroundGuardDeps?: ForegroundStatusGuardDeps;
  occupancyDeps?: SessionOccupancyDeps;
  transcriptReaderDirs?: NativeTranscriptReaderDirs;
  reconcileSessions?: SessionReconciler;
  coalesceMs?: number;
  resizeDebounceMs?: number;
  creditBytes?: number;
  slowConsumerResyncBytes?: number;
  readyAfterFirstOutputMs?: number;
  readyMaxWaitMs?: number;
  submitDelayMs?: number;
  attachmentDelayMs?: number;
  escapeIntervalMs?: number;
  boardStallCheckIntervalMs?: number;
  boardStallThresholdMs?: number;
  boardNudgeSettleMs?: number;
  boardInitialDeliverySettleMs?: number;
  boardMaxResponseBytes?: number;
  boardClock?: () => number;
  boardCoordinator?: BoardLeadershipCoordinator;
  boardCluster?: Omit<DistributedBoardCoordinatorOptions, "store" | "boardService" | "now">;
  supportsCodexNoDaemon?: (command: string) => boolean;
  supportsPiMcpConfig?: (command: string) => boolean;
  /** Set to null to disable a build-provided local lead. */
  localLead?: LocalLeadProvider | null;
  agentBinDir?: string | null;
  agentScriptPath?: string | null;
  nodeBinPath?: string;
  injectCodexMcp?: boolean;
  onShutdown?: () => void;
}

interface ClientConnection {
  readonly socket: net.Socket;
  readonly decoder: LengthPrefixedDecoder;
  authenticated: boolean;
  principal: AuthPrincipal;
  clientId: string;
  clientKind: ClientKind;
  boardPrincipal?: BoardPrincipalContext;
  helloTimer?: ReturnType<typeof setTimeout>;
}

const HELLO_TIMEOUT_MS = 5000;
const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024;

// Only this daemon can attest which interactive CLI was observed. Requests
// arrive as JSON, so the TypeScript metadata allowlist alone is insufficient.
function rejectClientObservation(metadata: unknown): void {
  if (!metadata || typeof metadata !== "object") return;
  for (const key of ["observedAgent", "paRole", "botDir", "projectPath", "paToken", "paSessionId", "pa"]) {
    if (Object.hasOwn(metadata, key)) {
      throw new ManagedPtyError("ownership_permission_denied", "This metadata is host-only");
    }
  }
}

function tokenEquals(expectedHex: string, candidate: string): boolean {
  if (expectedHex.length !== candidate.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expectedHex, "utf8"), Buffer.from(candidate, "utf8"));
  } catch {
    return false;
  }
}

function canonicalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function hasCodexReadOnlySandbox(args: readonly string[]): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if ((args[i] === "--sandbox" || args[i] === "-s") && args[i + 1] === "read-only") {
      return true;
    }
  }
  return args.some((a) => a === "--sandbox=read-only");
}

// Launch switches that turn an engine's approval prompts off: those of
// `resolveAgentLaunchSpec`, then other spellings for a command the user typed.
const NO_APPROVAL_LAUNCH_ARGS = new Set([
  "--dangerously-skip-permissions",
  "danger-full-access",
  "--auto",
  "yolo",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "bypassPermissions",
]);

function runsWithoutApprovals(args: readonly string[] = []): boolean {
  // `--sandbox=danger-full-access` says the same as `--sandbox danger-full-access`.
  return args.some((arg) => NO_APPROVAL_LAUNCH_ARGS.has(arg.slice(arg.indexOf("=") + 1)));
}

/** These report `idle` once they are ready. Until then they load, or ask something without reporting it. */
const REPORTS_WHEN_READY = new Set(["claude", "codex"]);

export class ManagedPtyDaemon {
  readonly paths: DaemonEndpointPaths;
  readonly daemonId = `daemon_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  readonly daemonVersion: string;
  readonly capabilities: readonly string[];
  readonly token = randomBytes(32).toString("hex");
  readonly startedAt = Date.now();
  private defaultTheme?: TerminalThemeSpec;
  readonly manager: ManagedPtyManager;
  readonly ownershipAuth: OwnershipAuthManager;
  readonly foregroundGuard: ForegroundStatusGuard;
  readonly attachments: AttachmentStore;
  private readonly creations: CliCreations;
  private readonly newLaunches = new Map<string, {
    engine: string; requested?: string; start: number; reported?: string; elsewhere: Set<string>;
  }>();
  readonly resumeJournal: ResumeJournal;
  readonly board: AgentBoardService;
  readonly workspaceProvisioner: WorkspaceProvisioner;

  private readonly boardClock?: () => number;
  private _boardCoordinator?: BoardLeadershipCoordinator;
  private ownsBoardCoordinator = false;
  private readonly connections = new Set<ClientConnection>();
  private readonly launchLocks = new Map<string, Promise<void>>();
  private readonly ptyBoardBindings = new Map<
    string,
    {
      scopeId: string;
      handle: string;
      autoDerived: boolean;
      lastOscState?: AgentOscState;
      explicitStop?: boolean;
      /** Resumed for a message and nothing typed yet. */
      untouched?: boolean;
    }
  >();
  private readonly reconcileIntervalMs: number;
  private readonly foregroundSweepIntervalMs: number;
  private readonly attachmentSweepIntervalMs: number;
  private readonly workspaceGcIntervalMs: number;
  private readonly occupancyDeps?: SessionOccupancyDeps;
  private readonly transcriptReaderDirs?: NativeTranscriptReaderDirs;
  private readonly suppressAutoBoardMetaProjection = new Set<string>();
  private readonly pendingBoardMetaProjections = new Set<Promise<void>>();
  private readonly reconcileSessions: SessionReconciler;
  private readonly supportsCodexNoDaemonProbe: (command: string) => boolean;
  private readonly supportsPiMcpConfig: (command: string) => boolean;
  private readonly localLead?: LocalLeadProvider;
  private readonly codexNoDaemonCache = new Map<string, boolean>();
  private readonly agentBinDir?: string;
  private readonly agentScriptPath?: string;
  private readonly nodeBinPath: string;
  private readonly injectCodexMcpOption?: boolean;
  private readonly onShutdown?: () => void;
  private server?: net.Server;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private foregroundTimer?: ReturnType<typeof setInterval>;
  private attachmentSweepTimer?: ReturnType<typeof setInterval>;
  private workspaceGcTimer?: ReturnType<typeof setInterval>;
  private workspaceGcInitialTimer?: ReturnType<typeof setTimeout>;
  private workspaceGcAbortController?: AbortController;
  private reconcileInFlight: Promise<void> | null = null;
  private foregroundSweepInFlight: Promise<void> | null = null;
  private workspaceGcInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(options: ManagedPtyDaemonOptions = {}) {
    this.paths = resolveEndpointPaths(options.dir ?? defaultManagedPtyDir());
    this.creations = new CliCreations(this.paths.dir);
    this.daemonVersion = options.daemonVersion ?? MANAGED_PTY_DAEMON_VERSION;
    this.localLead = options.localLead === undefined ? defaultLocalLead : options.localLead ?? undefined;
    this.supportsPiMcpConfig = options.supportsPiMcpConfig ?? probePiMcpConfigSupport;
    const capabilities = new Set<string>(options.capabilities ?? MANAGED_PTY_CAPABILITIES);
    if (this.localLead && capabilities.has("launch_session")) capabilities.add(PA_HARNESS_CAPABILITY);
    else capabilities.delete(PA_HARNESS_CAPABILITY);
    this.capabilities = [...capabilities];
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;
    this.foregroundSweepIntervalMs =
      options.foregroundSweepIntervalMs ?? (process.platform === "win32" ? 4000 : 1000);
    this.attachmentSweepIntervalMs = options.attachmentSweepIntervalMs ?? 5 * 60 * 1000;
    this.occupancyDeps = options.occupancyDeps;
    this.transcriptReaderDirs = options.transcriptReaderDirs;
    this.reconcileSessions =
      options.reconcileSessions ??
      ((manager, onLiveSessions) =>
        reconcileManagedSessions(manager, {
          codexHomeDir: this.occupancyDeps?.codexHomeDir,
          onLiveSessions,
        }));
    this.supportsCodexNoDaemonProbe =
      options.supportsCodexNoDaemon ?? probeCodexNoDaemonSupport;
    const defaultAgentPaths =
      options.agentBinDir === undefined || options.agentScriptPath === undefined
        ? resolveBundledAgentRuntimePaths()
        : {};
    this.agentBinDir =
      options.agentBinDir === null
        ? undefined
        : (options.agentBinDir?.trim() || defaultAgentPaths.agentBinDir);
    this.agentScriptPath =
      options.agentScriptPath === null
        ? undefined
        : (options.agentScriptPath?.trim() || defaultAgentPaths.agentScript);
    this.nodeBinPath = options.nodeBinPath?.trim() || process.execPath;
    this.injectCodexMcpOption = options.injectCodexMcp;
    this.onShutdown = options.onShutdown;
    this.ownershipAuth = new OwnershipAuthManager();
    this.foregroundGuard = new ForegroundStatusGuard(options.foregroundGuardDeps);
    this.attachments = new AttachmentStore({
      baseDir: this.paths.dir,
      maxBytes: options.attachmentMaxBytes ?? MANAGED_PTY_LIMITS.maxAttachmentBytes,
      ttlMs: options.attachmentTtlMs,
    });
    this.resumeJournal = new ResumeJournal({
      baseDir: this.paths.dir,
      maxAgeMs: options.resumeJournalMaxAgeMs,
    });
    this.board = new AgentBoardService({
      stateDir: this.paths.dir,
      clock: options.boardClock,
      stallCheckIntervalMs: options.boardStallCheckIntervalMs,
      stallThresholdMs: options.boardStallThresholdMs,
      nudgeSettleMs: options.boardNudgeSettleMs,
      initialDeliverySettleMs:
        options.boardInitialDeliverySettleMs ?? (options.spawnPty ? 0 : 1500),
      maxResponseBytes: options.boardMaxResponseBytes,
      // Every terminal opened from the app or the phone shares one access
      // profile, so compare how the two were launched as well.
      canInstruct: (authorPtyId, targetPtyId) => {
        const live = this.manager.list({ includeExited: false });
        const argsOf = (ptyId?: string) =>
          live.find((summary) => summary.ptyId === ptyId)?.args;
        return (
          !runsWithoutApprovals(argsOf(targetPtyId)) || runsWithoutApprovals(argsOf(authorPtyId))
        );
      },
      deliverToPty: async (ptyId, text, context) => {
        try {
          const summary = this.manager.inspect(ptyId);
          if (summary.state !== "running") {
            return { ok: false, error: "pty_exited" };
          }
          // A notification is submitted as input. Recheck the live binding even
          // when the PTY is still starting or another prompt is being written.
          const binding = this.ptyBoardBindings.get(ptyId);
          const canDeliver = () => {
            if (!binding || binding !== this.ptyBoardBindings.get(ptyId) ||
                binding.handle !== context.member.handle || binding.scopeId !== context.scopeId ||
                context.accountKey !== undefined) return false;
            const live = this.manager.inspect(ptyId);
            return live.state === "running" && this.boardScopeForPty(live) === context.scopeId &&
              this.isBoardAgent(live);
          };
          if (!canDeliver()) return { ok: false, error: "board_access_denied" };
          // The text ends with Enter, which would also accept an approval the
          // receiving program has open. Sessions side by side may not do that.
          const mayType = () => !context.fromSibling || this.hasNoOpenApproval(ptyId);
          if (!mayType()) return { ok: false, error: "approval_state_unknown" };
          const ack = await this.manager.sendPrompt({
            requestId: `board_${randomUUID()}`,
            ptyId,
            text,
            submit: true,
            bracketedPaste: "auto",
            canWrite: () => canDeliver() && mayType(),
          });
          if (binding) binding.untouched = false;
          return {
            ok: ack.ok === true,
            ...(ack.error ? { error: ack.error } : {}),
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof ManagedPtyError ? err.code : "pty_delivery_failed",
          };
        }
      },
    });
    this.workspaceProvisioner = new WorkspaceProvisioner({
      stateDir: this.paths.dir,
      ...(options.workspacesDir ? { workspacesDir: options.workspacesDir } : {}),
      ...(options.gitQueryTimeoutMs !== undefined
        ? { gitQueryTimeoutMs: options.gitQueryTimeoutMs }
        : {}),
      ...(options.gitMutationTimeoutMs !== undefined
        ? { gitMutationTimeoutMs: options.gitMutationTimeoutMs }
        : {}),
      ...(options.workspaceGcIntervalMs !== undefined
        ? { gcIntervalMs: options.workspaceGcIntervalMs }
        : {}),
      ...(options.workspaceRetainedCleanTtlMs !== undefined
        ? { retainedCleanTtlMs: options.workspaceRetainedCleanTtlMs }
        : {}),
      ...(options.workspaceMaxCleanedHistory !== undefined
        ? { maxCleanedHistory: options.workspaceMaxCleanedHistory }
        : {}),
    });
    this.boardClock = options.boardClock;
    this.workspaceGcIntervalMs = this.workspaceProvisioner.gcIntervalMs;
    if (options.boardCoordinator) {
      this._boardCoordinator = options.boardCoordinator;
      this.board.setCoordinator(options.boardCoordinator);
    } else if (options.boardCluster) {
      const coord = new DistributedBoardCoordinator({
        ...options.boardCluster,
        store: this.board.store,
        boardService: this.board,
        now: options.boardClock,
      });
      this._boardCoordinator = coord;
      this.ownsBoardCoordinator = true;
      this.board.setCoordinator(coord);
    }
    this.manager = new ManagedPtyManager({
      spawnPty: options.spawnPty ?? createRealPtySpawner(),
      macTerminalAppearance: process.platform === "darwin" ? macTerminalAppearance : undefined,
      coalesceMs: options.coalesceMs,
      resizeDebounceMs: options.resizeDebounceMs,
      creditBytes: options.creditBytes,
      slowConsumerResyncBytes: options.slowConsumerResyncBytes,
      readyAfterFirstOutputMs: options.readyAfterFirstOutputMs,
      readyMaxWaitMs: options.readyMaxWaitMs,
      submitDelayMs: options.submitDelayMs,
      attachmentDelayMs: options.attachmentDelayMs,
      escapeIntervalMs: options.escapeIntervalMs,
      onOscStatusReported: (ptyId, status) => {
        try {
          const summary = this.manager.inspect(ptyId);
          void this.foregroundGuard.recordOscStatusReporter(ptyId, summary.pid, status.state, {
            engine: summary.metadata.engine,
            command: summary.command,
          });
          this.projectPtyOscToBoard(summary, status);
        } catch {
          // PTY may have exited concurrently
        }
      },
      onOscResumeReported: (ptyId, resume) => {
        void this.foregroundGuard.recordResumeOwner(ptyId, resume.pid);
        try {
          reconcileOscResumeSpec(this.manager, ptyId, resume, {
            codexHomeDir: this.occupancyDeps?.codexHomeDir,
          });
        } catch {
          // Best-effort live session identity promotion from authenticated OSC 7577
        }
        try {
          const summary = this.manager.inspect(ptyId);
          // A provider-owned lead cannot be recreated as an ordinary CLI session.
          if (summary.metadata.paRole) return;
          const launch = this.newLaunches.get(ptyId);
          if (launch && summary.pid === resume.pid && launch.engine === summary.metadata.engine) {
            const id = extractNativeSessionIdFromResumeArgv(launch.engine, resume.argv);
            // A program may report before its own record exists. The session that it
            // opens then has to be this one.
            if (id) launch.reported ??= id;
            if (id && id === summary.metadata.nativeSessionId && summary.metadata.nativeSessionVerified) {
              this.confirmNewLaunch(ptyId, id);
            }
          }
          this.resumeJournal.record({
            ptyId,
            pid: resume.pid,
            argv: resume.argv,
            ...(resume.cwd ? { cwd: resume.cwd } : {}),
            reportedAt: resume.reportedAt,
            ...(summary.metadata.engine ? { engine: summary.metadata.engine } : {}),
            ...(summary.metadata.label ? { label: summary.metadata.label } : {}),
            ...(summary.metadata.workspaceId ? { workspaceId: summary.metadata.workspaceId } : {}),
            ...(summary.metadata.matterId ? { matterId: summary.metadata.matterId } : {}),
            ...(summary.metadata.nativeSessionId
              ? { nativeSessionId: summary.metadata.nativeSessionId }
              : {}),
          });
        } catch {
          // Best-effort resume journal persistence
        }
      },
      onMetadataUpdated: (summary) => {
        if (this.suppressAutoBoardMetaProjection.has(summary.ptyId)) return;
        const allowExiting = this.ptyBoardBindings.has(summary.ptyId);
        const task = this.projectPtyMetadataUpdateToBoard(summary, { allowExiting }).finally(
          () => {
            this.pendingBoardMetaProjections.delete(task);
          },
        );
        this.pendingBoardMetaProjections.add(task);
      },
      onBeforePtyExited: async (ptyId) => {
        try {
          await reconcileExitedPtySession(this.manager, ptyId, {
            codexHomeDir: this.occupancyDeps?.codexHomeDir,
          });
          if (this.pendingBoardMetaProjections.size > 0) {
            await Promise.allSettled([...this.pendingBoardMetaProjections]);
          }
        } catch {
          // Best-effort exit-footer session identity rescue before pty.exited
        }
      },
      onPtyExited: (ptyId, exit) => {
        this.newLaunches.delete(ptyId);
        this.ownershipAuth.markPtyExited(ptyId);
        this.detachRevokedMemberSubscriptions(ptyId);
        this.foregroundGuard.removePty(ptyId);
        try {
          this.attachments.cleanupPty(ptyId);
        } catch {
          // Best-effort attachment cleanup on PTY exit
        }
        this.projectPtyExitToBoard(ptyId, exit);
        try {
          const retained = this.workspaceProvisioner.markPtyExited(ptyId);
          if (retained) {
            this.manager.setWorkspaceIsolation(ptyId, retained);
          }
        } catch {
          // Best-effort workspace status retention on PTY exit
        }
      },
    });
  }

  private deriveBoardScopeId(workspaceId?: string): string | null {
    const trimmed = workspaceId?.trim();
    if (!trimmed) return null;
    const candidate = trimmed.startsWith("ws:") ? trimmed : `ws:${trimmed}`;
    try {
      return validateBoardScopeId(candidate);
    } catch {
      return null;
    }
  }

  private boardScopeForPty(summary: PtySummary): string | null {
    const { workspaceId, ownership } = summary.metadata;
    const root = ownership?.rootWorkspaceId;
    if (root && workspaceId && root !== workspaceId) return null;
    return this.deriveBoardScopeId(workspaceId ?? root);
  }

  private isBoardAgent(summary: PtySummary): boolean {
    const engine = summary.metadata.engine?.trim().toLowerCase();
    if (!engine || engine === "shell") return false;
    const isMacWorkbenchExec =
      process.platform === "darwin" &&
      summary.command === "/bin/zsh" &&
      summary.args[0] === "-lic" &&
      summary.args[2] === "nexting-agent" &&
      typeof summary.args[3] === "string" &&
      summary.args[3].trim().length > 0;
    const effectiveCommand = isMacWorkbenchExec ? summary.args[3]! : summary.command;
    const command = path.basename(effectiveCommand).toLowerCase().replace(/\.exe$/, "");
    return !/^(?:sh|zsh|bash|dash|ksh|fish|csh|tcsh|cmd|pwsh|powershell|nu)$/.test(command);
  }

  private deriveBoardHandleForPty(summary: PtySummary): string {
    const explicitHandle = summary.metadata.ownership?.handle;
    if (explicitHandle) {
      try {
        return validateBoardHandle(explicitHandle, { allowBroadcast: false });
      } catch {
        // Fall through to derived handle
      }
    }
    const rawPrefix = (summary.metadata.engine ?? "pty").replace(/[^a-zA-Z0-9._-]/g, "");
    const prefix = rawPrefix && /^[a-zA-Z0-9]/.test(rawPrefix) ? rawPrefix.slice(0, 24) : "pty";
    const suffix = summary.ptyId.replace(/^pty_/, "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 16);
    const candidate = `${prefix}-${suffix || "member"}`;
    try {
      return validateBoardHandle(candidate, { allowBroadcast: false });
    } catch {
      return `pty-${summary.ptyId.replace(/[^a-zA-Z0-9]/g, "").slice(-12) || "member"}`;
    }
  }

  private ensurePtyBoardBinding(
    summary: PtySummary,
  ): {
    scopeId: string;
    handle: string;
    autoDerived: boolean;
    lastOscState?: AgentOscState;
    explicitStop?: boolean;
    untouched?: boolean;
  } | null {
    const existing = this.ptyBoardBindings.get(summary.ptyId);
    const scopeId = this.boardScopeForPty(summary);
    if (existing && existing.scopeId === scopeId) return existing;
    if (existing) this.ptyBoardBindings.delete(summary.ptyId);
    if (!scopeId) return null;
    const preferred = this.board.findPreferredHandleForPty(scopeId, summary.ptyId);
    const hasExplicitHandle = Boolean(summary.metadata.ownership?.handle);
    const binding = preferred
      ? { scopeId, handle: preferred.handle, autoDerived: preferred.autoDerived }
      : {
          scopeId,
          handle: this.deriveBoardHandleForPty(summary),
          autoDerived: !hasExplicitHandle,
        };
    this.ptyBoardBindings.set(summary.ptyId, binding);
    return binding;
  }

  private buildBoardMemberRegistration(
    summary: PtySummary,
    binding: { scopeId: string; handle: string },
    state?: "idle_alive",
  ) {
    const ownership = summary.metadata.ownership;
    const workspaceIsolation = summary.metadata.workspaceIsolation;
    const canonicalWorkspaceRoot = derivePtyWorkspaceRoot(summary);
    const displayTitle = sanitizeBoardDisplayText(
      summary.metadata.displayTitle ?? summary.metadata.label,
    );
    const workspaceName = sanitizeBoardDisplayText(summary.metadata.workspaceName);
    const sessionKind: BoardSessionKind =
      ownership?.ownerPtyId || ownership?.ownerHandle ? "subagent" : "top_level_user";
    const effectiveNativeSessionId =
      summary.metadata.nativeSessionId ?? summary.metadata.observedAgent?.nativeSessionId;
    return {
      scopeId: binding.scopeId,
      handle: binding.handle,
      ...(ownership?.ownerHandle ? { ownerHandle: ownership.ownerHandle } : {}),
      ...(ownership?.accessProfile ? { accessProfile: ownership.accessProfile } : {}),
      ...(displayTitle ? { displayTitle } : {}),
      ...(summary.metadata.conversationId
        ? { conversationId: summary.metadata.conversationId }
        : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(canonicalWorkspaceRoot ? { workspaceRoot: canonicalWorkspaceRoot } : {}),
      ...(typeof summary.metadata.sidebarOrder === "number" &&
      Number.isSafeInteger(summary.metadata.sidebarOrder) &&
      summary.metadata.sidebarOrder >= 0
        ? { sidebarOrder: summary.metadata.sidebarOrder }
        : {}),
      sessionKind,
      binding: {
        transport: "managed_pty" as const,
        ...(summary.metadata.engine ? { engine: summary.metadata.engine } : {}),
        ptyId: summary.ptyId,
        ...(effectiveNativeSessionId ? { nativeSessionId: effectiveNativeSessionId } : {}),
        ...(workspaceIsolation?.workspaceIsolationId
          ? { workspaceIsolationId: workspaceIsolation.workspaceIsolationId }
          : {}),
      },
      ...(state ? { state } : {}),
      scopeMeta: {
        projectRoot: canonicalWorkspaceRoot ?? workspaceIsolation?.requestedCwd ?? summary.cwd,
        ...(workspaceName ? { title: workspaceName } : {}),
      },
    };
  }

  private async projectPtySpawnToBoard(summary: PtySummary): Promise<void> {
    try {
      const binding = this.ensurePtyBoardBinding(summary);
      if (!binding) return;
      await this.board.registerMember(
        this.buildBoardMemberRegistration(summary, binding, "idle_alive"),
        { autoDerived: binding.autoDerived },
      );
    } catch {
      // Fail-safe: board projection errors must never disrupt PTY lifecycle
    }
  }

  private async projectPtyMetadataUpdateToBoard(
    summary: PtySummary,
    opts?: { allowExiting?: boolean },
  ): Promise<void> {
    try {
      if (summary.state !== "running" && opts?.allowExiting !== true) return;
      const binding = this.ensurePtyBoardBinding(summary);
      if (!binding) return;
      // Omit `state` so existing working/blocked/idle_alive state is never overwritten.
      await this.board.registerMember(
        this.buildBoardMemberRegistration(summary, binding),
        { autoDerived: binding.autoDerived },
      );
    } catch {
      // Fail-safe: board projection errors must never disrupt PTY metadata updates
    }
  }

  /** Some programs never report their state. Without a report, assume a question may be open. */
  private hasNoOpenApproval(ptyId: string): boolean {
    if (!this.isPtyRunning(ptyId)) return false;
    const live = this.manager.inspect(ptyId);
    const reported = live.metadata.oscStatus?.state;
    if (reported !== undefined) return reported !== "blocked";
    // On start, Claude Code may ask about a new MCP server and Codex about changed hooks.
    if (REPORTS_WHEN_READY.has(live.metadata.engine?.trim().toLowerCase() ?? "")) return false;
    return runsWithoutApprovals(live.args) || this.ptyBoardBindings.get(ptyId)?.untouched === true;
  }

  private waitsOnBoardNote(seq: number, handle: string): string {
    return `Not delivered yet: #${seq} waits on the board and is typed in once "${handle}" reports that it is idle. Do not send it again.`;
  }

  private projectPtyOscToBoard(summary: PtySummary, status: OscProgramStatus): void {
    try {
      const binding = this.ensurePtyBoardBinding(summary);
      if (!binding) return;
      const prevOsc = binding.lastOscState;
      binding.lastOscState = status.state;
      void (async () => {
        if (!this.board.hasMemberForPty(binding.scopeId, summary.ptyId)) {
          await this.board.registerMember(
            this.buildBoardMemberRegistration(summary, binding),
            { autoDerived: binding.autoDerived },
          );
        }
        await this.board.onPtyStateChanged({
          scopeId: binding.scopeId,
          ptyId: summary.ptyId,
          oscState: status.state,
        });
        if (status.state === "blocked" && prevOsc !== "blocked") {
          const liveHandle =
            this.board.findPreferredHandleForPty(binding.scopeId, summary.ptyId)?.handle ??
            binding.handle;
          const detail = status.msg || status.detail || status.kind || "input_required";
          await this.board.post(
            {
              scopeId: binding.scopeId,
              author: {
                handle: liveHandle,
                ptyId: summary.ptyId,
                ...(summary.metadata.nativeSessionId
                  ? { sessionId: summary.metadata.nativeSessionId }
                  : {}),
              },
              to: ["next"],
              kind: "blocked",
              summary: `${liveHandle} blocked: ${String(detail).slice(0, 200)}`,
            },
            { advanceAuthorPostCursor: false },
          );
        }
      })().catch(() => {
        // Fail-safe: never disrupt PTY OSC handling
      });
    } catch {
      // Fail-safe
    }
  }

  private projectHumanInputToBoard(ptyId: string, source: "input" | "send_prompt"): void {
    try {
      const summary = this.manager.inspect(ptyId);
      const binding = this.ensurePtyBoardBinding(summary);
      if (!binding) return;
      binding.untouched = false;
      void (async () => {
        if (!this.board.hasMemberForPty(binding.scopeId, summary.ptyId)) {
          await this.board.registerMember(
            this.buildBoardMemberRegistration(summary, binding),
            { autoDerived: binding.autoDerived },
          );
        }
        const liveHandle =
          this.board.findPreferredHandleForPty(binding.scopeId, summary.ptyId)?.handle ??
          binding.handle;
        await this.board.recordHumanIntervened({
          scopeId: binding.scopeId,
          ptyId: summary.ptyId,
          summary:
            source === "send_prompt"
              ? `User sent direct prompt to ${liveHandle}`
              : `User typed directly into ${liveHandle}`,
        });
      })().catch(() => {
        // Fail-safe
      });
    } catch {
      // Fail-safe
    }
  }

  private projectPtyExitToBoard(
    ptyId: string,
    exit: { exitCode: number | null; signal: string | null },
  ): void {
    try {
      const binding = this.ptyBoardBindings.get(ptyId);
      if (!binding) return;
      this.ptyBoardBindings.delete(ptyId);
      void this.board
        .onPtyExited({
          scopeId: binding.scopeId,
          ptyId,
          killed: binding.explicitStop === true,
          directLeadPtyId: this.ownershipAuth.liveDirectLead(ptyId),
          exitCode: exit.exitCode,
          signal: exit.signal,
        })
        .catch(() => {
          // Fail-safe
        });
    } catch {
      // Fail-safe
    }
  }

  /** Conservatively sweep expired, clean retained workspaces without ever deleting unlanded work. */
  sweepRetainedWorkspaces(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.workspaceGcInFlight) return this.workspaceGcInFlight;
    const abortController = new AbortController();
    this.workspaceGcAbortController = abortController;
    const work = (async () => {
      try {
        const result = await this.workspaceProvisioner.sweepRetained({
          isPtyRunning: (id) => this.isPtyRunning(id),
          signal: abortController.signal,
        });
        if (this.stopped || abortController.signal.aborted) return;
        for (const wsId of result.cleanedIds) {
          const updated = this.workspaceProvisioner.get(wsId);
          if (updated?.ownerPtyId) {
            try {
              this.manager.setWorkspaceIsolation(updated.ownerPtyId, updated);
            } catch {
              // Exited PTY may belong to a prior daemon instance
            }
          } else {
            const owner = this.manager
              .list({ includeExited: true })
              .find((s) => s.metadata.workspaceIsolation?.workspaceIsolationId === wsId);
            if (owner?.metadata.workspaceIsolation) {
              try {
                this.manager.setWorkspaceIsolation(owner.ptyId, {
                  ...owner.metadata.workspaceIsolation,
                  status: "cleaned",
                  cleanedAt: owner.metadata.workspaceIsolation.cleanedAt ?? Date.now(),
                });
              } catch {
                // Ignore concurrent disposal
              }
            }
          }
        }
      } catch {
        // Fail-safe: conservative background GC must never crash the daemon
      }
    })().finally(() => {
      if (this.workspaceGcAbortController === abortController) {
        this.workspaceGcAbortController = undefined;
      }
      if (this.workspaceGcInFlight === work) {
        this.workspaceGcInFlight = null;
      }
    });
    this.workspaceGcInFlight = work;
    return work;
  }

  private async spawnWithWorkspace(
    principal: AuthPrincipal,
    plan: ValidatedSpawnPlan,
    requested: WorkspaceIsolationRequest | undefined,
    opts: Parameters<ManagedPtyManager["spawn"]>[0],
    leadEnv?: Record<string, string>,
  ) {
    const isolation = requested
      ? await this.workspaceProvisioner.provision(opts.cwd, requested, {
          ownerWorkspaceId: plan.effectiveWorkspaceId ?? plan.rootWorkspaceId,
        })
      : undefined;
    let prepared: PreparedSpawn | undefined;
    let summary;
    try {
      // Provisioning can outlive the parent or race another launch with the same handle.
      this.ownershipAuth.assertPrincipalActive(principal);
      prepared = this.ownershipAuth.commitSpawn(plan, { envOverrides: opts.envOverrides });
      const runtimeEnvOverrides = this.augmentRuntimeEnvOverrides(
        plan.localLead ? { ...prepared.envOverrides, ...leadEnv } : prepared.envOverrides,
      );
      summary = await this.manager.spawn({
        ...opts,
        ptyId: prepared.ptyId,
        cwd: isolation?.resolvedCwd ?? opts.cwd,
        envOverrides: runtimeEnvOverrides,
        metadata: {
          ...opts.metadata,
          workspaceId: plan.effectiveWorkspaceId,
          ownership: prepared.ownershipState,
          workspaceIsolation: isolation,
        },
      });
    } catch (err) {
      if (prepared) this.ownershipAuth.rollbackSpawn(prepared.ptyId);
      if (isolation) {
        await this.workspaceProvisioner.rollback(isolation.workspaceIsolationId).catch(() => undefined);
      }
      throw err;
    }

    // Once the process has started it may already have written files. Bind before
    // checking the parent again so revocation retains the workspace on stop.
    try {
      if (isolation) {
        const bound = this.workspaceProvisioner.bindOwnerPty(
          isolation.workspaceIsolationId,
          summary.ptyId,
          summary.metadata.workspaceId,
        );
        if (bound) summary = this.manager.setWorkspaceIsolation(summary.ptyId, bound);
      }
      this.ownershipAuth.assertPrincipalActive(principal);
      if (plan.ownerPtyId && this.ownershipAuth.getRecord(plan.ownerPtyId)?.state !== "running") {
        throw new ManagedPtyError(
          "auth_token_revoked",
          `Owner PTY '${plan.ownerPtyId}' is no longer running`,
        );
      }
      return summary;
    } catch (err) {
      this.ownershipAuth.rollbackSpawn(prepared.ptyId);
      this.detachRevokedMemberSubscriptions(prepared.ptyId);
      try {
        await this.manager.stop(summary.ptyId);
      } catch {
        // Best-effort cleanup of ghost child
      }
      throw err;
    }
  }

  private augmentRuntimeEnvOverrides(
    base?: Record<string, string>,
  ): Record<string, string> {
    const merged: Record<string, string> = { ...(base ?? {}) };
    if (!findKeyCaseInsensitive(merged, "NEXTING_MANAGED_PTY_DIR")) {
      merged.NEXTING_MANAGED_PTY_DIR = this.paths.dir;
    }
    if (this.agentBinDir) {
      merged.NEXTING_AGENT_BIN_DIR = this.agentBinDir;
      const overridePathKey = findKeyCaseInsensitive(merged, "PATH");
      const basePathKey =
        Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      const targetPathKey = overridePathKey ?? basePathKey;
      const existingPath = overridePathKey ? merged[overridePathKey] : process.env[basePathKey];
      const parts = existingPath ? existingPath.split(path.delimiter).filter(Boolean) : [];
      const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
      const normAgentBin = caseInsensitive ? this.agentBinDir.toLowerCase() : this.agentBinDir;
      const firstPart = parts[0] ? (caseInsensitive ? parts[0].toLowerCase() : parts[0]) : undefined;
      if (firstPart !== normAgentBin) {
        merged[targetPathKey] = existingPath
          ? `${this.agentBinDir}${path.delimiter}${existingPath}`
          : this.agentBinDir;
      }
    }
    return merged;
  }

  private checkCodexNoDaemonSupport(command: string): boolean {
    const key = command.trim();
    if (!key) return false;
    const cached = this.codexNoDaemonCache.get(key);
    if (cached !== undefined) return cached;
    let supported = false;
    try {
      supported = Boolean(this.supportsCodexNoDaemonProbe(key));
    } catch {
      supported = false;
    }
    this.codexNoDaemonCache.set(key, supported);
    return supported;
  }

  private isPtyRunning(ptyId: string): boolean {
    try {
      return this.manager.inspect(ptyId).state === "running";
    } catch {
      return false;
    }
  }

  /** Sweep dead child foreground groups and exited OSC 7577 resume owners. */
  sweepForegroundStatus(): Promise<void> {
    if (this.foregroundSweepInFlight) return this.foregroundSweepInFlight;
    const work = (async () => {
      const runningIds = new Set(
        this.manager.list({ includeExited: false }).map((summary) => summary.ptyId),
      );
      const { staleOscStatusPtyIds, staleResumeSpecs } =
        await this.foregroundGuard.sweep(runningIds);
      if (this.stopped) return;
      for (const ptyId of staleOscStatusPtyIds) {
        try {
          this.manager.clearOscStatus(ptyId);
        } catch {
          // Ignore concurrent exit
        }
      }
      for (const { ptyId, ownerPid } of staleResumeSpecs) {
        try {
          this.manager.clearResumeSpec(ptyId, ownerPid);
        } catch {
          // Ignore concurrent exit
        }
      }
    })().finally(() => {
      if (this.foregroundSweepInFlight === work) {
        this.foregroundSweepInFlight = null;
      }
    });
    this.foregroundSweepInFlight = work;
    return work;
  }

  get boardCoordinator(): BoardLeadershipCoordinator | undefined {
    return this._boardCoordinator;
  }

  private ensureBoardCoordinator(): BoardLeadershipCoordinator {
    if (this._boardCoordinator) return this._boardCoordinator;
    const coord = new DistributedBoardCoordinator({
      nodeId: this.daemonId,
      peers: [],
      store: this.board.store,
      boardService: this.board,
      now: this.boardClock,
    });
    this._boardCoordinator = coord;
    this.ownsBoardCoordinator = true;
    this.board.setCoordinator(coord);
    return coord;
  }

  get descriptor(): DaemonDescriptor {
    return {
      protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
      daemonId: this.daemonId,
      pid: process.pid,
      startedAt: this.startedAt,
      socketPath: this.paths.socketPath,
      token: this.token,
      daemonVersion: this.daemonVersion,
      capabilities: [...this.capabilities],
    };
  }

  async start(): Promise<DaemonDescriptor> {
    if (this.server) return this.descriptor;
    ensurePrivateDirectory(this.paths.dir);

    const existing = readDescriptor(this.paths.descriptorPath);
    if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
      throw new ManagedPtyError(
        "daemon_already_running",
        `Managed PTY daemon already running (pid ${existing.pid})`,
      );
    }

    if (this.paths.transport === "unix" && existsSync(this.paths.socketPath)) {
      safeUnlink(this.paths.socketPath);
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.paths.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    if (this.paths.transport === "unix") {
      chmodSync(this.paths.socketPath, 0o600);
    }

    writeDescriptorAtomic(this.paths.descriptorPath, this.descriptor);

    this.board.start();
    this._boardCoordinator?.start?.();

    // Demote any persisted ghost `idle_alive`/`working`/`blocked` managed_pty members
    // whose PTYs are no longer alive in this daemon instance.
    if (!this._boardCoordinator?.clusterMode) {
      try {
        this.board.reconcileGhostManagedPtyMembersAllAccounts((ptyId) =>
          this.isPtyRunning(ptyId),
        );
      } catch {
        // Best-effort startup ghost reconciliation
      }
    }

    // Sweep orphaned attachment dirs left behind by any crashed previous daemon instance.
    try {
      this.attachments.sweep(new Set());
    } catch {
      // Best-effort startup hygiene
    }

    if (this.reconcileIntervalMs > 0) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcileOnce();
      }, this.reconcileIntervalMs);
      this.reconcileTimer.unref();
    }

    if (this.foregroundSweepIntervalMs > 0) {
      this.foregroundTimer = setInterval(() => {
        if (this.stopped || this.foregroundSweepInFlight) return;
        void this.sweepForegroundStatus().catch(() => {
          // Best-effort foreground process-group liveness sweep
        });
      }, this.foregroundSweepIntervalMs);
      this.foregroundTimer.unref();
    }

    if (this.attachmentSweepIntervalMs > 0) {
      this.attachmentSweepTimer = setInterval(() => {
        try {
          const runningIds = new Set(
            this.manager.list({ includeExited: false }).map((summary) => summary.ptyId),
          );
          this.attachments.sweep(runningIds);
        } catch {
          // Best-effort TTL sweep
        }
      }, this.attachmentSweepIntervalMs);
      this.attachmentSweepTimer.unref();
    }

    if (this.workspaceGcIntervalMs > 0) {
      if (this.workspaceGcIntervalMs > 5_000) {
        this.workspaceGcInitialTimer = setTimeout(() => {
          this.workspaceGcInitialTimer = undefined;
          if (this.stopped) return;
          void this.sweepRetainedWorkspaces();
        }, 5_000);
        this.workspaceGcInitialTimer.unref();
      }

      this.workspaceGcTimer = setInterval(() => {
        if (this.stopped || this.workspaceGcInFlight) return;
        void this.sweepRetainedWorkspaces();
      }, this.workspaceGcIntervalMs);
      this.workspaceGcTimer.unref();
    }

    return this.descriptor;
  }

  // The first session of a new launch decides. Evidence is the signed report or the
  // session that the launched process itself has open, never a directory entry. A
  // session that another program had open since the launch was opened there.
  private confirmNewLaunch(ptyId: string, id: string): void {
    const launch = this.newLaunches.get(ptyId);
    if (!launch) return;
    this.newLaunches.delete(ptyId);
    if ((launch.reported ?? id) !== id || launch.elsewhere.has(id) ||
        !matchesNewLaunch(launch.engine, launch.requested, id, launch.start, Date.now())) return;
    try { this.creations.created(launch.engine, id); }
    catch { console.warn("Could not persist CLI creation. Independent resume disabled."); }
  }

  // Timer and on-demand inspections share one snapshot, including on Windows
  // where both process and open-file queries are asynchronous.
  private reconcileOnce(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reconcileInFlight) return this.reconcileInFlight;
    const work = Promise.resolve()
      .then(() => this.reconcileSessions(this.manager, (ptyId, own, elsewhere) => {
        const launch = this.newLaunches.get(ptyId);
        for (const id of elsewhere) launch?.elsewhere.add(id);
        if (own) this.confirmNewLaunch(ptyId, own);
      }))
      .then(async () => {
        if (this.pendingBoardMetaProjections.size > 0) {
          await Promise.allSettled([...this.pendingBoardMetaProjections]);
        }
      })
      .catch(() => {
        // No positive ownership evidence. Leave the PTY unbound for a later scan.
      })
      .finally(() => {
        if (this.reconcileInFlight === work) this.reconcileInFlight = null;
      });
    this.reconcileInFlight = work;
    return work;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    // Stop background workspace GC and abort any in-flight sweep BEFORE stopping PTYs
    // so shutdown never stalls on git queries or races with PTY exit handlers.
    if (this.workspaceGcInitialTimer) {
      clearTimeout(this.workspaceGcInitialTimer);
      this.workspaceGcInitialTimer = undefined;
    }
    if (this.workspaceGcTimer) {
      clearInterval(this.workspaceGcTimer);
      this.workspaceGcTimer = undefined;
    }
    if (this.workspaceGcAbortController) {
      this.workspaceGcAbortController.abort();
      this.workspaceGcAbortController = undefined;
    }
    if (this.workspaceGcInFlight) {
      await this.workspaceGcInFlight.catch(() => undefined);
    }

    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    if (this.foregroundTimer) {
      clearInterval(this.foregroundTimer);
      this.foregroundTimer = undefined;
    }
    if (this.attachmentSweepTimer) {
      clearInterval(this.attachmentSweepTimer);
      this.attachmentSweepTimer = undefined;
    }

    for (const conn of this.connections) {
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      conn.socket.destroy();
    }
    this.connections.clear();

    if (this.ownsBoardCoordinator) {
      this._boardCoordinator?.dispose?.();
    }
    this.board.dispose();

    await this.manager.dispose();

    try {
      this.attachments.cleanupAll();
    } catch {
      // Best-effort cleanup
    }

    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    if (this.paths.transport === "unix") {
      safeUnlink(this.paths.socketPath);
    }
    const current = readDescriptor(this.paths.descriptorPath);
    if (!current || current.daemonId === this.daemonId) {
      safeUnlink(this.paths.descriptorPath);
    }

    this.onShutdown?.();
  }

  private handleConnection(socket: net.Socket): void {
    const conn: ClientConnection = {
      socket,
      decoder: new LengthPrefixedDecoder(),
      authenticated: false,
      principal: { role: "root" },
      clientId: "",
      clientKind: "internal",
    };
    this.connections.add(conn);

    conn.helloTimer = setTimeout(() => {
      if (!conn.authenticated) {
        this.send(conn, {
          type: "error",
          code: "hello_timeout",
          message: "Authentication handshake timed out",
        });
        socket.destroy();
      }
    }, HELLO_TIMEOUT_MS);

    socket.on("data", (chunk) => {
      let frames: unknown[];
      try {
        frames = conn.decoder.push(chunk);
      } catch (err) {
        const code = err instanceof ManagedPtyError ? err.code : "protocol_error";
        this.send(conn, {
          type: "error",
          code,
          message: err instanceof Error ? err.message : code,
        });
        socket.destroy();
        return;
      }

      for (const raw of frames) {
        void this.dispatchFrame(conn, raw as ClientMessage);
      }
    });

    const cleanup = () => {
      if (conn.helloTimer) {
        clearTimeout(conn.helloTimer);
        conn.helloTimer = undefined;
      }
      this.connections.delete(conn);
      if (conn.authenticated && conn.clientId) {
        // Disconnect detaches viewer & releases control lease while keeping PTYs alive!
        this.manager.disconnectClient(conn.clientId);
        this.board.cancelWaitersForClient(conn.clientId);
      }
    };

    socket.once("close", cleanup);
    socket.once("error", () => {
      socket.destroy();
    });
  }

  private detachRevokedMemberSubscriptions(ptyId: string): void {
    for (const conn of this.connections) {
      if (
        conn.authenticated &&
        conn.principal.role === "member" &&
        conn.principal.actorPtyId === ptyId &&
        conn.clientId
      ) {
        this.manager.disconnectClient(conn.clientId);
        this.board.cancelWaitersForClient(conn.clientId);
      }
    }
  }

  private send(conn: ClientConnection, message: ServerMessage): boolean {
    if (conn.socket.destroyed || !conn.socket.writable) return false;
    if (conn.socket.writableLength > MAX_SOCKET_BACKPRESSURE_BYTES) {
      conn.socket.destroy();
      return false;
    }
    let encoded: Buffer;
    try {
      encoded = encodeLengthPrefixed(message);
    } catch (err) {
      if (err instanceof ManagedPtyError && err.code === "frame_too_large") {
        const requestId =
          "requestId" in message && typeof message.requestId === "string"
            ? message.requestId
            : undefined;
        if (requestId && message.type !== "error") {
          try {
            conn.socket.write(
              encodeLengthPrefixed({
                type: "error",
                requestId,
                code: "frame_too_large",
                message: err.message,
              }),
            );
            return false;
          } catch {
            // Fall through to destroy if fallback error frame cannot be written
          }
        } else {
          return false;
        }
      }
      conn.socket.destroy();
      return false;
    }
    try {
      conn.socket.write(encoded);
      return true;
    } catch {
      conn.socket.destroy();
      return false;
    }
  }

  private async withLaunchLock<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    while (this.launchLocks.has(key)) {
      await this.launchLocks.get(key);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.launchLocks.set(key, gate);
    try {
      return await fn();
    } finally {
      if (this.launchLocks.get(key) === gate) {
        this.launchLocks.delete(key);
      }
      release();
    }
  }

  private async dispatchFrame(conn: ClientConnection, msg: ClientMessage): Promise<void> {
    if (!conn.authenticated) {
      if (
        msg.type !== "hello" ||
        msg.protocolVersion !== MANAGED_PTY_PROTOCOL_VERSION ||
        typeof msg.clientId !== "string" ||
        !msg.clientId.trim()
      ) {
        this.send(conn, {
          type: "error",
          code: "unauthorized",
          message: "Invalid hello handshake or token",
        });
        conn.socket.destroy();
        return;
      }

      const hasRootToken = typeof msg.token === "string" && msg.token.length > 0;
      const hasScopedToken = typeof msg.scopedToken === "string" && msg.scopedToken.length > 0;
      if (hasRootToken === hasScopedToken) {
        this.send(conn, {
          type: "error",
          code: "unauthorized",
          message: "Invalid hello handshake or token",
        });
        conn.socket.destroy();
        return;
      }

      if (hasRootToken) {
        if (!tokenEquals(this.token, msg.token!)) {
          this.send(conn, {
            type: "error",
            code: "unauthorized",
            message: "Invalid hello handshake or token",
          });
          conn.socket.destroy();
          return;
        }
        conn.principal = { role: "root" };
      } else {
        const auth = this.ownershipAuth.authenticateScopedToken(msg.scopedToken);
        if (auth.status === "revoked") {
          this.send(conn, {
            type: "error",
            code: "auth_token_revoked",
            message: "Scoped member token has been revoked",
          });
          conn.socket.destroy();
          return;
        }
        if (auth.status !== "ok") {
          this.send(conn, {
            type: "error",
            code: "unauthorized",
            message: "Invalid hello handshake or token",
          });
          conn.socket.destroy();
          return;
        }
        conn.principal = auth.principal;
      }

      conn.authenticated = true;
      conn.clientId = `${msg.clientId.trim()}:${randomUUID().slice(0, 8)}`;
      conn.clientKind = msg.clientKind ?? "internal";
      if (conn.principal.role === "member") {
        // Always derive board principal context strictly from the verified MemberPrincipal
        // and ignore any caller-supplied hello.principal to prevent role/scope/handle spoofing.
        const memberScopeId = conn.principal.rootWorkspaceId
          ? (this.deriveBoardScopeId(conn.principal.rootWorkspaceId) ??
            `ws:${conn.principal.rootWorkspaceId}`)
          : undefined;
        conn.boardPrincipal = {
          role: "member",
          ...(memberScopeId ? { scopeId: memberScopeId } : {}),
          ...(conn.principal.actorHandle ? { handle: conn.principal.actorHandle } : {}),
        };
      } else if (
        msg.principal &&
        typeof msg.principal === "object" &&
        !Array.isArray(msg.principal)
      ) {
        conn.boardPrincipal = {
          ...(msg.principal.role ? { role: msg.principal.role } : {}),
          ...(typeof msg.principal.accountKey === "string" && msg.principal.accountKey.trim()
            ? { accountKey: msg.principal.accountKey.trim().toLowerCase() }
            : {}),
          ...(typeof msg.principal.scopeId === "string" && msg.principal.scopeId.trim()
            ? { scopeId: msg.principal.scopeId.trim() }
            : {}),
          ...(typeof msg.principal.handle === "string" && msg.principal.handle.trim()
            ? { handle: msg.principal.handle.trim() }
            : {}),
        };
      }
      if (conn.helloTimer) {
        clearTimeout(conn.helloTimer);
        conn.helloTimer = undefined;
      }
      const verifiedActorHandle =
        conn.principal.role === "member" ? this.resolveVerifiedBoardHandle(conn) : undefined;
      this.send(conn, {
        type: "hello_ack",
        protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
        daemonId: this.daemonId,
        pid: process.pid,
        startedAt: this.startedAt,
        daemonVersion: this.daemonVersion,
        capabilities: [...this.capabilities],
        principalRole: conn.principal.role,
        ...(conn.principal.role === "member"
          ? {
              actorPtyId: conn.principal.actorPtyId,
              ...(verifiedActorHandle ? { actorHandle: verifiedActorHandle } : {}),
            }
          : {}),
      });
      return;
    }

    const requestId =
      "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;

    try {
      // Enforce ownership-tree authorization strictly BEFORE controller-lease fencing
      // and RPC dispatch so unauthorized members always get deterministic ownership/auth errors.
      switch (msg.type) {
        case "daemon.status":
        case "daemon.retire_if_idle":
        case "daemon.shutdown":
          this.ownershipAuth.authorizeOperation(conn.principal, "admin");
          break;
        case "pty.list":
        case "pty.list_resumable":
        case "pty.probe_occupancy":
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          break;
        case "pty.inspect":
        case "pty.read_screen":
        case "pty.detach":
        case "pty.credit":
        case "pty.resync":
          this.ownershipAuth.authorizeOperation(conn.principal, "read", msg.ptyId);
          break;
        case "pty.attach": {
          const attachMode = msg.mode ?? "observe";
          this.ownershipAuth.authorizeOperation(
            conn.principal,
            attachMode !== "observe" ? "mutate" : "read",
            msg.ptyId,
          );
          if (attachMode !== "observe" && attachMode !== "control") {
            throw new ManagedPtyError(
              "invalid_mode",
              `Unsupported attach mode: ${String(msg.mode)}`,
            );
          }
          break;
        }
        case "pty.set_mode": {
          this.ownershipAuth.authorizeOperation(
            conn.principal,
            msg.mode !== "observe" ? "mutate" : "read",
            msg.ptyId,
          );
          if (msg.mode !== "observe" && msg.mode !== "control") {
            throw new ManagedPtyError(
              "invalid_mode",
              `Unsupported attach mode: ${String(msg.mode)}`,
            );
          }
          break;
        }
        case "pty.input":
        case "pty.resize":
        case "pty.send_prompt":
        case "pty.put_attachment":
        case "pty.interrupt":
        case "pty.stop":
        case "pty.update_metadata":
          if (msg.type === "pty.stop" && msg.forceCleanupWorkspace === true) {
            this.ownershipAuth.authorizeOperation(conn.principal, "admin");
          }
          this.ownershipAuth.authorizeOperation(conn.principal, "mutate", msg.ptyId);
          break;
        case "pty.set_theme":
          this.ownershipAuth.authorizeOperation(
            conn.principal,
            msg.ptyId === undefined ? "admin" : "mutate",
            msg.ptyId,
          );
          break;
        case "pty.cleanup_workspace":
          if (msg.force === true) {
            this.ownershipAuth.authorizeOperation(conn.principal, "admin");
          }
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          break;
        case "pty.spawn":
        case "pty.launch_session":
        case "pty.get_ownership_tree":
        case "pty.list_workspaces":
        case "board.register_member":
        case "board.post":
        case "board.read":
        case "board.wait":
        case "board.status":
        case "board.list_scopes":
        case "board.sync_session_directory":
        case "board.resolve":
        case "board.read_session":
        case "board.wake_session":
        case "board.leader_status":
        case "board.leader_handover":
        case "board.leader_step_down":
        case "board.peer_rpc":
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          break;
        default:
          break;
      }

      if (
        msg.type === "pty.send_prompt" ||
        msg.type === "pty.put_attachment" ||
        msg.type === "pty.interrupt" ||
        msg.type === "pty.stop"
      ) {
        const owner = this.manager.inspect(msg.ptyId).controllerId;
        const subMode = this.manager.getSubscriberMode(conn.clientId, msg.ptyId);
        const isMobileRelay = conn.clientKind === "mobile_relay";

        if (msg.type === "pty.stop") {
          // Destructive stop stays strictly controller-fenced: never let observers or
          // non-owners terminate a PTY while another client holds control.
          if ((owner && owner !== conn.clientId) || subMode === "observe") {
            throw new ManagedPtyError("controller_changed");
          }
        } else if (isMobileRelay) {
          // Mobile relay shares the running PTY semantically with PC without seizing
          // controllerId or viewport geometry. Explicitly attached read-only observers
          // remain blocked for attachments/interrupts; send_prompt also supports downgraded
          // hub-bridge links so mobile chat keeps working after PC takeover.
          if (msg.type !== "pty.send_prompt" && subMode === "observe") {
            throw new ManagedPtyError("controller_changed");
          }
        } else {
          if (owner && owner !== conn.clientId) {
            throw new ManagedPtyError("controller_changed");
          }
          if (subMode === "observe") {
            throw new ManagedPtyError(
              "observer_input_forbidden",
              "Read-only observer cannot mutate PTY; claim control mode first",
            );
          }
        }
      }
      switch (msg.type) {
        case "daemon.status": {
          const all = this.manager.list({ includeExited: true });
          const runningCount = all.filter((p) => p.state === "running").length;
          this.send(conn, {
            type: "ok",
            requestId: msg.requestId,
            data: {
              protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
              daemonId: this.daemonId,
              daemonVersion: this.daemonVersion,
              capabilities: [...this.capabilities],
              pid: process.pid,
              startedAt: this.startedAt,
              socketPath: this.paths.socketPath,
              clientCount: this.connections.size,
              runningPtyCount: runningCount,
              totalPtyCount: all.length,
            },
          });
          return;
        }

        case "daemon.retire_if_idle": {
          const running = this.manager.list({ includeExited: false });
          if (running.length > 0) {
            const data: DaemonRetireIfIdleResult = {
              retired: false,
              runningPtyCount: running.length,
              reason: "active_ptys_running",
            };
            this.send(conn, { type: "ok", requestId: msg.requestId, data });
            return;
          }
          const data: DaemonRetireIfIdleResult = {
            retired: true,
            runningPtyCount: 0,
          };
          this.send(conn, { type: "ok", requestId: msg.requestId, data });
          setImmediate(() => {
            void this.stop();
          });
          return;
        }

        case "daemon.shutdown": {
          const running = this.manager.list({ includeExited: false });
          if (running.length > 0 && !msg.forceStopPtys) {
            throw new ManagedPtyError(
              "active_ptys_running",
              `${running.length} hosted PTY(s) still running; pass forceStopPtys: true to stop them`,
            );
          }
          this.send(conn, {
            type: "ok",
            requestId: msg.requestId,
            data: { stopping: true, stoppedPtys: running.length },
          });
          setImmediate(() => {
            void this.stop();
          });
          return;
        }

        case "pty.spawn": {
          rejectClientObservation(msg.metadata);
          if (Object.hasOwn(msg, "pa")) {
            throw new ManagedPtyError("ownership_permission_denied", "Raw terminals cannot acquire a local lead role");
          }
          const spawnPlan = this.ownershipAuth.validateSpawn(conn.principal, {
            ownership: msg.ownership,
            metadataWorkspaceId: msg.metadata?.workspaceId,
            isLaunchSession: false,
          });
          this.assertMemberSpawnCwdAllowed(conn.principal, msg.cwd);
          const requestedIsolation =
            msg.workspaceIsolation !== undefined
              ? validateWorkspaceIsolationRequest(msg.workspaceIsolation)
              : undefined;
          rejectRawResume(msg.command, msg.args);
          let sanitizedSpawnMeta = msg.metadata;
          if (conn.principal.role === "member" && sanitizedSpawnMeta) {
            const {
              workspaceRoot: _dropWsRoot,
              conversationId: _dropConvId,
              sidebarOrder: _dropOrder,
              workspaceName: _dropWsName,
              nativeSessionId: _dropNativeId,
              ...restMeta
            } = sanitizedSpawnMeta;
            sanitizedSpawnMeta = restMeta;
          }
          const summary = await this.spawnWithWorkspace(conn.principal, spawnPlan, requestedIsolation, {
            command: msg.command,
            args: msg.args,
            cwd: msg.cwd,
            envOverrides: msg.envOverrides,
            cols: msg.cols,
            rows: msg.rows,
            scrollback: msg.scrollback,
            theme: msg.theme !== undefined ? validateTerminalTheme(msg.theme) : this.defaultTheme,
            metadata: sanitizedSpawnMeta,
          });
          await this.projectPtySpawnToBoard(summary);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: summary });
          return;
        }

        case "pty.launch_session": {
          rejectClientObservation(msg.metadata);
          const lead = planLocalLead(msg, conn.principal.role === "root",
            this.capabilities.includes(PA_HARNESS_CAPABILITY) ? this.localLead : undefined);
          if (conn.principal.role === "member" && msg.commandOverride !== undefined) {
            throw new ManagedPtyError(
              "ownership_permission_denied",
              "Member principals cannot specify commandOverride",
            );
          }
          const reuseExisting = msg.reuseExisting !== false;
          const spawnPlan = this.ownershipAuth.validateSpawn(conn.principal, {
            ownership: lead?.ownership ?? msg.ownership,
            metadataWorkspaceId: lead?.workspace ?? msg.metadata?.workspaceId,
            localLead: Boolean(lead),
            permissionMode: msg.permissionMode,
            engine: msg.engine,
            isLaunchSession: true,
            deferActiveHandleCheck: reuseExisting && Boolean(msg.nativeSessionId),
          });
          this.assertMemberSpawnCwdAllowed(conn.principal, msg.cwd);
          let incomingLaunchMeta = msg.metadata;
          if (conn.principal.role === "member" && incomingLaunchMeta) {
            const {
              workspaceRoot: _dropWsRoot,
              conversationId: _dropConvId,
              sidebarOrder: _dropOrder,
              workspaceName: _dropWsName,
              ...restLaunchMeta
            } = incomingLaunchMeta;
            incomingLaunchMeta = restLaunchMeta;
          }
          const effectiveMetadata =
            incomingLaunchMeta || conn.principal.role === "member"
              ? {
                  ...(incomingLaunchMeta ?? {}),
                  ...(spawnPlan.effectiveWorkspaceId !== undefined
                    ? { workspaceId: spawnPlan.effectiveWorkspaceId }
                    : conn.principal.role === "member"
                      ? { workspaceId: undefined }
                      : {}),
                }
              : undefined;
          if (effectiveMetadata && effectiveMetadata.workspaceId === undefined) {
            delete effectiveMetadata.workspaceId;
          }
          const requestedIsolation =
            msg.workspaceIsolation !== undefined
              ? validateWorkspaceIsolationRequest(msg.workspaceIsolation)
              : undefined;
          const requestedIsolationMode: WorkspaceIsolationMode =
            requestedIsolation?.mode ?? "inherit";

          const effectivePermissionMode =
            msg.permissionMode ??
            (conn.principal.role === "member" && spawnPlan.accessProfile === "workspace_write"
              ? "default"
              : undefined);
          const spec = resolveAgentLaunchSpec({
            engine: msg.engine,
            cwd: lead?.pa.botDir ?? msg.cwd,
            mode: msg.mode,
            // Claude Code runs a new session under the ID that it is given.
            nativeSessionId: msg.nativeSessionId ??
              (msg.engine === "claude" && msg.mode !== "resume" && !msg.commandOverride ? randomUUID() : undefined),
            model: msg.model,
            permissionMode: effectivePermissionMode,
            ...(spawnPlan.hasExplicitOwnership || conn.principal.role === "member"
              ? { accessProfile: spawnPlan.accessProfile }
              : {}),
            reasoningEffort: msg.reasoningEffort,
            serviceTier: msg.serviceTier,
            commandOverride: msg.commandOverride,
            metadata: effectiveMetadata,
          });
          if (conn.clientKind === "mobile_relay") skipCodexUpdateMenu(spec);
          const mode = msg.mode ?? "new";
          const checkOccupancy = msg.checkOccupancy !== false;
          const lockKey = spec.metadata.nativeSessionId
            ? `${spec.engine}\0${spec.metadata.nativeSessionId}`
            : null;

          const result = await this.withLaunchLock(lockKey, async (): Promise<LaunchSessionResult> => {
            this.ownershipAuth.assertPrincipalActive(conn.principal);
            const running = this.manager.list({ includeExited: false });
            const requestedCanonicalCwd = canonicalizeCwd(spec.cwd);

            const checkReuse = (existing: (typeof running)[number]) => {
              if (lead || existing.metadata.paRole) {
                throw new ManagedPtyError("ownership_permission_denied", "A local lead cannot be reused as a terminal");
              }
              const existingIso = existing.metadata.workspaceIsolation;
              const existingMode: WorkspaceIsolationMode = existingIso?.mode ?? "inherit";
              if (existingMode !== requestedIsolationMode) {
                throw new ManagedPtyError(
                  "workspace_isolation_mismatch",
                  `Existing PTY uses workspace isolation '${existingMode}' instead of requested '${requestedIsolationMode}'`,
                );
              }
              if (
                requestedIsolation?.branchName &&
                existingIso?.branchName &&
                existingIso.branchName !== requestedIsolation.branchName
              ) {
                throw new ManagedPtyError(
                  "workspace_isolation_mismatch",
                  `Existing PTY uses branch '${existingIso.branchName}' instead of requested '${requestedIsolation.branchName}'`,
                );
              }
              const existingMatchCwd =
                existingMode !== "inherit" && existingIso?.requestedCwd
                  ? canonicalizeCwd(existingIso.requestedCwd)
                  : canonicalizeCwd(existing.cwd);
              if (existingMatchCwd !== requestedCanonicalCwd) {
                throw new ManagedPtyError("session_owner_changed");
              }
              if (
                existing.metadata.nativeSessionId &&
                spec.metadata.nativeSessionId &&
                existing.metadata.nativeSessionId !== spec.metadata.nativeSessionId
              ) {
                throw new ManagedPtyError("session_owner_changed");
              }
              const existingRec = this.ownershipAuth.getRecord(existing.ptyId);
              if (
                conn.principal.role === "member" &&
                !this.ownershipAuth.canReadPty(conn.principal, existing.ptyId)
              ) {
                throw new ManagedPtyError("ownership_cross_workspace_denied");
              }
              const existingOwnerPtyId =
                existing.metadata.ownership?.ownerPtyId ?? existingRec?.ownerPtyId;
              if (existingOwnerPtyId !== spawnPlan.ownerPtyId) {
                throw new ManagedPtyError("session_owner_changed");
              }
              const existingRootWs =
                existing.metadata.ownership?.rootWorkspaceId ??
                existingRec?.rootWorkspaceId ??
                existing.metadata.workspaceId;
              const requestedRootWs = spawnPlan.rootWorkspaceId ?? spec.metadata.workspaceId;
              const existingWs = existing.metadata.workspaceId;
              const requestedWs = spec.metadata.workspaceId;
              const hasExplicitIsolationScope = Boolean(
                spawnPlan.rootWorkspaceId || spawnPlan.ownerPtyId || spawnPlan.handle,
              );
              if (existingWs !== requestedWs) {
                const existingBench = Boolean(existingWs?.startsWith("bench-"));
                const requestedBench = Boolean(requestedWs?.startsWith("bench-"));
                if (existingBench && requestedBench) {
                  throw new ManagedPtyError("session_owner_changed");
                }
                if (existingBench && !requestedWs) {
                  if (conn.clientKind !== "mobile_relay" || hasExplicitIsolationScope) {
                    throw new ManagedPtyError("session_owner_changed");
                  }
                } else if (!existingWs && requestedBench) {
                  if (existingRec?.rootWorkspaceId && existingRec.rootWorkspaceId !== requestedRootWs) {
                    throw new ManagedPtyError("session_owner_changed");
                  }
                } else {
                  throw new ManagedPtyError("session_owner_changed");
                }
              } else if (
                (hasExplicitIsolationScope || existingRec?.hasExplicitOwnership) &&
                existingRootWs !== requestedRootWs
              ) {
                const allowMobileBenchReuse =
                  conn.principal.role === "root" &&
                  conn.clientKind === "mobile_relay" &&
                  !hasExplicitIsolationScope &&
                  Boolean(existingRootWs?.startsWith("bench-")) &&
                  !requestedRootWs;
                if (!allowMobileBenchReuse) {
                  throw new ManagedPtyError("session_owner_changed");
                }
              }
              if (
                spawnPlan.handle !== undefined &&
                existing.metadata.ownership?.handle !== spawnPlan.handle
              ) {
                throw new ManagedPtyError("session_owner_changed");
              }
              const existingIsReadOnly =
                existing.metadata.ownership !== undefined
                  ? existing.metadata.ownership.accessProfile === "read_only"
                  : existingRec?.accessProfile === "read_only" ||
                    (spec.engine === "codex" && hasCodexReadOnlySandbox(existing.args));
              if (
                (msg.ownership?.accessProfile === "read_only" ||
                  (conn.principal.role === "member" && spawnPlan.accessProfile === "read_only")) &&
                (!existingIsReadOnly ||
                  (spec.engine === "codex" && !hasCodexReadOnlySandbox(existing.args)))
              ) {
                throw new ManagedPtyError(
                  "access_profile_escalation_denied",
                  "Cannot reuse non-read-only PTY for read_only access profile",
                );
              }
              if (msg.permissionMode === "read-only" && !hasCodexReadOnlySandbox(existing.args)) {
                throw new ManagedPtyError("unsupported_permission");
              }
            };

            if (
              reuseExisting &&
              !(mode === "resume" && checkOccupancy) &&
              spec.metadata.nativeSessionId
            ) {
              const existing = running.find((s) => {
                if (
                  s.metadata.engine !== spec.engine ||
                  s.metadata.nativeSessionId !== spec.metadata.nativeSessionId
                ) {
                  return false;
                }
                // Never mistakenly reuse an "inherit" PTY when caller explicitly asked for "share" or "branch" isolation.
                const existingMode: WorkspaceIsolationMode =
                  s.metadata.workspaceIsolation?.mode ?? "inherit";
                if (requestedIsolationMode !== "inherit" && existingMode !== requestedIsolationMode) {
                  return false;
                }
                return true;
              });
              if (existing) {
                checkReuse(existing);
                return {
                  summary: existing,
                  created: false,
                  reused: true,
                  attachmentStyle: spec.attachmentStyle,
                  ...(existing.metadata.workspaceIsolation
                    ? { workspaceIsolation: existing.metadata.workspaceIsolation }
                    : {}),
                };
              }
            }

            let occupancy: SessionOccupancyReport | undefined;
            if (mode === "resume" && spec.metadata.nativeSessionId && checkOccupancy) {
              occupancy = await probeSessionOccupancy({
                engine: spec.engine,
                nativeSessionId: spec.metadata.nativeSessionId,
                managedPtys: running,
                deps: this.occupancyDeps,
              });
              this.ownershipAuth.assertPrincipalActive(conn.principal);
              if (hasOccupancyProbeFailure(occupancy.notes)) {
                throw new ManagedPtyError(
                  "occupancy_unconfirmed",
                  `Unable to confirm occupancy for session ${spec.metadata.nativeSessionId}: ${(occupancy.notes ?? []).join(", ")}`,
                );
              }
              if (occupancy.state === "external_occupied") {
                throw new ManagedPtyError(
                  "session_externally_occupied",
                  `Session ${spec.metadata.nativeSessionId} is currently held by an external process`,
                );
              }
              if (occupancy.state === "dual_conflict") {
                throw new ManagedPtyError(
                  "session_dual_conflict",
                  `Session ${spec.metadata.nativeSessionId} is currently held by multiple processes`,
                );
              }
              if (occupancy.state === "managed_here") {
                if (!reuseExisting) {
                  throw new ManagedPtyError(
                    "session_already_running",
                    `Session ${spec.metadata.nativeSessionId} is already running in a managed PTY`,
                  );
                }
                const holderPtyId = occupancy.holders.find((h) => h.kind === "managed_pty")?.ptyId;
                const latestRunning = this.manager.list({ includeExited: false });
                const existing = holderPtyId
                  ? latestRunning.find((s) => s.ptyId === holderPtyId)
                  : undefined;
                if (existing) {
                  checkReuse(existing);
                  return {
                    summary: existing,
                    created: false,
                    reused: true,
                    attachmentStyle: spec.attachmentStyle,
                    occupancy,
                    ...(existing.metadata.workspaceIsolation
                      ? { workspaceIsolation: existing.metadata.workspaceIsolation }
                      : {}),
                  };
                }
                throw new ManagedPtyError(
                  "session_already_running",
                  `Session ${spec.metadata.nativeSessionId} is already held by a managed PTY`,
                );
              }
            }

            // Live targets returned above. An idle target is still external
            // without a native creation record, even with occupancy disabled.
            // The same goes for a new launch with the ID of a stored session: Pi
            // continues it, and Claude Code accepts the ID again in another folder.
            const launchId = spec.metadata.nativeSessionId;
            if (launchId && (mode === "resume" || ((spec.engine === "claude" || spec.engine === "pi") &&
                nativeTranscriptExists(spec.engine, launchId, this.transcriptReaderDirs)))) {
              this.creations.require(spec.engine, launchId);
            }
            // Launch through the user's provider preflight on macOS. Never type
            // into a shell or interpolate a model, path or session id as code.
            const preparedLead = lead && prepareLocalLead(lead, {
              nodeBinPath: this.nodeBinPath,
              existingArgs: spec.args,
              supportsCodexNoDaemon: lead.engine === "codex" && this.checkCodexNoDaemonSupport(spec.command),
              supportsPiMcpConfig: lead.engine === "pi" && this.supportsPiMcpConfig(spec.command),
            });
            const launchCmd = this.buildEngineSpawnCommandAndArgs(spec, msg.commandOverride, preparedLead?.args);
            const summary = await this.spawnWithWorkspace(conn.principal, spawnPlan, requestedIsolation, {
              command: launchCmd.command,
              args: launchCmd.args,
              cwd: preparedLead?.cwd ?? spec.cwd,
              cols: msg.cols,
              rows: msg.rows,
              scrollback: msg.scrollback,
              theme: msg.theme !== undefined ? validateTerminalTheme(msg.theme) : this.defaultTheme,
              metadata: lead ? {
                ...spec.metadata, paRole: true, botDir: lead.pa.botDir, projectPath: lead.pa.projectPath,
                workspaceRoot: lead.pa.projectPath, workspaceId: lead.workspace,
              } : spec.metadata,
            }, preparedLead?.envOverrides);
            if (!lead && mode === "new" && spec.engine !== "shell" && !msg.commandOverride) {
              this.newLaunches.set(summary.ptyId, {
                engine: spec.engine, requested: spec.metadata.nativeSessionId, start: summary.createdAt,
                elsewhere: new Set(),
              });
            }
            const workspaceIsolation = summary.metadata.workspaceIsolation;
            return {
              summary,
              created: true,
              reused: false,
              attachmentStyle: spec.attachmentStyle,
              ...(occupancy ? { occupancy } : {}),
              ...(workspaceIsolation ? { workspaceIsolation } : {}),
            };
          });
          if (result.created) {
            await this.projectPtySpawnToBoard(result.summary);
          }
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "pty.probe_occupancy": {
          const engine = typeof msg.engine === "string" ? msg.engine.trim() : "";
          const nativeSessionId =
            typeof msg.nativeSessionId === "string" ? msg.nativeSessionId.trim() : "";
          if (!engine || !nativeSessionId) {
            throw new ManagedPtyError("invalid_args", "engine and nativeSessionId are required");
          }
          // Pass ALL running managed PTYs so cross-workspace managed PTYs are attributed
          // to this daemon instead of leaking PID/cmdline as external_cli, then redact any
          // hidden cross-workspace managed holders before responding to a member caller.
          const allRunningPtys = this.manager.list({ includeExited: false });
          const rawReport: SessionOccupancyReport = await probeSessionOccupancy({
            engine,
            nativeSessionId,
            managedPtys: allRunningPtys,
            deps: this.occupancyDeps,
          });
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          const report: SessionOccupancyReport =
            conn.principal.role === "root"
              ? rawReport
              : {
                  ...rawReport,
                  holders: rawReport.holders.map((holder) =>
                    holder.kind === "managed_pty" &&
                    (!holder.ptyId || !this.ownershipAuth.canReadPty(conn.principal, holder.ptyId))
                      ? { kind: "managed_pty", source: "managed_pty_redacted" }
                      : holder,
                  ),
                };
          this.send(conn, { type: "ok", requestId: msg.requestId, data: report });
          return;
        }

        case "pty.list_resumable": {
          const allEntries = this.resumeJournal.list();
          const entries =
            conn.principal.role === "root"
              ? allEntries
              : allEntries.filter(
                  (entry) =>
                    this.ownershipAuth.canReadPty(conn.principal, entry.ptyId) ||
                    (conn.principal.role === "member" &&
                      conn.principal.rootWorkspaceId !== undefined &&
                      entry.workspaceId === conn.principal.rootWorkspaceId),
                );
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { entries } });
          return;
        }

        case "pty.list": {
          const sessions = this.manager
            .list({ includeExited: msg.includeExited })
            .filter((s) => this.ownershipAuth.canReadPty(conn.principal, s.ptyId));
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { sessions } });
          return;
        }

        case "pty.get_ownership_tree": {
          const tree = this.ownershipAuth.getOwnershipTree(conn.principal, msg.rootWorkspaceId);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: tree });
          return;
        }

        case "pty.inspect": {
          let summary = this.manager.inspect(msg.ptyId);
          if (
            summary.state === "running" &&
            summary.metadata.engine === "codex" &&
            !summary.metadata.nativeSessionId &&
            typeof summary.pid === "number" &&
            summary.pid > 0
          ) {
            await this.reconcileOnce();
            summary = this.manager.inspect(msg.ptyId);
          }
          this.send(conn, { type: "ok", requestId: msg.requestId, data: summary });
          return;
        }

        case "pty.attach": {
          let revokedDuringAttach = false;
          await this.manager.attach({
            requestId: msg.requestId,
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            mode: msg.mode,
            takeover: msg.takeover,
            cols: msg.cols,
            rows: msg.rows,
            historyLines: msg.historyLines,
            lastOffset: msg.lastOffset,
            sink: (event) => {
              if (conn.principal.role === "member") {
                try {
                  this.ownershipAuth.assertPrincipalActive(conn.principal);
                } catch {
                  revokedDuringAttach = true;
                  return false;
                }
              }
              return this.send(conn, event);
            },
          });
          if (revokedDuringAttach) {
            this.manager.disconnectClient(conn.clientId);
            throw new ManagedPtyError(
              "auth_token_revoked",
              "Scoped member token has been revoked or actor PTY is no longer running",
            );
          }
          try {
            this.ownershipAuth.assertPrincipalActive(conn.principal);
          } catch (err) {
            this.manager.disconnectClient(conn.clientId);
            throw err;
          }
          return;
        }

        case "pty.detach": {
          this.manager.detach(conn.clientId, msg.ptyId, msg.attachEpoch);
          this.send(conn, { type: "ok", requestId: msg.requestId });
          return;
        }

        case "pty.set_mode": {
          const result = await this.manager.setMode({
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            attachEpoch: msg.attachEpoch,
            mode: msg.mode,
            takeover: msg.takeover,
            cols: msg.cols,
            rows: msg.rows,
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "pty.input": {
          const result = await this.manager.input({
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            attachEpoch: msg.attachEpoch,
            seq: msg.seq,
            dataBase64: msg.dataBase64,
          });
          if (result.accepted) {
            this.projectHumanInputToBoard(msg.ptyId, "input");
          }
          if (msg.requestId) {
            this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          }
          return;
        }

        case "pty.send_prompt": {
          const result = await this.manager.sendPrompt({
            requestId: msg.requestId,
            ptyId: msg.ptyId,
            text: msg.text,
            submit: msg.submit,
            bracketedPaste: msg.bracketedPaste,
            attachments: msg.attachments,
            controllerFence: conn.clientKind !== "mobile_relay",
          });
          if (result.ok) {
            this.projectHumanInputToBoard(msg.ptyId, "send_prompt");
          }
          this.send(conn, {
            type: "pty.prompt_ack",
            requestId: msg.requestId,
            ptyId: msg.ptyId,
            ok: result.ok,
            ...(result.error ? { error: result.error } : {}),
          });
          return;
        }

        case "pty.put_attachment": {
          const summary = this.manager.inspect(msg.ptyId);
          if (summary.state !== "running") {
            throw new ManagedPtyError("pty_exited", "PTY has exited");
          }
          const staged: PutAttachmentResult = this.attachments.stage({
            ptyId: msg.ptyId,
            filename: msg.filename,
            mimeType: msg.mimeType,
            dataBase64: msg.dataBase64,
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: staged });
          return;
        }

        case "pty.interrupt": {
          const result: InterruptPtyResult = await this.manager.interrupt({
            ptyId: msg.ptyId,
            strategy: msg.strategy,
            waitForIdleMs: msg.waitForIdleMs,
            controllerFence: conn.clientKind !== "mobile_relay",
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "pty.resize": {
          const result = this.manager.resize({
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            attachEpoch: msg.attachEpoch,
            cols: msg.cols,
            rows: msg.rows,
          });
          if (msg.requestId) {
            this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          }
          return;
        }

        case "pty.credit": {
          this.manager.credit({
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            attachEpoch: msg.attachEpoch,
            ackOffset: msg.ackOffset,
          });
          return;
        }

        case "pty.resync": {
          await this.manager.requestResync({
            clientId: conn.clientId,
            ptyId: msg.ptyId,
            attachEpoch: msg.attachEpoch,
            historyLines: msg.historyLines,
          });
          if (msg.requestId) {
            this.send(conn, { type: "ok", requestId: msg.requestId });
          }
          return;
        }

        case "pty.read_screen": {
          const lines = await this.manager.readScreen(msg.ptyId, msg.lines);
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { lines } });
          return;
        }

        case "pty.update_metadata": {
          rejectClientObservation(msg.patch);
          if (this.ownershipAuth.getRecord(msg.ptyId)?.localLead && msg.patch) {
            const current = this.manager.inspect(msg.ptyId).metadata;
            for (const key of ["workspaceRoot", "workspaceId", "engine"] as const) {
              if (Object.hasOwn(msg.patch, key) && msg.patch[key] !== current[key]) {
                throw new ManagedPtyError("ownership_permission_denied", "Local lead context is fixed at launch");
              }
            }
          }
          if (conn.principal.role === "member" && msg.patch && typeof msg.patch === "object") {
            for (const forbiddenKey of MEMBER_FORBIDDEN_METADATA_PATCH_KEYS) {
              if (Object.hasOwn(msg.patch, forbiddenKey)) {
                throw new ManagedPtyError(
                  "ownership_permission_denied",
                  `Member cannot modify metadata.${forbiddenKey}`,
                );
              }
            }
          }
          if (
            conn.principal.role === "member" &&
            Object.hasOwn(msg.patch, "workspaceId") &&
            msg.patch.workspaceId !== conn.principal.rootWorkspaceId
          ) {
            throw new ManagedPtyError(
              "ownership_cross_workspace_denied",
              "Member cannot reassign descendant workspaceId outside its workspace scope",
            );
          }
          this.suppressAutoBoardMetaProjection.add(msg.ptyId);
          let summary: PtySummary;
          try {
            summary = this.manager.updateMetadata(msg.ptyId, msg.patch);
          } finally {
            this.suppressAutoBoardMetaProjection.delete(msg.ptyId);
          }
          if (msg.patch && typeof summary.metadata.workspaceId === "string") {
            const updatedIso = this.workspaceProvisioner.setOwnerWorkspaceId(
              msg.ptyId,
              summary.metadata.workspaceId,
            );
            if (updatedIso) {
              summary = this.manager.setWorkspaceIsolation(msg.ptyId, updatedIso);
            }
          }
          if (summary.state === "running") {
            await this.projectPtyMetadataUpdateToBoard(summary);
          }
          this.send(conn, { type: "ok", requestId: msg.requestId, data: summary });
          return;
        }

        case "pty.set_theme": {
          const normalized = validateTerminalTheme(msg.theme);
          if (msg.ptyId !== undefined) {
            if (typeof msg.ptyId !== "string" || !msg.ptyId.trim()) {
              throw new ManagedPtyError("invalid_args", "ptyId must be a non-empty string");
            }
            const targetId = msg.ptyId;
            const owner = this.manager.inspect(targetId).controllerId;
            const subMode = this.manager.getSubscriberMode(conn.clientId, targetId);
            if (owner && owner !== conn.clientId) {
              throw new ManagedPtyError("controller_changed");
            }
            if (subMode === "observe") {
              throw new ManagedPtyError(
                "observer_input_forbidden",
                "Read-only observer cannot mutate PTY theme; claim control mode first",
              );
            }
            const result = this.manager.setTheme(normalized, targetId);
            this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
            return;
          }
          // Global theme sync is restricted to desktop/internal host callers and skips
          // sessions currently controlled by another client or observed read-only by this client.
          if (conn.clientKind !== "desktop" && conn.clientKind !== "internal") {
            throw new ManagedPtyError(
              "observer_input_forbidden",
              "Only desktop/internal clients may update global terminal theme",
            );
          }
          this.defaultTheme = normalized;
          const result = this.manager.setTheme(normalized, undefined, (summary) => {
            if (summary.controllerId && summary.controllerId !== conn.clientId) return false;
            return this.manager.getSubscriberMode(conn.clientId, summary.ptyId) !== "observe";
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "pty.stop": {
          const bound = this.ptyBoardBindings.get(msg.ptyId);
          if (bound) bound.explicitStop = true;
          let summary = await this.manager.stop(msg.ptyId, msg.signal);
          this.ownershipAuth.markPtyExited(msg.ptyId);
          this.detachRevokedMemberSubscriptions(msg.ptyId);
          // Non-cascading stop: report still-running direct child helpers without killing them.
          const orphanedHelperPtyIds = this.ownershipAuth.listRunningDirectChildren(msg.ptyId);
          try {
            this.resumeJournal.remove(msg.ptyId);
          } catch {
            // Best-effort cleanup when user explicitly stops a PTY
          }
          let workspaceCleanup: CleanupWorkspaceResult | undefined;
          if (msg.cleanupWorkspace === true) {
            workspaceCleanup = await this.workspaceProvisioner.cleanup({
              ptyId: msg.ptyId,
              force: msg.forceCleanupWorkspace === true,
              isPtyRunning: (id) => this.isPtyRunning(id),
              hasManagedPty: (id) => {
                try {
                  this.manager.inspect(id);
                  return true;
                } catch {
                  return false;
                }
              },
            });
            const updatedState = this.workspaceProvisioner.findByPtyId(msg.ptyId);
            if (updatedState) {
              summary = this.manager.setWorkspaceIsolation(msg.ptyId, updatedState);
            } else if (workspaceCleanup.cleaned && summary.metadata.workspaceIsolation) {
              summary = this.manager.setWorkspaceIsolation(msg.ptyId, {
                ...summary.metadata.workspaceIsolation,
                status: "cleaned",
                cleanedAt: summary.metadata.workspaceIsolation.cleanedAt ?? Date.now(),
              });
            }
          }
          const stopResult: StopPtyResult = {
            ...summary,
            ...(workspaceCleanup ? { workspaceCleanup } : {}),
            ...(orphanedHelperPtyIds.length > 0 ? { orphanedHelperPtyIds } : {}),
          };
          this.send(conn, { type: "ok", requestId: msg.requestId, data: stopResult });
          return;
        }

        case "pty.cleanup_workspace": {
          this.authorizeWorkspaceCleanup(conn.principal, msg.workspaceIsolationId, msg.ptyId);
          const cleanupResult = await this.workspaceProvisioner.cleanup({
            ptyId: msg.ptyId,
            workspaceIsolationId: msg.workspaceIsolationId,
            force: msg.force === true,
            isPtyRunning: (id) => this.isPtyRunning(id),
            hasManagedPty: (id) => {
              try {
                this.manager.inspect(id);
                return true;
              } catch {
                return false;
              }
            },
          });
          const updated = this.workspaceProvisioner.get(cleanupResult.workspaceIsolationId);
          if (updated?.ownerPtyId) {
            try {
              this.manager.setWorkspaceIsolation(updated.ownerPtyId, updated);
            } catch {
              // Exited PTY may be from a prior daemon instance
            }
          } else if (cleanupResult.cleaned) {
            const owner = this.manager
              .list({ includeExited: true })
              .find(
                (s) =>
                  s.metadata.workspaceIsolation?.workspaceIsolationId ===
                    cleanupResult.workspaceIsolationId ||
                  (msg.ptyId && s.ptyId === msg.ptyId && s.metadata.workspaceIsolation),
              );
            if (owner?.metadata.workspaceIsolation) {
              try {
                this.manager.setWorkspaceIsolation(owner.ptyId, {
                  ...owner.metadata.workspaceIsolation,
                  status: "cleaned",
                  cleanedAt: owner.metadata.workspaceIsolation.cleanedAt ?? Date.now(),
                });
              } catch {
                // Ignore concurrent disposal
              }
            }
          }
          this.send(conn, { type: "ok", requestId: msg.requestId, data: cleanupResult });
          return;
        }

        case "pty.list_workspaces": {
          const allWorkspaces = this.workspaceProvisioner.list({
            includeCleaned: msg.includeCleaned,
          });
          const workspaces =
            conn.principal.role === "root"
              ? allWorkspaces
              : allWorkspaces.filter(
                  (ws) =>
                    ws.ownerPtyId !== undefined &&
                    this.ownershipAuth.canReadPty(conn.principal, ws.ownerPtyId),
                );
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { workspaces } });
          return;
        }

        case "board.register_member": {
          if (conn.boardPrincipal?.role === "observer") {
            throw new ManagedPtyError("board_access_denied", "Observer principal cannot register board members");
          }
          const accountKey = this.resolveBoardAccount(conn, msg.accountKey);
          this.assertBoardScopeAccess(conn, msg.scopeId);
          const effectiveRegister = this.enforceMemberBoardRegister(conn, msg, accountKey);
          const requestedPtyId =
            effectiveRegister.binding &&
            typeof effectiveRegister.binding === "object" &&
            typeof effectiveRegister.binding.ptyId === "string"
              ? effectiveRegister.binding.ptyId.trim()
              : undefined;
          if (effectiveRegister.binding?.transport === "managed_pty" && requestedPtyId) {
            // Local PTYs belong to the daemon's workspace projection. Named
            // account stores do not carry an authenticated local PTY mapping.
            const live = this.manager.inspect(requestedPtyId);
            if (
              accountKey !== undefined ||
              live.state !== "running" ||
              this.boardScopeForPty(live) !== effectiveRegister.scopeId ||
              !this.isBoardAgent(live)
            ) {
              throw new ManagedPtyError("board_access_denied", "Invalid board PTY binding");
            }
          }
          const prevBound = requestedPtyId ? this.ptyBoardBindings.get(requestedPtyId) : undefined;
          const replacePlaceholderHandle =
            conn.principal.role === "root" &&
            conn.boardPrincipal?.role !== "member" &&
            prevBound &&
            prevBound.autoDerived &&
            prevBound.scopeId === effectiveRegister.scopeId &&
            prevBound.handle !== effectiveRegister.handle
              ? prevBound.handle
              : undefined;
          const result = await this.board.registerMember(
            {
              ...effectiveRegister,
              ...(accountKey !== undefined ? { accountKey } : {}),
            },
            replacePlaceholderHandle ? { replacePlaceholderHandle } : undefined,
          );
          if (result.member.binding.transport === "managed_pty" && result.member.binding.ptyId) {
            const boundPtyId = result.member.binding.ptyId;
            const existing = this.ptyBoardBindings.get(boundPtyId);
            this.ptyBoardBindings.set(boundPtyId, {
              ...(existing ?? {}),
              scopeId: result.scope.scopeId,
              handle: result.member.handle,
              autoDerived: false,
            });
          }
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.post": {
          if (conn.boardPrincipal?.role === "observer") {
            throw new ManagedPtyError("board_access_denied", "Observer principal cannot post to board");
          }
          const accountKey = this.resolveBoardAccount(conn, msg.accountKey);
          this.assertBoardScopeAccess(conn, msg.scopeId);
          const effectivePost = this.enforceMemberBoardPost(conn, msg);
          if (
            !this._boardCoordinator &&
            (effectivePost.expectedTerm !== undefined ||
              this.board.store.hasPersistedLeaderState(effectivePost.scopeId, accountKey))
          ) {
            this.ensureBoardCoordinator();
          }
          const result = await this.board.post({
            ...effectivePost,
            ...(accountKey !== undefined ? { accountKey } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.read": {
          const accountKey = this.resolveBoardAccount(conn, msg.accountKey);
          this.assertBoardScopeAccess(conn, msg.scopeId);
          const result = this.board.read({
            ...msg,
            ...(accountKey !== undefined ? { accountKey } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.wait": {
          const accountKey = this.resolveBoardAccount(conn, msg.accountKey);
          this.assertBoardScopeAccess(conn, msg.scopeId);
          const effectiveWait = this.enforceMemberBoardWait(conn, msg);
          const result = await this.board.wait(
            {
              ...effectiveWait,
              ...(accountKey !== undefined ? { accountKey } : {}),
            },
            { clientId: conn.clientId },
          );
          this.ownershipAuth.assertPrincipalActive(conn.principal);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.status": {
          const validated = validateBoardStatusInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const discovery = this.computeScopeDiscovery(
            conn,
            validated.scopeId,
            accountKey,
            validated.includeHistory === true,
          );
          let scopeSummary = discovery.status.scope;
          if (conn.principal.role === "member" || conn.boardPrincipal?.role === "member") {
            const actorWsRoot = discovery.actor.actorWorkspaceRoot;
            const selfSession = discovery.sessions.find((s) => s.isSelf);
            let memberScopeTitle = selfSession?.workspaceName;
            if (!memberScopeTitle && discovery.actor.actorPtyId) {
              try {
                memberScopeTitle = sanitizeBoardDisplayText(
                  this.manager.inspect(discovery.actor.actorPtyId).metadata.workspaceName,
                );
              } catch {
                // Actor may have exited concurrently
              }
            }
            if (!memberScopeTitle && actorWsRoot) {
              memberScopeTitle = discovery.sessions.find(
                (s) => s.workspaceRoot === actorWsRoot && Boolean(s.workspaceName),
              )?.workspaceName;
            }
            const {
              title: _dropScopeTitle,
              projectRoot: _dropScopeProjectRoot,
              ...baseScope
            } = discovery.status.scope;
            scopeSummary = {
              ...baseScope,
              ...(memberScopeTitle ? { title: memberScopeTitle } : {}),
              ...(actorWsRoot ? { projectRoot: actorWsRoot } : {}),
              activeMembers: discovery.visibleMembers.filter(
                (m) =>
                  m.state === "working" ||
                  m.state === "idle_alive" ||
                  m.state === "blocked",
              ).length,
              blockedCount: discovery.visibleMembers.filter((m) => m.state === "blocked")
                .length,
              stalledHandles: discovery.status.scope.stalledHandles.filter((h) =>
                discovery.visibleHandles.has(h),
              ),
            };
          }
          const result: BoardStatusResult = {
            scope: scopeSummary,
            members: discovery.visibleMembers,
            sessions: discovery.sessions,
          };
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.sync_session_directory": {
          if (
            conn.principal.role !== "root" ||
            (conn.boardPrincipal?.role && conn.boardPrincipal.role !== "root")
          ) {
            throw new ManagedPtyError(
              "board_access_denied",
              "board.sync_session_directory requires root principal role",
            );
          }
          const validated = validateBoardSyncSessionDirectoryInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const result = await this.board.syncSessionDirectory({
            ...validated,
            ...(accountKey !== undefined ? { accountKey } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.resolve": {
          const validated = validateBoardResolveInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const discovery = this.computeScopeDiscovery(
            conn,
            validated.scopeId,
            accountKey,
            validated.includeHistory === true,
          );
          const result: BoardResolveResult = resolveSessionByTitle(discovery.sessions, {
            title: validated.title,
            ...(validated.engine ? { engine: validated.engine } : {}),
            ...(validated.state ? { state: validated.state } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.read_session": {
          const validated = validateBoardReadSessionInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const discovery = this.computeScopeDiscovery(conn, validated.scopeId, accountKey, false);

          let targetSession;
          if (validated.target) {
            const matched = findSessionByTarget(discovery.sessions, validated.target, {
              ...(validated.engine ? { engine: validated.engine } : {}),
              state: validated.state,
            });
            if (!matched) {
              const notFound: BoardReadSessionResult = { status: "not_found" };
              this.send(conn, { type: "ok", requestId: msg.requestId, data: notFound });
              return;
            }
            if (
              validated.title &&
              matched.displayTitle?.trim().toLowerCase() !== validated.title.trim().toLowerCase()
            ) {
              const notFound: BoardReadSessionResult = { status: "not_found" };
              this.send(conn, { type: "ok", requestId: msg.requestId, data: notFound });
              return;
            }
            targetSession = matched;
          } else {
            const resolved = resolveSessionByTitle(discovery.sessions, {
              title: validated.title!,
              ...(validated.engine ? { engine: validated.engine } : {}),
              state: validated.state,
            });
            if (resolved.status !== "resolved") {
              this.send(conn, { type: "ok", requestId: msg.requestId, data: resolved });
              return;
            }
            targetSession = resolved.target;
          }

          // Source 1: Live running Managed PTY screen
          if (
            targetSession.ptyId &&
            accountKey === undefined &&
            this.isPtyRunning(targetSession.ptyId)
          ) {
            let liveSummary: PtySummary | undefined;
            try {
              liveSummary = this.manager.inspect(targetSession.ptyId);
            } catch {
              // PTY may have exited concurrently
            }
            // Account for trailing blank viewport rows below the cursor in xterm's active buffer
            // so small `--lines` values (e.g. lines=3 on a 24-row terminal with 10 written rows)
            // still capture the actual non-empty tail lines cleanly.
            const viewportPad = liveSummary ? Math.max(0, liveSummary.rows) : 200;
            const fetchLines = Math.min(
              MANAGED_PTY_LIMITS.maxScrollback,
              viewportPad + validated.lines + 1,
            );
            let rawLines: string[] | null = null;
            try {
              rawLines = await this.manager.readScreen(targetSession.ptyId, fetchLines);
            } catch {
              // If the live PTY exited concurrently before readScreen, fall through to Source 2.
              rawLines = null;
            }
            this.ownershipAuth.assertPrincipalActive(conn.principal);
            if (rawLines !== null) {
              const cleanedLines = rawLines.map((line) => stripAnsiEscapeSequences(line));
              const bounded = applyBoundedTail(cleanedLines, validated.lines, validated.maxBytes);
              let oscStatus: OscProgramStatus | undefined;
              try {
                oscStatus = this.manager.inspect(targetSession.ptyId).metadata.oscStatus;
              } catch {
                // PTY may have exited concurrently
              }
              const result: BoardReadSessionResult = {
                status: "ok",
                target: targetSession,
                source: "live_screen",
                lines: bounded.lines,
                ...(oscStatus ? { oscStatus } : {}),
                truncated: bounded.truncated,
              };
              this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
              return;
            }
          }

          // Source 2: Paused / historical session native JSONL transcript (Codex / Claude / Pi)
          const isMemberCaller =
            conn.principal.role === "member" || conn.boardPrincipal?.role === "member";
          const allowedTranscriptRoot = isMemberCaller
            ? discovery.actor.actorWorkspaceRoot
            : undefined;
          if (
            targetSession.nativeSessionId &&
            targetSession.engine &&
            (!isMemberCaller || allowedTranscriptRoot !== undefined)
          ) {
            const effectiveDirs: NativeTranscriptReaderDirs = {
              ...(this.occupancyDeps?.codexHomeDir
                ? {
                    codexSessionsDir: path.join(this.occupancyDeps.codexHomeDir, "sessions"),
                    codexArchivedSessionsDir: path.join(
                      this.occupancyDeps.codexHomeDir,
                      "archived_sessions",
                    ),
                  }
                : {}),
              ...(this.transcriptReaderDirs ?? {}),
            };
            const transcript = readNativeTranscriptTail({
              engine: targetSession.engine,
              nativeSessionId: targetSession.nativeSessionId,
              maxLines: validated.lines,
              maxBytes: validated.maxBytes,
              dirs: effectiveDirs,
              ...(isMemberCaller ? { allowedWorkspaceRoot: allowedTranscriptRoot } : {}),
            });
            if (transcript.found && transcript.lines.length > 0) {
              const result: BoardReadSessionResult = {
                status: "ok",
                target: targetSession,
                source: "native_transcript",
                lines: transcript.lines,
                truncated: transcript.truncated,
              };
              this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
              return;
            }
          }

          // Source 3: Fallback to recent board events authored by or targeting this handle
          if (targetSession.handle) {
            const memberEvents = this.board.getRecentEventsForMember(
              validated.scopeId,
              targetSession.handle,
              accountKey,
            );
            if (memberEvents.length > 0) {
              const eventLines = memberEvents.map((ev) => {
                const toStr = ev.to.length > 0 ? ` -> ${ev.to.join(",")}` : "";
                return stripAnsiEscapeSequences(
                  `#${ev.seq} [${ev.kind}] ${ev.author.handle}${toStr}: ${ev.summary}`,
                );
              });
              const bounded = applyBoundedTail(eventLines, validated.lines, validated.maxBytes);
              const result: BoardReadSessionResult = {
                status: "ok",
                target: targetSession,
                source: "board_history",
                lines: bounded.lines,
                truncated: bounded.truncated,
              };
              this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
              return;
            }
          }

          // Source 4: Unavailable
          const unavailable: BoardReadSessionResult = {
            status: "ok",
            target: targetSession,
            source: "unavailable",
            lines: [],
            truncated: false,
            note: "No live terminal screen, native transcript, or board history is available for this session",
          };
          this.send(conn, { type: "ok", requestId: msg.requestId, data: unavailable });
          return;
        }

        case "board.wake_session": {
          const result = await this.handleBoardWakeSession(conn, msg);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.list_scopes": {
          if (
            conn.principal.role === "member" ||
            (conn.boardPrincipal?.role && conn.boardPrincipal.role !== "root") ||
            (conn.boardPrincipal?.scopeId && conn.boardPrincipal.role !== "root")
          ) {
            throw new ManagedPtyError(
              "board_access_denied",
              "board.list_scopes requires root principal role",
            );
          }
          const accountKey = this.resolveBoardAccount(conn, msg.accountKey);
          const result = this.board.listScopes({
            ...(accountKey !== undefined ? { accountKey } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data: result });
          return;
        }

        case "board.leader_status": {
          const validated = validateBoardLeaderStatusInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const coord = this.ensureBoardCoordinator();
          const data = {
            state: coord.getLeadershipState(validated.scopeId, accountKey),
            peers: coord.listPeers(),
            clusterMode: coord.clusterMode,
          };
          this.send(conn, { type: "ok", requestId: msg.requestId, data });
          return;
        }

        case "board.leader_handover": {
          if (
            conn.principal.role === "member" ||
            (conn.boardPrincipal?.role &&
              conn.boardPrincipal.role !== "root" &&
              conn.boardPrincipal.role !== "coordinator")
          ) {
            throw new ManagedPtyError(
              "board_access_denied",
              "board.leader_handover requires root or coordinator principal role",
            );
          }
          const validated = validateBoardLeaderHandoverInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const coord = this.ensureBoardCoordinator();
          const snapshot = await coord.handover(validated.scopeId, {
            ...(accountKey !== undefined ? { accountKey } : {}),
            toNodeId: validated.toNodeId,
            ...(validated.toHandle ? { toHandle: validated.toHandle } : {}),
            ...(validated.toMemberId ? { toMemberId: validated.toMemberId } : {}),
            ...(validated.reason ? { reason: validated.reason } : {}),
            ...(validated.expectedTerm !== undefined
              ? { expectedTerm: validated.expectedTerm }
              : {}),
            ...(validated.timeoutMs !== undefined ? { timeoutMs: validated.timeoutMs } : {}),
          });
          const state = coord.getLeadershipState(validated.scopeId, accountKey);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { snapshot, state } });
          return;
        }

        case "board.leader_step_down": {
          if (
            conn.principal.role === "member" ||
            (conn.boardPrincipal?.role &&
              conn.boardPrincipal.role !== "root" &&
              conn.boardPrincipal.role !== "coordinator")
          ) {
            throw new ManagedPtyError(
              "board_access_denied",
              "board.leader_step_down requires root or coordinator principal role",
            );
          }
          const validated = validateBoardLeaderStepDownInput(msg);
          const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
          this.assertBoardScopeAccess(conn, validated.scopeId);
          const coord = this.ensureBoardCoordinator();
          const data = await coord.stepDown(validated.scopeId, {
            ...(accountKey !== undefined ? { accountKey } : {}),
            ...(validated.expectedTerm !== undefined
              ? { expectedTerm: validated.expectedTerm }
              : {}),
            ...(validated.reason ? { reason: validated.reason } : {}),
          });
          this.send(conn, { type: "ok", requestId: msg.requestId, data });
          return;
        }

        case "board.peer_rpc": {
          if (
            conn.principal.role !== "root" ||
            (conn.boardPrincipal?.role && conn.boardPrincipal.role !== "root")
          ) {
            throw new ManagedPtyError(
              "board_access_denied",
              "board.peer_rpc requires root principal role",
            );
          }
          const validatedReq = validateBoardPeerRpcRequest(msg.request);
          const accountKey = this.resolveBoardAccount(conn, validatedReq.accountKey);
          this.assertBoardScopeAccess(conn, validatedReq.scopeId);
          const coord = this.ensureBoardCoordinator();
          const effectiveReq =
            accountKey !== undefined ? { ...validatedReq, accountKey } : validatedReq;
          const response = await coord.handlePeerRpc(effectiveReq);
          this.send(conn, { type: "ok", requestId: msg.requestId, data: { response } });
          return;
        }

        default:
          throw new ManagedPtyError("unsupported_message", `Unsupported message type`);
      }
    } catch (err) {
      const code = err instanceof ManagedPtyError ? err.code : "operation_failed";
      const message = err instanceof Error ? err.message : code;
      this.send(conn, {
        type: "error",
        ...(requestId ? { requestId } : {}),
        code,
        message,
      });
    }
  }

  private buildEngineSpawnCommandAndArgs(
    spec: AgentLaunchSpec,
    commandOverride?: string,
    providerArgs?: readonly string[],
  ): { command: string; args: string[] } {
    const commandBase = path
      .basename(spec.command)
      .toLowerCase()
      .replace(/\.(?:exe|cmd|bat)$/, "");
    const matchesEngineBinary =
      !commandOverride ||
      commandBase === spec.engine ||
      (spec.engine === "claude" && commandBase === "claude-code");
    const launchArgs = [...(providerArgs ?? spec.args)];
    if (!providerArgs && spec.engine === "codex" && matchesEngineBinary) {
      // Isolate each Codex PTY from shared `app-server --managed-daemon` so
      // per-PTY NEXTING_MEMBER_TOKEN / NEXTING_WORKSPACE_ID never leak across PTYs.
      if (
        !launchArgs.includes("--no-daemon") &&
        this.checkCodexNoDaemonSupport(spec.command)
      ) {
        launchArgs.unshift("--no-daemon");
      }

      // Inject zero-config inline stdio MCP server so sandboxed Codex workers
      // can call nexting_* tools outside Seatbelt without editing config.toml.
      const shouldInjectMcp = this.injectCodexMcpOption ?? Boolean(this.agentScriptPath);
      if (
        shouldInjectMcp &&
        this.agentScriptPath &&
        !launchArgs.some((arg) => arg.includes("mcp_servers.nexting_agent"))
      ) {
        launchArgs.push(
          "-c",
          `mcp_servers.nexting_agent.command=${JSON.stringify(this.nodeBinPath)}`,
          "-c",
          `mcp_servers.nexting_agent.args=${JSON.stringify([this.agentScriptPath, "mcp"])}`,
          "-c",
          `mcp_servers.nexting_agent.env_vars=${JSON.stringify(CODEX_MCP_ENV_VARS)}`,
        );
      }
    }
    const useMacLoginShell =
      process.platform === "darwin" && spec.engine !== "shell" && matchesEngineBinary;
    return {
      command: useMacLoginShell ? "/bin/zsh" : spec.command,
      args: useMacLoginShell
        ? ["-lic", MAC_LOGIN_SHELL_EXEC_SCRIPT, "nexting-agent", spec.command, ...launchArgs]
        : launchArgs,
    };
  }

  private buildWakePromptBoardFields(prompt: string): { summary: string; body?: string } {
    const cleanOneLine = sanitizeBoardDisplayText(prompt, AGENT_BOARD_LIMITS.maxSummaryLength);
    const hasNewline = /[\r\n]/.test(prompt);
    const needsBody =
      hasNewline ||
      prompt.length > AGENT_BOARD_LIMITS.maxSummaryLength ||
      cleanOneLine !== prompt;
    let summary = cleanOneLine;
    if (!summary) {
      throw new ManagedPtyError("invalid_board_wake_session", "prompt must not be empty");
    }
    if (
      prompt.length > AGENT_BOARD_LIMITS.maxSummaryLength &&
      summary.length >= AGENT_BOARD_LIMITS.maxSummaryLength
    ) {
      summary = `${summary.slice(0, AGENT_BOARD_LIMITS.maxSummaryLength - 3)}...`;
    }
    return {
      summary,
      ...(needsBody ? { body: prompt } : {}),
    };
  }

  private authorizeLiveRunningWakeTarget(opts: {
    conn: ClientConnection;
    memberPrincipal: MemberPrincipal | undefined;
    isLegacyMember: boolean;
    isSubagentCaller: boolean;
    actorWsRoot: string | undefined;
    legacyProfile: ManagedAccessProfile | undefined;
    runningSummary: PtySummary;
  }): "allowed" | "not_found" {
    const {
      conn,
      memberPrincipal,
      isLegacyMember,
      isSubagentCaller,
      actorWsRoot,
      legacyProfile,
      runningSummary,
    } = opts;
    if (!memberPrincipal && !isLegacyMember) {
      return "allowed";
    }

    const liveRecord = this.ownershipAuth.getRecord(runningSummary.ptyId);
    const liveProfile: ManagedAccessProfile =
      runningSummary.metadata.ownership?.accessProfile ??
      liveRecord?.accessProfile ??
      "workspace_write";
    const liveIsSubagent = Boolean(
      runningSummary.metadata.ownership?.ownerPtyId ||
        runningSummary.metadata.ownership?.ownerHandle ||
        liveRecord?.ownerPtyId ||
        liveRecord?.ownerHandle,
    );
    const liveWsRoot = derivePtyWorkspaceRoot(runningSummary);

    if (memberPrincipal) {
      if (runningSummary.ptyId === memberPrincipal.actorPtyId) {
        throw new ManagedPtyError("invalid_target", "Cannot wake or send to self");
      }
      if (!canGrantAccessProfile(memberPrincipal.accessProfile, liveProfile)) {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Member cannot wake or message a running session with a higher access profile",
        );
      }
      const isLiveDescendant = this.ownershipAuth.isDescendant(
        runningSummary.ptyId,
        memberPrincipal.actorPtyId,
      );
      if (liveIsSubagent) {
        if (!memberPrincipal.canSpawnHelpers || !isLiveDescendant) {
          throw new ManagedPtyError(
            "ownership_permission_denied",
            "Member can only wake or message its own proper descendant sub-agents",
          );
        }
        return "allowed";
      }
      if (isSubagentCaller) {
        if (!memberPrincipal.canSpawnHelpers || !isLiveDescendant) {
          throw new ManagedPtyError(
            "ownership_permission_denied",
            "Sub-agent can only wake or message its own proper descendants within its access profile",
          );
        }
        return "allowed";
      }
      if (!actorWsRoot || !liveWsRoot || liveWsRoot !== actorWsRoot) {
        return "not_found";
      }
      return "allowed";
    }

    // Legacy root-token connection downgraded via hello.principal.role === "member"
    const liveBinding = this.ensurePtyBoardBinding(runningSummary);
    const verifiedActorHandle = this.resolveVerifiedBoardHandle(conn);
    if (verifiedActorHandle && liveBinding?.handle === verifiedActorHandle) {
      throw new ManagedPtyError("invalid_target", "Cannot wake or send to self");
    }
    if (!canGrantAccessProfile(legacyProfile ?? "workspace_write", liveProfile)) {
      throw new ManagedPtyError(
        "ownership_permission_denied",
        "Member cannot wake or message a running session with a higher access profile",
      );
    }
    if (liveIsSubagent) {
      throw new ManagedPtyError(
        "ownership_permission_denied",
        "Member is not authorized to wake or message the target sub-agent",
      );
    }
    if (!actorWsRoot || !liveWsRoot || liveWsRoot !== actorWsRoot) {
      return "not_found";
    }
    return "allowed";
  }

  private async handleWakeAlreadyRunningTarget(opts: {
    conn: ClientConnection;
    validated: BoardWakeSessionInput;
    accountKey: string | undefined;
    targetSession: BoardSessionView;
    runningSummary: PtySummary;
    author: { handle: string; ptyId?: string };
  }): Promise<BoardWakeSessionResult> {
    const { validated, accountKey, targetSession, runningSummary, author } = opts;
    if (validated.reuseIfRunning === false) {
      throw new ManagedPtyError(
        "session_already_running",
        `Session ${targetSession.displayTitle ?? runningSummary.ptyId} is already running`,
      );
    }

    const runningEngine = runningSummary.metadata.engine?.trim().toLowerCase();
    if (runningEngine === "shell" || !this.isBoardAgent(runningSummary)) {
      return {
        status: "blocked",
        reason: "unsupported_engine",
        target: targetSession,
        note: "Shell sessions do not support wake or send delivery",
      };
    }

    // Always resolve the live PTY's real board handle first so a stale pre-lock
    // targetSession.handle can never misroute human_intervened or board.post!
    if (!this.board.hasMemberForPty(validated.scopeId, runningSummary.ptyId, accountKey)) {
      await this.projectPtySpawnToBoard(runningSummary);
    }
    const binding = this.ensurePtyBoardBinding(runningSummary);
    const canonicalHandle =
      binding?.handle ??
      this.board.findPreferredHandleForPty(validated.scopeId, runningSummary.ptyId, accountKey)
        ?.handle ??
      this.deriveBoardHandleForPty(runningSummary);

    const buildRefreshedTarget = (): BoardSessionView => {
      const liveMember = this.board.store
        .loadScopeSync(accountKey, validated.scopeId)
        .members.get(canonicalHandle);
      const liveOwnership = this.ownershipAuth.getRecord(runningSummary.ptyId);
      const liveOwnerHandle =
        runningSummary.metadata.ownership?.ownerHandle ??
        liveOwnership?.ownerHandle ??
        liveMember?.ownerHandle;
      const liveSessionKind: BoardSessionKind =
        runningSummary.metadata.ownership?.ownerPtyId ||
        liveOwnership?.ownerPtyId ||
        liveOwnerHandle
          ? "subagent"
          : liveMember?.sessionKind ?? targetSession.sessionKind;
      const liveAccessProfile =
        runningSummary.metadata.ownership?.accessProfile ??
        liveOwnership?.accessProfile ??
        liveMember?.accessProfile ??
        targetSession.accessProfile;
      const liveState =
        liveMember?.state ??
        (runningSummary.metadata.oscStatus?.state === "working"
          ? "working"
          : runningSummary.metadata.oscStatus?.state === "blocked"
            ? "blocked"
            : "idle_alive");
      const liveWorkspaceRoot =
        derivePtyWorkspaceRoot(runningSummary) ??
        liveMember?.workspaceRoot ??
        targetSession.workspaceRoot;
      const { ownerHandle: _dropOldOwner, ...baseView } = targetSession;
      return {
        ...baseView,
        handle: canonicalHandle,
        ...(liveMember?.memberId ? { memberId: liveMember.memberId } : {}),
        ...(runningEngine ? { engine: runningEngine } : {}),
        ptyId: runningSummary.ptyId,
        state: liveState,
        sessionKind: liveSessionKind,
        ...(liveWorkspaceRoot ? { workspaceRoot: liveWorkspaceRoot } : {}),
        ...(liveOwnerHandle ? { ownerHandle: liveOwnerHandle } : {}),
        ...(liveAccessProfile ? { accessProfile: liveAccessProfile } : {}),
      };
    };

    const refreshedTarget = buildRefreshedTarget();

    if (validated.prompt !== undefined) {
      if (this.board.isHumanIntervened(accountKey, validated.scopeId, canonicalHandle)) {
        return {
          status: "blocked",
          reason: "human_intervened",
          target: refreshedTarget,
          note: `Target session "${canonicalHandle}" is currently under direct human control; wait until it returns to idle`,
        };
      }
      if (
        !this._boardCoordinator &&
        this.board.store.hasPersistedLeaderState(validated.scopeId, accountKey)
      ) {
        this.ensureBoardCoordinator();
      }
      const promptFields = this.buildWakePromptBoardFields(validated.prompt);
      const posted = await this.board.post({
        scopeId: validated.scopeId,
        ...(accountKey !== undefined ? { accountKey } : {}),
        author,
        to: [canonicalHandle],
        kind: validated.kind ?? "msg",
        summary: promptFields.summary,
        ...(promptFields.body !== undefined ? { body: promptFields.body } : {}),
        ...(validated.refs ? { refs: validated.refs } : {}),
        ...(validated.idempotencyKey ? { idempotencyKey: validated.idempotencyKey } : {}),
      });
      const scope = this.board.store.loadScopeSync(accountKey, validated.scopeId);
      const member = scope.members.get(canonicalHandle);
      const delivered =
        member !== undefined &&
        (member.cursors.lastDeliveredSeq >= posted.event.seq ||
          (member.state === "idle_alive" &&
            (!this.board.isSiblingRoute(scope, author.handle, canonicalHandle) ||
              this.hasNoOpenApproval(runningSummary.ptyId))));
      return {
        status: "already_running",
        target: buildRefreshedTarget(),
        ptyId: runningSummary.ptyId,
        handle: canonicalHandle,
        delivered,
        seq: posted.event.seq,
        ...(member?.pendingWakeSeq !== undefined
          ? { pendingWakeSeq: member.pendingWakeSeq }
          : {}),
        ...(delivered
          ? {}
          : { note: this.waitsOnBoardNote(posted.event.seq, canonicalHandle) }),
      };
    }

    const member = this.board.store
      .loadScopeSync(accountKey, validated.scopeId)
      .members.get(canonicalHandle);
    return {
      status: "already_running",
      target: refreshedTarget,
      ptyId: runningSummary.ptyId,
      handle: canonicalHandle,
      delivered: false,
      ...(member?.pendingWakeSeq !== undefined
        ? { pendingWakeSeq: member.pendingWakeSeq }
        : {}),
    };
  }

  private async handleBoardWakeSession(
    conn: ClientConnection,
    msg: BoardWakeSessionRequest,
  ): Promise<BoardWakeSessionResult> {
    if (conn.boardPrincipal?.role === "observer") {
      throw new ManagedPtyError(
        "board_access_denied",
        "Observer principal cannot wake or message sessions",
      );
    }

    const validated = validateBoardWakeSessionInput(msg);
    const accountKey = this.resolveBoardAccount(conn, validated.accountKey);
    this.assertBoardScopeAccess(conn, validated.scopeId);

    if (accountKey !== undefined) {
      throw new ManagedPtyError(
        "board_access_denied",
        "board.wake_session is only supported on the local daemon account partition",
      );
    }

    const memberPrincipal = conn.principal.role === "member" ? conn.principal : undefined;
    const isLegacyMember = !memberPrincipal && conn.boardPrincipal?.role === "member";
    const actorRecord = memberPrincipal
      ? this.ownershipAuth.getRecord(memberPrincipal.actorPtyId)
      : undefined;
    const isSubagentCaller = memberPrincipal
      ? Boolean(actorRecord?.ownerPtyId || actorRecord?.ownerHandle)
      : false;

    // Pre-resolution fail-closed gates (leak zero existence info for unauthorized callers).
    if (memberPrincipal) {
      if (memberPrincipal.accessProfile === "read_only") {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Read-only members cannot wake or message other sessions",
        );
      }
      if (isSubagentCaller && !memberPrincipal.canSpawnHelpers) {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Sub-agent without canSpawnHelpers cannot wake or message other sessions",
        );
      }
    }

    const discovery = this.computeScopeDiscovery(conn, validated.scopeId, accountKey, false);

    if (isLegacyMember) {
      const legacyScope = this.board.store.loadScopeSync(accountKey, validated.scopeId);
      const legacyMember = discovery.actor.actorHandle
        ? legacyScope.members.get(discovery.actor.actorHandle)
        : undefined;
      if (legacyMember?.accessProfile === "read_only") {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Read-only members cannot wake or message other sessions",
        );
      }
      if (legacyMember?.ownerHandle || legacyMember?.sessionKind === "subagent") {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Sub-agent cannot wake or message other sessions via legacy member principal",
        );
      }
    }

    let targetSession: BoardSessionView;
    if (validated.target) {
      const matched = findSessionByTarget(discovery.sessions, validated.target, {
        ...(validated.engine ? { engine: validated.engine } : {}),
      });
      if (!matched) {
        return { status: "not_found" };
      }
      if (
        validated.title &&
        matched.displayTitle?.trim().toLowerCase() !== validated.title.trim().toLowerCase()
      ) {
        return { status: "not_found" };
      }
      targetSession = matched;
    } else {
      const resolved = resolveSessionByTitle(discovery.sessions, {
        title: validated.title!,
        ...(validated.engine ? { engine: validated.engine } : {}),
      });
      if (resolved.status !== "resolved") {
        return resolved;
      }
      targetSession = resolved.target;
    }

    const verifiedActorHandle = this.resolveVerifiedBoardHandle(conn);
    if (
      targetSession.isSelf ||
      (memberPrincipal && targetSession.ptyId === memberPrincipal.actorPtyId) ||
      (verifiedActorHandle && targetSession.handle === verifiedActorHandle)
    ) {
      throw new ManagedPtyError("invalid_target", "Cannot wake or send to self");
    }

    const targetRecord = targetSession.ptyId
      ? this.ownershipAuth.getRecord(targetSession.ptyId)
      : undefined;
    const targetProfile: ManagedAccessProfile =
      targetSession.accessProfile ?? targetRecord?.accessProfile ?? "workspace_write";
    const actorWsRoot = discovery.actor.actorWorkspaceRoot;
    const targetWsRoot = normalizeCanonicalWorkspaceRoot(targetSession.workspaceRoot);

    const isOwnDescendant =
      (memberPrincipal !== undefined &&
        Boolean(
          targetSession.ptyId &&
            this.ownershipAuth.isDescendant(targetSession.ptyId, memberPrincipal.actorPtyId),
        )) ||
      Boolean(targetSession.handle && discovery.actor.isDescendantHandle?.(targetSession.handle)) ||
      Boolean(
        verifiedActorHandle &&
          targetSession.ownerHandle &&
          targetSession.ownerHandle === verifiedActorHandle,
      );

    const isSameRootTopLevelSibling =
      targetSession.sessionKind === "top_level_user" &&
      !targetSession.ownerHandle &&
      (!targetSession.handle || !isBoardCoordinatorHandle(targetSession.handle)) &&
      Boolean(actorWsRoot && targetWsRoot && actorWsRoot === targetWsRoot);

    let legacyProfile: ManagedAccessProfile | undefined;
    if (memberPrincipal) {
      const callerProfile = memberPrincipal.accessProfile;
      const profileAllowed = canGrantAccessProfile(callerProfile, targetProfile);
      if (isSubagentCaller) {
        if (!memberPrincipal.canSpawnHelpers || !isOwnDescendant || !profileAllowed) {
          throw new ManagedPtyError(
            "ownership_permission_denied",
            "Sub-agent can only wake or message its own proper descendants within its access profile",
          );
        }
      } else {
        const allowedSibling = isSameRootTopLevelSibling && profileAllowed;
        const allowedDescendant =
          isOwnDescendant && memberPrincipal.canSpawnHelpers && profileAllowed;
        if (!allowedSibling && !allowedDescendant) {
          throw new ManagedPtyError(
            "ownership_permission_denied",
            "Member is not authorized to wake or message the target session",
          );
        }
      }
    } else if (isLegacyMember) {
      const legacyScope = this.board.store.loadScopeSync(accountKey, validated.scopeId);
      const legacyMember = discovery.actor.actorHandle
        ? legacyScope.members.get(discovery.actor.actorHandle)
        : undefined;
      legacyProfile = legacyMember?.accessProfile ?? "workspace_write";
      if (!isSameRootTopLevelSibling || !canGrantAccessProfile(legacyProfile, targetProfile)) {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Member is not authorized to wake or message the target session",
        );
      }
    }

    if (memberPrincipal && !verifiedActorHandle) {
      throw new ManagedPtyError(
        "board_access_denied",
        "Member principal has no verified board handle",
      );
    }

    const author = memberPrincipal
      ? {
          handle: verifiedActorHandle!,
          ptyId: memberPrincipal.actorPtyId,
        }
      : {
          handle: conn.boardPrincipal?.handle ?? "coordinator",
        };

    // Path A: Target already has a live running Managed PTY.
    if (targetSession.ptyId && this.isPtyRunning(targetSession.ptyId)) {
      const runningSummary = this.manager.inspect(targetSession.ptyId);
      const liveAuth = this.authorizeLiveRunningWakeTarget({
        conn,
        memberPrincipal,
        isLegacyMember,
        isSubagentCaller,
        actorWsRoot,
        legacyProfile,
        runningSummary,
      });
      if (liveAuth === "not_found") {
        return { status: "not_found" };
      }
      return this.handleWakeAlreadyRunningTarget({
        conn,
        validated,
        accountKey,
        targetSession,
        runningSummary,
        author,
      });
    }

    // Path B: Paused target (`parked_retired` / `parked_historical`).
    const rawEngine = targetSession.engine?.trim().toLowerCase();
    if (rawEngine === "shell") {
      return {
        status: "blocked",
        reason: "unsupported_engine",
        target: targetSession,
        note: "Shell sessions cannot be resumed via board.wake_session",
      };
    }
    if (!rawEngine) {
      return {
        status: "blocked",
        reason: "not_resumable",
        target: targetSession,
        note: "Session is missing engine metadata",
      };
    }
    if (!isManagedCliEngine(rawEngine)) {
      return {
        status: "blocked",
        reason: "unsupported_engine",
        target: targetSession,
        note: `Unsupported engine: ${targetSession.engine}`,
      };
    }

    if (targetSession.resumable === false || !targetSession.nativeSessionId) {
      return {
        status: "blocked",
        reason: "not_resumable",
        target: targetSession,
        note: "Session does not have a resumable nativeSessionId",
      };
    }

    let nativeSessionId: string;
    try {
      nativeSessionId = validateNativeSessionId(targetSession.nativeSessionId);
    } catch {
      return {
        status: "blocked",
        reason: "not_resumable",
        target: targetSession,
        note: "Session has an invalid nativeSessionId",
      };
    }

    // The session's folder below is the project itself, not the copy it worked in.
    const workedIn = targetSession.ptyId
      ? this.workspaceProvisioner.findByPtyId(targetSession.ptyId)
      : null;
    if (workedIn && workedIn.mode !== "inherit") {
      return {
        status: "blocked",
        reason: "not_resumable",
        target: targetSession,
        note: "This helper worked in its own copy of the project",
      };
    }

    const cwd = targetSession.workspaceRoot?.trim();
    if (!cwd) {
      return {
        status: "blocked",
        reason: "not_resumable",
        target: targetSession,
        note: "Session is missing workspaceRoot working directory",
      };
    }

    if ((memberPrincipal || isLegacyMember) && (!actorWsRoot || !isPathWithinWorkspaceRoot(cwd, actorWsRoot))) {
      throw new ManagedPtyError(
        "ownership_cross_workspace_denied",
        "Member cannot wake a session outside its workspace root",
      );
    }

    const lockKey = `${rawEngine}\0${nativeSessionId}`;
    return this.withLaunchLock(lockKey, async (): Promise<BoardWakeSessionResult> => {
      this.ownershipAuth.assertPrincipalActive(conn.principal);

      const isTargetArchivedNow = (runningSummary?: PtySummary): boolean => {
        if (!memberPrincipal && !isLegacyMember) return false;
        const latestDir = this.board.store.getSessionDirectory(accountKey, validated.scopeId).entries;
        const liveRec = runningSummary
          ? this.ownershipAuth.getRecord(runningSummary.ptyId)
          : undefined;
        const isSub = runningSummary
          ? Boolean(
              runningSummary.metadata.ownership?.ownerPtyId ||
                runningSummary.metadata.ownership?.ownerHandle ||
                liveRec?.ownerPtyId ||
                liveRec?.ownerHandle,
            )
          : targetSession.sessionKind === "subagent" || Boolean(targetSession.ownerHandle);
        const liveHandle = runningSummary
          ? (this.ptyBoardBindings.get(runningSummary.ptyId)?.handle ??
            runningSummary.metadata.ownership?.handle)
          : targetSession.handle;
        const wsRoot = runningSummary
          ? (derivePtyWorkspaceRoot(runningSummary) ?? targetSession.workspaceRoot)
          : targetSession.workspaceRoot;
        return isSessionArchivedInDirectory(latestDir, {
          handle: liveHandle ?? targetSession.handle,
          ptyId: runningSummary?.ptyId ?? targetSession.ptyId,
          conversationId: runningSummary?.metadata.conversationId ?? targetSession.conversationId,
          engine: runningSummary?.metadata.engine ?? rawEngine,
          nativeSessionId:
            runningSummary?.metadata.nativeSessionId ??
            runningSummary?.metadata.observedAgent?.nativeSessionId ??
            nativeSessionId,
          workspaceRoot: wsRoot,
          isSubagent: isSub,
        });
      };

      // Re-check if another concurrent request already started this exact session.
      const runningNow = this.manager.list({ includeExited: false });
      const concurrentRunning = runningNow.find(
        (s) =>
          s.metadata.engine?.trim().toLowerCase() === rawEngine &&
          (s.metadata.nativeSessionId === nativeSessionId ||
            s.metadata.observedAgent?.nativeSessionId === nativeSessionId) &&
          this.boardScopeForPty(s) === validated.scopeId,
      );
      if (
        concurrentRunning &&
        (!memberPrincipal || this.ownershipAuth.canReadPty(conn.principal, concurrentRunning.ptyId))
      ) {
        if (isTargetArchivedNow(concurrentRunning)) {
          return { status: "not_found" };
        }
        const liveAuth = this.authorizeLiveRunningWakeTarget({
          conn,
          memberPrincipal,
          isLegacyMember,
          isSubagentCaller,
          actorWsRoot,
          legacyProfile,
          runningSummary: concurrentRunning,
        });
        if (liveAuth === "not_found") {
          return { status: "not_found" };
        }
        return this.handleWakeAlreadyRunningTarget({
          conn,
          validated,
          accountKey,
          targetSession,
          runningSummary: concurrentRunning,
          author,
        });
      }

      // Mandatory FAIL-CLOSED occupancy probe before spawning!
      let occupancy: SessionOccupancyReport;
      try {
        occupancy = await probeSessionOccupancy({
          engine: rawEngine,
          nativeSessionId,
          managedPtys: runningNow,
          deps: this.occupancyDeps,
        });
      } catch (err) {
        return {
          status: "blocked",
          reason: "occupancy_probe_failed",
          target: targetSession,
          note: `Occupancy probe threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      this.ownershipAuth.assertPrincipalActive(conn.principal);

      if (hasOccupancyProbeFailure(occupancy.notes)) {
        return {
          status: "blocked",
          reason: "occupancy_probe_failed",
          target: targetSession,
          note: `Unable to confirm session occupancy: ${(occupancy.notes ?? []).join(", ")}`,
        };
      }
      if (occupancy.state === "external_occupied") {
        return {
          status: "blocked",
          reason: "external_occupied",
          target: targetSession,
          note: `Session ${nativeSessionId} is currently held by an external process`,
        };
      }
      if (occupancy.state === "dual_conflict") {
        return {
          status: "blocked",
          reason: "dual_conflict",
          target: targetSession,
          note: `Session ${nativeSessionId} is currently held by multiple processes`,
        };
      }
      if (occupancy.state === "managed_here") {
        const holderPtyId = occupancy.holders.find((h) => h.kind === "managed_pty")?.ptyId;
        const latestRunning = this.manager.list({ includeExited: false });
        const matchedRunning = holderPtyId
          ? latestRunning.find((s) => s.ptyId === holderPtyId)
          : undefined;
        if (
          matchedRunning &&
          this.boardScopeForPty(matchedRunning) === validated.scopeId &&
          (!memberPrincipal || this.ownershipAuth.canReadPty(conn.principal, matchedRunning.ptyId))
        ) {
          if (isTargetArchivedNow(matchedRunning)) {
            return { status: "not_found" };
          }
          const liveAuth = this.authorizeLiveRunningWakeTarget({
            conn,
            memberPrincipal,
            isLegacyMember,
            isSubagentCaller,
            actorWsRoot,
            legacyProfile,
            runningSummary: matchedRunning,
          });
          if (liveAuth === "not_found") {
            return { status: "not_found" };
          }
          return this.handleWakeAlreadyRunningTarget({
            conn,
            validated,
            accountKey,
            targetSession,
            runningSummary: matchedRunning,
            author,
          });
        }
        return {
          status: "blocked",
          reason: "occupancy_probe_failed",
          target: targetSession,
          note: "Session is held by an unverified or cross-scope managed PTY",
        };
      }
      if (occupancy.state !== "idle_static") {
        return {
          status: "blocked",
          reason: "occupancy_probe_failed",
          target: targetSession,
          note: `Unexpected occupancy state: ${String(occupancy.state)}`,
        };
      }

      // Re-check archived state after async occupancy probe and right before spawning!
      if (isTargetArchivedNow()) {
        return { status: "not_found" };
      }

      if (!this.creations.owns(rawEngine, nativeSessionId)) {
        return { status: "blocked", reason: "not_resumable", target: targetSession,
          note: "This session belongs to an external application. Reconnect the original terminal." };
      }
      const workspaceId = validated.scopeId.startsWith("ws:")
        ? validated.scopeId.slice(3)
        : undefined;
      const effectiveAccessProfile: ManagedAccessProfile = memberPrincipal
        ? compareAccessProfile(targetProfile, memberPrincipal.accessProfile) <= 0
          ? targetProfile
          : memberPrincipal.accessProfile
        : targetProfile;
      const effectivePermissionMode: LaunchPermissionMode | undefined =
        effectiveAccessProfile === "read_only"
          ? "read-only"
          : memberPrincipal && effectiveAccessProfile === "workspace_write"
            ? "default"
            : undefined;

      // Preserve top_level_user peer identity: waking a top-level sibling MUST NOT
      // demote it into the waking sibling's sub-agent.
      const isTargetTopLevel =
        targetSession.sessionKind === "top_level_user" && !targetSession.ownerHandle;
      let wakeOwnerPtyId: string | undefined;
      let wakeOwnerHandle: string | undefined;
      const wakeSessionKind: BoardSessionKind = isTargetTopLevel ? "top_level_user" : "subagent";

      if (!isTargetTopLevel) {
        const scopeSnap = this.board.store.loadScopeSync(accountKey, validated.scopeId);
        const ownerMember = targetSession.ownerHandle
          ? scopeSnap.members.get(targetSession.ownerHandle)
          : undefined;
        const ownerMemberPtyId = ownerMember?.binding.ptyId;
        if (ownerMemberPtyId && this.isPtyRunning(ownerMemberPtyId)) {
          wakeOwnerPtyId = ownerMemberPtyId;
          wakeOwnerHandle = targetSession.ownerHandle;
        } else if (memberPrincipal) {
          wakeOwnerPtyId = memberPrincipal.actorPtyId;
          wakeOwnerHandle = verifiedActorHandle;
        } else {
          wakeOwnerHandle = targetSession.ownerHandle;
        }
      }

      if ((memberPrincipal && this.ownershipAuth.leadFor(memberPrincipal.actorPtyId)) ||
          (wakeOwnerPtyId && this.ownershipAuth.leadFor(wakeOwnerPtyId))) {
        requireEnforceableAccess(rawEngine, effectiveAccessProfile);
      }
      const spec = resolveAgentLaunchSpec({
        engine: rawEngine,
        cwd,
        mode: "resume",
        nativeSessionId,
        permissionMode: effectivePermissionMode,
        accessProfile: effectiveAccessProfile,
        metadata: {
          ...(workspaceId ? { workspaceId } : {}),
          ...(targetSession.displayTitle
            ? { label: targetSession.displayTitle, displayTitle: targetSession.displayTitle }
            : {}),
          ...(targetSession.conversationId
            ? { conversationId: targetSession.conversationId }
            : {}),
          ...(targetSession.workspaceName ? { workspaceName: targetSession.workspaceName } : {}),
          ...(targetSession.workspaceRoot ? { workspaceRoot: targetSession.workspaceRoot } : {}),
          ...(targetSession.sidebarOrder !== undefined
            ? { sidebarOrder: targetSession.sidebarOrder }
            : {}),
        },
      });
      skipCodexUpdateMenu(spec);
      const launchCmd = this.buildEngineSpawnCommandAndArgs(spec);

      const newPtyId = this.ownershipAuth.allocatePtyId();
      let canonicalHandle: string;
      let ownershipHandle: string | undefined;
      if (targetSession.handle) {
        canonicalHandle = validateBoardHandle(targetSession.handle, { allowBroadcast: false });
        try {
          ownershipHandle = validateOwnershipHandle(canonicalHandle);
        } catch {
          ownershipHandle = undefined;
        }
      } else {
        const suffix = newPtyId.replace(/^pty_/, "").slice(0, 16);
        canonicalHandle = `${rawEngine}-${suffix}`;
        ownershipHandle = validateOwnershipHandle(canonicalHandle);
      }

      const prepared = this.ownershipAuth.prepareResumeWakeSpawn({
        ptyId: newPtyId,
        ...(ownershipHandle ? { handle: ownershipHandle } : {}),
        ...(workspaceId ? { rootWorkspaceId: workspaceId } : {}),
        ...(wakeOwnerPtyId ? { ownerPtyId: wakeOwnerPtyId } : {}),
        ...(wakeOwnerHandle ? { ownerHandle: wakeOwnerHandle } : {}),
        accessProfile: effectiveAccessProfile,
        canSpawnHelpers: false,
      });

      this.ptyBoardBindings.set(prepared.ptyId, {
        scopeId: validated.scopeId,
        handle: canonicalHandle,
        autoDerived: targetSession.handle === null,
        untouched: true,
      });

      let summary: PtySummary;
      let reg: BoardRegisterMemberResult;
      try {
        const runtimeEnvOverrides = this.augmentRuntimeEnvOverrides(prepared.envOverrides);
        summary = await this.manager.spawn({
          ptyId: prepared.ptyId,
          command: launchCmd.command,
          args: launchCmd.args,
          cwd: spec.cwd,
          envOverrides: runtimeEnvOverrides,
          theme: this.defaultTheme,
          metadata: {
            ...spec.metadata,
            ...(workspaceId ? { workspaceId } : {}),
            ownership: prepared.ownershipState,
          },
        });
        this.ownershipAuth.assertPrincipalActive(conn.principal);

        const canonicalTargetWs =
          normalizeCanonicalWorkspaceRoot(targetSession.workspaceRoot) ??
          derivePtyWorkspaceRoot(summary);

        // Re-register canonical handle on the board as idle_alive (flushes any pre-existing pendingWakeSeq).
        reg = await this.board.registerMember(
          {
            scopeId: validated.scopeId,
            handle: canonicalHandle,
            ...(wakeOwnerHandle ? { ownerHandle: wakeOwnerHandle } : {}),
            accessProfile: effectiveAccessProfile,
            ...(targetSession.displayTitle ? { displayTitle: targetSession.displayTitle } : {}),
            ...(targetSession.conversationId
              ? { conversationId: targetSession.conversationId }
              : {}),
            ...(targetSession.workspaceName ? { workspaceName: targetSession.workspaceName } : {}),
            ...(canonicalTargetWs ? { workspaceRoot: canonicalTargetWs } : {}),
            ...(targetSession.sidebarOrder !== undefined
              ? { sidebarOrder: targetSession.sidebarOrder }
              : {}),
            sessionKind: wakeSessionKind,
            binding: {
              transport: "managed_pty",
              engine: rawEngine,
              ptyId: summary.ptyId,
              nativeSessionId,
            },
            state: "idle_alive",
          },
          { autoDerived: false },
        );
      } catch (err) {
        this.ptyBoardBindings.delete(prepared.ptyId);
        this.ownershipAuth.rollbackSpawn(prepared.ptyId);
        if (this.isPtyRunning(prepared.ptyId)) {
          await this.manager.stop(prepared.ptyId).catch(() => undefined);
        }
        throw err;
      }

      let postedSeq: number | undefined;
      if (validated.prompt !== undefined) {
        if (
          !this._boardCoordinator &&
          this.board.store.hasPersistedLeaderState(validated.scopeId, accountKey)
        ) {
          this.ensureBoardCoordinator();
        }
        const promptFields = this.buildWakePromptBoardFields(validated.prompt);
        const posted = await this.board.post({
          scopeId: validated.scopeId,
          author,
          to: [canonicalHandle],
          kind: validated.kind ?? "msg",
          summary: promptFields.summary,
          ...(promptFields.body !== undefined ? { body: promptFields.body } : {}),
          ...(validated.refs ? { refs: validated.refs } : {}),
          ...(validated.idempotencyKey ? { idempotencyKey: validated.idempotencyKey } : {}),
        });
        postedSeq = posted.event.seq;
      }

      const afterDiscovery = this.computeScopeDiscovery(conn, validated.scopeId, accountKey, false);
      const updatedTarget =
        afterDiscovery.sessions.find(
          (s) => s.ptyId === summary.ptyId || s.handle === canonicalHandle,
        ) ?? {
          ...targetSession,
          handle: canonicalHandle,
          memberId: reg.member.memberId,
          ptyId: summary.ptyId,
          state: "idle_alive",
          accessProfile: effectiveAccessProfile,
          sessionKind: wakeSessionKind,
        };
      const scope = this.board.store.loadScopeSync(accountKey, validated.scopeId);
      const latestMember = scope.members.get(canonicalHandle);
      const delivered =
        Boolean(validated.prompt) &&
        (!this.board.isSiblingRoute(scope, author.handle, canonicalHandle) ||
          this.hasNoOpenApproval(summary.ptyId));

      return {
        status: "woken",
        target: updatedTarget,
        ptyId: summary.ptyId,
        handle: canonicalHandle,
        delivered,
        ...(postedSeq !== undefined ? { seq: postedSeq } : {}),
        ...(latestMember?.pendingWakeSeq !== undefined
          ? { pendingWakeSeq: latestMember.pendingWakeSeq }
          : {}),
        ...(postedSeq === undefined || delivered
          ? {}
          : { note: this.waitsOnBoardNote(postedSeq, canonicalHandle) }),
      };
    });
  }

  private authorizeWorkspaceCleanup(
    principal: AuthPrincipal,
    rawWorkspaceIsolationId?: string,
    rawPtyId?: string,
  ): void {
    if (principal.role === "root") return;
    this.ownershipAuth.assertPrincipalActive(principal);

    const actorPtyId = principal.actorPtyId;
    if (rawPtyId !== undefined) {
      const ptyId = typeof rawPtyId === "string" ? rawPtyId.trim() : "";
      if (!ptyId || !this.ownershipAuth.isDescendant(ptyId, actorPtyId)) {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Member can only clean up workspaces owned by its own descendant helpers",
        );
      }
    }
    if (rawWorkspaceIsolationId !== undefined) {
      const wsId = validateWorkspaceIsolationId(rawWorkspaceIsolationId);
      const ws = this.workspaceProvisioner.get(wsId);
      if (ws?.ownerPtyId) {
        if (!this.ownershipAuth.isDescendant(ws.ownerPtyId, actorPtyId)) {
          throw new ManagedPtyError(
            "ownership_permission_denied",
            "Member can only clean up workspaces owned by its own descendant helpers",
          );
        }
        return;
      }
      throw new ManagedPtyError(
        "ownership_permission_denied",
        "Member can only clean up workspaces owned by its own descendant helpers",
      );
    }
    if (rawPtyId !== undefined) {
      const ws = this.workspaceProvisioner.findByPtyId(rawPtyId.trim());
      if (ws?.ownerPtyId && !this.ownershipAuth.isDescendant(ws.ownerPtyId, actorPtyId)) {
        throw new ManagedPtyError(
          "ownership_permission_denied",
          "Member can only clean up workspaces owned by its own descendant helpers",
        );
      }
    }
  }

  private resolveVerifiedBoardHandle(conn: ClientConnection): string | undefined {
    if (conn.principal.role === "member") {
      const direct =
        conn.principal.actorHandle ??
        this.ptyBoardBindings.get(conn.principal.actorPtyId)?.handle;
      if (direct) return direct;
      try {
        const summary = this.manager.inspect(conn.principal.actorPtyId);
        return (
          this.ensurePtyBoardBinding(summary)?.handle ?? this.deriveBoardHandleForPty(summary)
        );
      } catch {
        return undefined;
      }
    }
    return conn.boardPrincipal?.handle;
  }

  private enforceMemberBoardRegister(
    conn: ClientConnection,
    msg: BoardRegisterMemberRequest,
    accountKey?: string,
  ): BoardRegisterMemberRequest {
    if (conn.principal.role !== "member") {
      if (conn.boardPrincipal?.role === "member" && msg.scopeMeta !== undefined) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member principal cannot modify scope metadata",
        );
      }
      if (
        conn.boardPrincipal?.handle &&
        typeof msg.handle === "string" &&
        msg.handle.trim() &&
        msg.handle.trim() !== conn.boardPrincipal.handle
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Bound board principal cannot register a different handle",
        );
      }
      if (conn.boardPrincipal?.role === "member") {
        const {
          conversationId: _dropConvId,
          displayTitle: _dropTitle,
          workspaceName: _dropWsName,
          workspaceRoot: _dropWsRoot,
          sidebarOrder: _dropOrder,
          sessionKind: _dropKind,
          ...restLegacyMsg
        } = msg;
        return restLegacyMsg;
      }
      return msg;
    }

    if (msg.scopeMeta !== undefined) {
      throw new ManagedPtyError(
        "board_access_denied",
        "Member principal cannot modify scope metadata",
      );
    }

    if (
      !msg.binding ||
      typeof msg.binding !== "object" ||
      Array.isArray(msg.binding) ||
      msg.binding.transport !== "managed_pty"
    ) {
      throw new ManagedPtyError(
        "board_access_denied",
        "Member principal can only register managed_pty board bindings",
      );
    }

    const actorHandle = this.resolveVerifiedBoardHandle(conn);
    const requestedHandle =
      typeof msg.handle === "string" && msg.handle.trim() ? msg.handle.trim() : actorHandle;
    if (!requestedHandle) {
      throw new ManagedPtyError(
        "board_access_denied",
        "Member principal has no verified board handle",
      );
    }

    if (isBoardCoordinatorHandle(requestedHandle) || requestedHandle === "all") {
      throw new ManagedPtyError(
        "board_access_denied",
        `Member principal cannot register reserved handle '${requestedHandle}'`,
      );
    }

    const bindingPtyId =
      typeof msg.binding.ptyId === "string" && msg.binding.ptyId.trim()
        ? msg.binding.ptyId.trim()
        : undefined;

    const isSelf =
      actorHandle !== undefined &&
      requestedHandle === actorHandle &&
      (bindingPtyId === undefined || bindingPtyId === conn.principal.actorPtyId);

    const descendantRec =
      bindingPtyId && this.ownershipAuth.isDescendant(bindingPtyId, conn.principal.actorPtyId)
        ? this.ownershipAuth.getRecord(bindingPtyId)
        : undefined;
    const expectedDescendantHandle = descendantRec
      ? (descendantRec.handle ?? this.ptyBoardBindings.get(bindingPtyId!)?.handle)
      : undefined;
    const isOwnedDescendant =
      descendantRec !== undefined &&
      expectedDescendantHandle !== undefined &&
      requestedHandle === expectedDescendantHandle;

    if (!isSelf && !isOwnedDescendant) {
      throw new ManagedPtyError(
        "board_access_denied",
        "Member can only register itself or its own descendant helpers on the board",
      );
    }

    const targetPtyId = isSelf ? conn.principal.actorPtyId : bindingPtyId!;

    const existingStatus = this.board.status({
      scopeId: msg.scopeId,
      ...(accountKey !== undefined ? { accountKey } : {}),
    });
    const existingMember = existingStatus.members.find((m) => m.handle === requestedHandle);
    if (existingMember && existingMember.binding.ptyId !== targetPtyId) {
      throw new ManagedPtyError(
        "board_access_denied",
        `Handle '${requestedHandle}' is already bound to another member`,
      );
    }

    if (msg.accessProfile !== undefined) {
      if (
        !isManagedAccessProfile(msg.accessProfile) ||
        !canGrantAccessProfile(conn.principal.accessProfile, msg.accessProfile)
      ) {
        throw new ManagedPtyError(
          "access_profile_escalation_denied",
          "Member cannot register a board access profile above its own",
        );
      }
    }

    const lockedOwnerHandle = isSelf
      ? this.ownershipAuth.getRecord(conn.principal.actorPtyId)?.ownerHandle
      : actorHandle;

    // The parent can delegate a stricter sandbox than its own. The live PTY
    // is authoritative for both permission and physical workspace metadata.
    const target = this.manager.inspect(targetPtyId);
    const registration = this.buildBoardMemberRegistration(target, {
      scopeId: msg.scopeId,
      handle: requestedHandle,
    });
    const {
      scopeMeta: _dropScopeMeta,
      ownerHandle: _dropOwnerHandle,
      workspaceRoot: _dropWorkspaceRoot,
      sessionKind: _dropSessionKind,
      conversationId: _dropConversationId,
      displayTitle: _dropDisplayTitle,
      workspaceName: _dropWorkspaceName,
      sidebarOrder: _dropSidebarOrder,
      ...cleanMsg
    } = msg;
    return {
      ...cleanMsg,
      handle: requestedHandle,
      ...(lockedOwnerHandle ? { ownerHandle: lockedOwnerHandle } : {}),
      accessProfile: registration.accessProfile,
      binding: registration.binding,
      ...(registration.displayTitle ? { displayTitle: registration.displayTitle } : {}),
      ...(registration.conversationId ? { conversationId: registration.conversationId } : {}),
      ...(registration.workspaceName ? { workspaceName: registration.workspaceName } : {}),
      ...(registration.workspaceRoot ? { workspaceRoot: registration.workspaceRoot } : {}),
      ...(registration.sidebarOrder !== undefined
        ? { sidebarOrder: registration.sidebarOrder }
        : {}),
      sessionKind: registration.sessionKind,
    };
  }

  private assertMemberSpawnCwdAllowed(principal: AuthPrincipal, requestedCwd: unknown): void {
    if (principal.role !== "member") return;
    let actorSummary: PtySummary | undefined;
    try {
      actorSummary = this.manager.inspect(principal.actorPtyId);
    } catch {
      actorSummary = undefined;
    }
    const actorWorkspaceRoot = actorSummary ? derivePtyWorkspaceRoot(actorSummary) : undefined;
    const actorIsolatedCwd = actorSummary?.metadata.workspaceIsolation?.resolvedCwd;
    const withinWorkspaceRoot = Boolean(
      typeof requestedCwd === "string" &&
        actorWorkspaceRoot &&
        isPathWithinWorkspaceRoot(requestedCwd, actorWorkspaceRoot),
    );
    const withinIsolatedCwd = Boolean(
      typeof requestedCwd === "string" &&
        actorIsolatedCwd &&
        isPathWithinWorkspaceRoot(requestedCwd, actorIsolatedCwd),
    );
    if (!actorWorkspaceRoot || (!withinWorkspaceRoot && !withinIsolatedCwd)) {
      throw new ManagedPtyError(
        "ownership_cross_workspace_denied",
        "Member cannot spawn a session outside its workspace root",
      );
    }
  }

  private resolveRootAncestorWorkspaceRoot(actorPtyId: string): string | undefined {
    const visited = new Set<string>([actorPtyId]);
    let current = this.ownershipAuth.getRecord(actorPtyId)?.ownerPtyId;
    let rootPtyId: string | undefined;
    while (current) {
      if (visited.has(current)) break;
      visited.add(current);
      rootPtyId = current;
      current = this.ownershipAuth.getRecord(current)?.ownerPtyId;
    }
    if (!rootPtyId) return undefined;
    try {
      return derivePtyWorkspaceRoot(this.manager.inspect(rootPtyId));
    } catch {
      return undefined;
    }
  }

  private reconcileScopeGhostsIfLocal(accountKey: string | undefined, scopeId: string): void {
    if (this._boardCoordinator?.clusterMode || accountKey !== undefined) return;
    try {
      this.board.reconcileGhostManagedPtyMembers(accountKey, scopeId, (ptyId) =>
        this.isPtyRunning(ptyId),
      );
    } catch {
      // Fail-safe
    }
  }

  private buildSessionDiscoveryActor(
    conn: ClientConnection,
    scopeId: string,
    accountKey: string | undefined,
  ): SessionDiscoveryActor {
    if (conn.principal.role === "root" && conn.boardPrincipal?.role !== "member") {
      return { role: "root" };
    }

    const scope = this.board.store.loadScopeSync(accountKey, scopeId);
    const makeDescendantHandleChecker = (actorHandle?: string) => (targetHandle: string): boolean => {
      if (!actorHandle || targetHandle === actorHandle) return false;
      const visited = new Set<string>([targetHandle]);
      let cur = scope.members.get(targetHandle)?.ownerHandle;
      while (cur) {
        if (cur === actorHandle) return true;
        if (visited.has(cur)) return false;
        visited.add(cur);
        cur = scope.members.get(cur)?.ownerHandle;
      }
      return false;
    };

    if (conn.principal.role === "member") {
      const actorPtyId = conn.principal.actorPtyId;
      const actorRecord = this.ownershipAuth.getRecord(actorPtyId);
      const actorHandle = this.resolveVerifiedBoardHandle(conn);
      let actorWorkspaceRoot: string | undefined;
      try {
        const actorSummary = this.manager.inspect(actorPtyId);
        actorWorkspaceRoot = derivePtyWorkspaceRoot(actorSummary);
      } catch {
        // Actor is expected to be live after assertPrincipalActive
      }
      const actorMember = actorHandle ? scope.members.get(actorHandle) : undefined;
      if (!actorWorkspaceRoot && actorMember?.workspaceRoot) {
        actorWorkspaceRoot = normalizeCanonicalWorkspaceRoot(actorMember.workspaceRoot);
      }
      const actorOwnerPtyId = actorRecord?.ownerPtyId;
      const actorOwnerHandle = actorRecord?.ownerHandle ?? actorMember?.ownerHandle;

      // Defense in depth: a sub-agent's effective workspaceRoot must remain monotonically
      // within its root ancestor PTY's workspaceRoot (fail closed if violated).
      if (actorOwnerPtyId) {
        const rootAncestorWs = this.resolveRootAncestorWorkspaceRoot(actorPtyId);
        if (
          rootAncestorWs &&
          (!actorWorkspaceRoot || !isPathWithinWorkspaceRoot(actorWorkspaceRoot, rootAncestorWs))
        ) {
          actorWorkspaceRoot = undefined;
        }
      }

      return {
        role: "member",
        actorPtyId,
        ...(actorHandle ? { actorHandle } : {}),
        ...(actorOwnerPtyId ? { actorOwnerPtyId } : {}),
        ...(actorOwnerHandle ? { actorOwnerHandle } : {}),
        ...(actorWorkspaceRoot ? { actorWorkspaceRoot } : {}),
        actorAccessProfile: conn.principal.accessProfile,
        isDescendantPty: (targetPtyId: string) =>
          this.ownershipAuth.isDescendant(targetPtyId, actorPtyId),
        isDescendantHandle: makeDescendantHandleChecker(actorHandle),
      };
    }

    // Legacy root-token connection downgraded via hello.principal.role === "member"
    const actorHandle = conn.boardPrincipal?.handle;
    const actorMember = actorHandle ? scope.members.get(actorHandle) : undefined;
    const actorWorkspaceRoot = normalizeCanonicalWorkspaceRoot(actorMember?.workspaceRoot);
    return {
      role: "member",
      ...(actorHandle ? { actorHandle } : {}),
      ...(actorMember?.ownerHandle ? { actorOwnerHandle: actorMember.ownerHandle } : {}),
      ...(actorWorkspaceRoot ? { actorWorkspaceRoot } : {}),
      isDescendantHandle: makeDescendantHandleChecker(actorHandle),
    };
  }

  private computeScopeDiscovery(
    conn: ClientConnection,
    scopeId: string,
    accountKey: string | undefined,
    includeHistory: boolean,
  ) {
    this.reconcileScopeGhostsIfLocal(accountKey, scopeId);
    const status = this.board.status({
      scopeId,
      ...(accountKey !== undefined ? { accountKey } : {}),
      ...(includeHistory ? { includeHistory } : {}),
    });
    const directory = this.board.store.getSessionDirectory(accountKey, scopeId);
    const livePtys =
      accountKey === undefined
        ? this.manager
            .list({ includeExited: false })
            .filter((s) => this.boardScopeForPty(s) === scopeId)
        : [];
    const actor = this.buildSessionDiscoveryActor(conn, scopeId, accountKey);
    const discovery = buildSessionDiscoveryView({
      members: status.members,
      sessionDirectory: directory.entries,
      livePtys,
      ownershipByPtyId: (ptyId) => this.ownershipAuth.getRecord(ptyId),
      actor,
      includeHistory,
    });
    return { status, actor, ...discovery };
  }

  private enforceMemberBoardPost(
    conn: ClientConnection,
    msg: BoardPostRequest,
  ): BoardPostRequest {
    if (conn.principal.role === "member" || conn.boardPrincipal?.role === "member") {
      if (!MEMBER_ALLOWED_BOARD_EVENT_KINDS.has(msg.kind)) {
        throw new ManagedPtyError(
          "board_access_denied",
          `Member principal cannot post event kind '${String(msg.kind)}'`,
        );
      }
    }

    if (conn.principal.role === "member") {
      const actorHandle = this.resolveVerifiedBoardHandle(conn);
      if (!actorHandle) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member principal has no verified board handle",
        );
      }
      const rawAuthor =
        msg.author && typeof msg.author === "object" && !Array.isArray(msg.author)
          ? msg.author
          : undefined;
      if (
        rawAuthor &&
        typeof rawAuthor.handle === "string" &&
        rawAuthor.handle.trim() &&
        rawAuthor.handle.trim() !== actorHandle
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          `Member '${actorHandle}' cannot spoof author handle '${rawAuthor.handle}'`,
        );
      }
      if (
        rawAuthor &&
        typeof rawAuthor.ptyId === "string" &&
        rawAuthor.ptyId.trim() &&
        rawAuthor.ptyId.trim() !== conn.principal.actorPtyId
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member cannot spoof author.ptyId",
        );
      }
      return {
        ...msg,
        author: {
          ...(rawAuthor ?? {}),
          handle: actorHandle,
          ptyId: conn.principal.actorPtyId,
        },
      };
    }

    const boundHandle = conn.boardPrincipal?.handle;
    if (boundHandle) {
      const rawAuthor =
        msg.author && typeof msg.author === "object" && !Array.isArray(msg.author)
          ? msg.author
          : undefined;
      if (
        rawAuthor &&
        typeof rawAuthor.handle === "string" &&
        rawAuthor.handle.trim() &&
        rawAuthor.handle.trim() !== boundHandle
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          `Bound principal '${boundHandle}' cannot spoof author handle '${rawAuthor.handle}'`,
        );
      }
      return {
        ...msg,
        author: {
          ...(rawAuthor ?? {}),
          handle: boundHandle,
        },
      };
    }
    return msg;
  }

  private enforceMemberBoardWait(
    conn: ClientConnection,
    msg: BoardWaitRequest,
  ): BoardWaitRequest {
    if (conn.principal.role === "member") {
      const actorHandle = this.resolveVerifiedBoardHandle(conn);
      if (!actorHandle) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member principal has no verified board handle",
        );
      }
      if (
        typeof msg.handle === "string" &&
        msg.handle.trim() &&
        msg.handle.trim() !== actorHandle
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          `Member '${actorHandle}' cannot wait as '${msg.handle}'`,
        );
      }
      return {
        ...msg,
        handle: actorHandle,
      };
    }

    const boundHandle = conn.boardPrincipal?.handle;
    if (boundHandle) {
      if (
        typeof msg.handle === "string" &&
        msg.handle.trim() &&
        msg.handle.trim() !== boundHandle
      ) {
        throw new ManagedPtyError(
          "board_access_denied",
          `Bound principal '${boundHandle}' cannot wait as '${msg.handle}'`,
        );
      }
      return {
        ...msg,
        handle: boundHandle,
      };
    }
    return msg;
  }

  private resolveBoardAccount(conn: ClientConnection, requested?: string): string | undefined {
    const bound = conn.boardPrincipal?.accountKey?.trim().toLowerCase();
    const reqNormalized =
      typeof requested === "string" && requested.trim() ? requested.trim().toLowerCase() : undefined;
    if (conn.principal.role === "member") {
      if (bound) {
        if (reqNormalized && reqNormalized !== bound) {
          throw new ManagedPtyError("board_access_denied", "Principal account mismatch");
        }
        return bound;
      }
      if (reqNormalized) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member principal cannot specify an external accountKey",
        );
      }
      return undefined;
    }
    if (bound) {
      if (reqNormalized && reqNormalized !== bound) {
        throw new ManagedPtyError("board_access_denied", "Principal account mismatch");
      }
      return bound;
    }
    return reqNormalized;
  }

  private assertBoardScopeAccess(conn: ClientConnection, scopeId: unknown): void {
    if (conn.principal.role === "member") {
      const boundScope = conn.boardPrincipal?.scopeId;
      if (!boundScope) {
        throw new ManagedPtyError(
          "board_access_denied",
          "Member principal has no workspace scope bound",
        );
      }
      if (scopeId !== boundScope) {
        throw new ManagedPtyError("board_access_denied", "Principal scope mismatch");
      }
      return;
    }
    const boundScope = conn.boardPrincipal?.scopeId;
    if (boundScope && scopeId !== boundScope) {
      throw new ManagedPtyError("board_access_denied", "Principal scope mismatch");
    }
  }
}
