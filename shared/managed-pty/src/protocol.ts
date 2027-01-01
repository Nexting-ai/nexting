import type {
  BoardClientMessage,
  BoardDistributedErrorCode,
  BoardPrincipalContext,
} from "./agent-board.js";

export const MANAGED_PTY_PROTOCOL_VERSION = 1 as const;
// Host and client share the runtime version even when bundled without a
// package manifest. Changes to process recognition need no wire format change.
export const MANAGED_PTY_DAEMON_VERSION = "0.3.0";

export const MANAGED_PTY_CAPABILITIES = [
  "osc7501_v04",
  "osc7577_resume",
  "bracketed_paste",
  "attachments",
  "interrupt",
  "retire_idle",
  "launch_session",
  "codex_launch_options",
  "occupancy_probe",
  "resume_journal",
  "agent_board",
  "workspace_isolation",
  "ownership_auth",
  "agent_board_distributed",
  "session_tracking",
  "session_title_discovery",
  "session_sibling_wake",
] as const;

// Optional. Only hosts with an installed local lead provider advertise this.
export const PA_HARNESS_CAPABILITY = "pa_harness";
export type ManagedPtyCapability = (typeof MANAGED_PTY_CAPABILITIES)[number] | typeof PA_HARNESS_CAPABILITY;

export const MANAGED_PTY_LIMITS = Object.freeze({
  minCols: 10,
  maxCols: 400,
  minRows: 2,
  maxRows: 200,
  defaultScrollback: 2000,
  maxScrollback: 10000,
  maxFrameBytes: 8 * 1024 * 1024,
  maxOutputChunkBytes: 16 * 1024,
  maxInputBytes: 64 * 1024,
  maxAttachmentBytes: 5 * 1024 * 1024,
  maxAttachmentsPerPrompt: 16,
  interruptEscapeIntervalMs: 80,
  interruptMaxWaitMs: 10_000,
  defaultCreditBytes: 256 * 1024,
  slowConsumerResyncBytes: 4 * 1024 * 1024,
  outputCoalesceMs: 16,
  syncOutputMaxHoldMs: 50,
  syncOutputMaxBytes: 256 * 1024,
  vtPauseHighWaterBytes: 512 * 1024,
  vtResumeLowWaterBytes: 128 * 1024,
  resizeDebounceMs: 80,
  maxRecentChunksBytes: 2 * 1024 * 1024,
});

export type DecimalOffset = string;

export type ClientKind = "desktop" | "mobile_relay" | "cli" | "internal";

export type AttachMode = "observe" | "control";

export type PtyLifecycleState = "running" | "exited";

export type ManagedAccessProfile = "read_only" | "workspace_write" | "full";

export type OwnershipPrincipalRole = "root" | "member";

export const MANAGED_ACCESS_PROFILES: readonly ManagedAccessProfile[] = [
  "read_only",
  "workspace_write",
  "full",
] as const;

export const RESERVED_OWNERSHIP_HANDLES = [
  "all",
  "coordinator",
  "next",
  "system",
  "root",
] as const;

export const RESERVED_OWNERSHIP_HANDLE_PREFIXES = ["coordinator-"] as const;

export const OWNERSHIP_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const RESERVED_OWNERSHIP_HANDLE_SET: ReadonlySet<string> = new Set(RESERVED_OWNERSHIP_HANDLES);

const ACCESS_PROFILE_RANK: Readonly<Record<ManagedAccessProfile, number>> = {
  read_only: 0,
  workspace_write: 1,
  full: 2,
};

export interface PtyOwnershipInput {
  handle?: string;
  ownerPtyId?: string;
  rootWorkspaceId?: string;
  accessProfile?: ManagedAccessProfile;
  canSpawnHelpers?: boolean;
}

export interface PtyOwnershipState {
  handle?: string;
  ownerPtyId?: string;
  ownerHandle?: string;
  rootWorkspaceId?: string;
  accessProfile: ManagedAccessProfile;
  canSpawnHelpers: boolean;
  createdAt: number;
}

export interface OwnershipTreeNode {
  ptyId: string;
  handle?: string;
  ownerPtyId?: string;
  ownerHandle?: string;
  rootWorkspaceId?: string;
  accessProfile: ManagedAccessProfile;
  canSpawnHelpers: boolean;
  state: PtyLifecycleState;
  helperPtyIds: string[];
}

export interface GetOwnershipTreeRequest {
  type: "pty.get_ownership_tree";
  requestId: string;
  rootWorkspaceId?: string;
}

export interface GetOwnershipTreeResult {
  nodes: OwnershipTreeNode[];
  retiredHandles: Record<string, string[]>;
}

export type AgentOscState = "unknown" | "idle" | "working" | "blocked" | "done" | "error";

export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface OscProgramStatus {
  state: AgentOscState;
  kind?: Osc7501BlockedKind;
  progress?: number;
  id?: string;
  app?: string;
  title?: string;
  msg?: string;
  detail?: string;
  raw: string;
  updatedAt: number;
}

export interface OscResumeSpec {
  pid: number;
  argv: string[];
  cwd?: string;
  reportedAt: number;
}

export type WorkspaceIsolationMode = "inherit" | "share" | "branch";

export type WorkspaceIsolationStatus = "active" | "retained" | "cleaned";

export interface WorkspaceIsolationRequest {
  mode: WorkspaceIsolationMode;
  baseRef?: string;
  branchName?: string;
  label?: string;
}

export interface WorkspaceIsolationState {
  workspaceIsolationId: string;
  mode: WorkspaceIsolationMode;
  requestedCwd: string;
  resolvedCwd: string;
  repoRoot?: string;
  baseRef?: string;
  branchName?: string;
  isolatedPath?: string;
  provisionedAt: number;
  cleanedAt?: number;
  status: WorkspaceIsolationStatus;
  ownerPtyId?: string;
  ownerWorkspaceId?: string;
}

export interface CleanupWorkspaceRequest {
  type: "pty.cleanup_workspace";
  requestId: string;
  ptyId?: string;
  workspaceIsolationId?: string;
  force?: boolean;
}

export interface CleanupWorkspaceResult {
  ok: boolean;
  workspaceIsolationId: string;
  mode: WorkspaceIsolationMode;
  cleaned: boolean;
  status: WorkspaceIsolationStatus;
  reason?: string;
  unlanded?: {
    dirtyFiles: number;
    unmergedCommits: number;
  };
}

export interface ListWorkspacesRequest {
  type: "pty.list_workspaces";
  requestId: string;
  includeCleaned?: boolean;
}

export interface ListWorkspacesResult {
  workspaces: WorkspaceIsolationState[];
}

export interface ObservedAgentSession {
  engine: Exclude<ManagedAgentEngine, "shell">;
  nativeSessionId: string;
  verified: boolean;
  observedAt: number;
}

export interface PtyMetadata {
  /** Host assertions at creation. Do not accept these fields from a metadata patch. */
  paRole?: true;
  botDir?: string;
  projectPath?: string;
  /** Base at PTY creation, independent of the viewer's current window theme. */
  terminalAppearance?: "light" | "dark";
  engine?: string;
  label?: string;
  displayTitle?: string;
  conversationId?: string;
  workspaceName?: string;
  workspaceRoot?: string;
  sidebarOrder?: number;
  workspaceId?: string;
  matterId?: string;
  nativeSessionId?: string;
  nativeSessionVerified?: boolean;
  observedAgent?: ObservedAgentSession;
  title?: string;
  oscStatus?: OscProgramStatus;
  resumeSpec?: OscResumeSpec;
  workspaceIsolation?: WorkspaceIsolationState;
  ownership?: PtyOwnershipState;
}

export interface PtySummary {
  ptyId: string;
  command: string;
  args: string[];
  cwd: string;
  pid?: number;
  cols: number;
  rows: number;
  state: PtyLifecycleState;
  createdAt: number;
  exitedAt?: number;
  exitCode: number | null;
  signal: string | null;
  offset: DecimalOffset;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
  viewerCount: number;
  observerCount: number;
  metadata: PtyMetadata;
}

export type TerminalColorScheme = "dark" | "light";

export interface TerminalThemeSpec {
  colorScheme?: TerminalColorScheme;
  /** 6-digit hex foreground RGB (with or without leading `#`, e.g. `181a1f`). */
  fgRgb?: string;
  /** 6-digit hex background RGB (with or without leading `#`, e.g. `ffffff`). */
  bgRgb?: string;
}

export interface NormalizedTerminalTheme {
  colorScheme: TerminalColorScheme;
  fgRgb: string;
  bgRgb: string;
}

const HEX6_RE = /^#?([0-9a-fA-F]{6})$/;

export const DEFAULT_DARK_TERMINAL_THEME: Readonly<NormalizedTerminalTheme> = Object.freeze({
  colorScheme: "dark",
  fgRgb: "eceff4",
  bgRgb: "17181c",
});

export const DEFAULT_LIGHT_TERMINAL_THEME: Readonly<NormalizedTerminalTheme> = Object.freeze({
  colorScheme: "light",
  fgRgb: "181a1f",
  bgRgb: "ffffff",
});

function parseHex6(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const m = HEX6_RE.exec(raw.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}

function inferColorSchemeFromBg(bgRgb: string): TerminalColorScheme {
  const r = parseInt(bgRgb.slice(0, 2), 16);
  const g = parseInt(bgRgb.slice(2, 4), 16);
  const b = parseInt(bgRgb.slice(4, 6), 16);
  // ITU-R BT.709 relative luma threshold
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma >= 128 ? "light" : "dark";
}

export function normalizeTerminalTheme(theme?: TerminalThemeSpec | null): NormalizedTerminalTheme {
  const parsedBg = parseHex6(theme?.bgRgb);
  const parsedFg = parseHex6(theme?.fgRgb);
  const colorScheme: TerminalColorScheme =
    theme?.colorScheme === "light" || theme?.colorScheme === "dark"
      ? theme.colorScheme
      : parsedBg
        ? inferColorSchemeFromBg(parsedBg)
        : "dark";
  const base = colorScheme === "light" ? DEFAULT_LIGHT_TERMINAL_THEME : DEFAULT_DARK_TERMINAL_THEME;
  return {
    colorScheme,
    fgRgb: parsedFg ?? base.fgRgb,
    bgRgb: parsedBg ?? base.bgRgb,
  };
}

export function validateTerminalTheme(raw: unknown): NormalizedTerminalTheme {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ManagedPtyError("invalid_args", "theme must be a non-null object");
  }
  const obj = raw as Record<string, unknown>;
  const hasScheme = obj.colorScheme !== undefined;
  const hasFg = obj.fgRgb !== undefined;
  const hasBg = obj.bgRgb !== undefined;
  if (!hasScheme && !hasFg && !hasBg) {
    throw new ManagedPtyError("invalid_args", "theme must specify colorScheme, fgRgb, or bgRgb");
  }
  if (hasScheme && obj.colorScheme !== "light" && obj.colorScheme !== "dark") {
    throw new ManagedPtyError("invalid_args", "theme.colorScheme must be 'light' or 'dark'");
  }
  if (hasFg && !parseHex6(obj.fgRgb)) {
    throw new ManagedPtyError("invalid_args", "theme.fgRgb must be a 6-digit hex color");
  }
  if (hasBg && !parseHex6(obj.bgRgb)) {
    throw new ManagedPtyError("invalid_args", "theme.bgRgb must be a 6-digit hex color");
  }
  return normalizeTerminalTheme(obj as TerminalThemeSpec);
}

export interface SpawnPtyRequest {
  type: "pty.spawn";
  requestId: string;
  command: string;
  args?: string[];
  cwd: string;
  envOverrides?: Record<string, string>;
  theme?: TerminalThemeSpec;
  cols?: number;
  rows?: number;
  scrollback?: number;
  workspaceIsolation?: WorkspaceIsolationRequest;
  metadata?: Pick<
    PtyMetadata,
    | "engine"
    | "label"
    | "displayTitle"
    | "conversationId"
    | "workspaceName"
    | "workspaceRoot"
    | "sidebarOrder"
    | "workspaceId"
    | "matterId"
    | "nativeSessionId"
  >;
  ownership?: PtyOwnershipInput;
}

export interface AttachPtyRequest {
  type: "pty.attach";
  requestId: string;
  ptyId: string;
  mode?: AttachMode;
  takeover?: boolean;
  cols?: number;
  rows?: number;
  historyLines?: number;
  lastOffset?: DecimalOffset;
}

export interface DetachPtyRequest {
  type: "pty.detach";
  requestId: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
}

export interface SetModeRequest {
  type: "pty.set_mode";
  requestId: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
  mode: AttachMode;
  takeover?: boolean;
  cols?: number;
  rows?: number;
}

export interface InputPtyRequest {
  type: "pty.input";
  requestId?: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
  seq: DecimalOffset;
  dataBase64: string;
}

export type PromptAttachmentStyle = "bracketed" | "at";

export interface PromptAttachmentInput {
  path: string;
  style?: PromptAttachmentStyle;
}

export interface SendPromptRequest {
  type: "pty.send_prompt";
  requestId: string;
  ptyId: string;
  text: string;
  submit?: boolean;
  bracketedPaste?: boolean | "auto";
  attachments?: PromptAttachmentInput[];
}

export interface PutAttachmentRequest {
  type: "pty.put_attachment";
  requestId: string;
  ptyId: string;
  filename?: string;
  mimeType?: string;
  dataBase64: string;
}

export interface PutAttachmentResult {
  attachmentId: string;
  path: string;
  sizeBytes: number;
  mimeType?: string;
}

export type InterruptStrategy = "auto" | "escape" | "ctrl_c";

export interface InterruptPtyRequest {
  type: "pty.interrupt";
  requestId: string;
  ptyId: string;
  strategy?: InterruptStrategy;
  waitForIdleMs?: number;
}

export interface InterruptPtyResult {
  ok: boolean;
  ptyId: string;
  strategy: "escape" | "ctrl_c";
  settled: boolean;
  oscState?: AgentOscState;
  error?: string;
}

export type ManagedAgentEngine =
  | "claude"
  | "codex"
  | "pi"
  | "kimi"
  | "opencode"
  | "gemini"
  | "shell";

export type LaunchSessionMode = "new" | "resume";
export type LaunchPermissionMode = "default" | "bypass" | "read-only";
export const CODEX_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type ReasoningEffort = typeof CODEX_REASONING_EFFORTS[number];

export type SessionOccupancyState =
  | "managed_here"
  | "idle_static"
  | "external_occupied"
  | "dual_conflict";

export interface OccupancyHolder {
  kind: "managed_pty" | "external_cli" | "external_app";
  pid?: number;
  ptyId?: string;
  command?: string;
  source: string;
}

export interface SessionOccupancyReport {
  engine: string;
  nativeSessionId: string;
  state: SessionOccupancyState;
  holders: OccupancyHolder[];
  checkedAt: number;
  notes?: string[];
}

export const OCCUPANCY_PROBE_FAILURE_NOTES: ReadonlySet<string> = new Set<string>([
  "ps_probe_failed",
  "lsof_probe_failed",
  "win32_process_probe_failed",
  "win32_open_file_probe_failed",
  "win32_elevated_target_cmdline_hidden",
  "posix_process_probes_unavailable_on_win32",
]);

export function isOccupancyProbeFailureNote(note: string): boolean {
  const trimmed = note.trim();
  if (!trimmed) return false;
  return (
    OCCUPANCY_PROBE_FAILURE_NOTES.has(trimmed) ||
    /_probe_failed$/.test(trimmed) ||
    /_probes_unavailable(?:$|_)/.test(trimmed) ||
    /_cmdline_hidden$/.test(trimmed)
  );
}

export function hasOccupancyProbeFailure(notes: unknown): boolean {
  if (notes === undefined || notes === null) return false;
  if (!Array.isArray(notes)) return true;
  return notes.some((note) =>
    typeof note === "string" ? isOccupancyProbeFailureNote(note) : true,
  );
}

export const PA_HARNESS_ENGINES = ["pi", "codex", "claude"] as const;
export type PaHarnessEngine = (typeof PA_HARNESS_ENGINES)[number];

/** Root-to-host launch input. Credentials must stay out of command arguments and summaries. */
export interface PaLaunchConfig {
  botDir: string;
  projectPath: string;
  nextingScriptPath: string;
  paSessionId?: string;
  paToken?: string;
  mcpConfigPath?: string;
  skillsDir?: string;
  nextingHarnessRoot?: string;
}

export interface LaunchSessionRequest {
  type: "pty.launch_session";
  pa?: PaLaunchConfig;
  requestId: string;
  engine: ManagedAgentEngine;
  cwd: string;
  mode?: LaunchSessionMode;
  nativeSessionId?: string;
  model?: string;
  permissionMode?: LaunchPermissionMode;
  reasoningEffort?: ReasoningEffort;
  serviceTier?: string;
  commandOverride?: string;
  theme?: TerminalThemeSpec;
  cols?: number;
  rows?: number;
  scrollback?: number;
  reuseExisting?: boolean;
  checkOccupancy?: boolean;
  workspaceIsolation?: WorkspaceIsolationRequest;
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
  ownership?: PtyOwnershipInput;
}

export interface LaunchSessionResult {
  summary: PtySummary;
  created: boolean;
  reused: boolean;
  attachmentStyle: PromptAttachmentStyle;
  occupancy?: SessionOccupancyReport;
  workspaceIsolation?: WorkspaceIsolationState;
}

export interface ProbeOccupancyRequest {
  type: "pty.probe_occupancy";
  requestId: string;
  engine: string;
  nativeSessionId: string;
}

export interface ResumableSessionEntry {
  ptyId: string;
  pid: number;
  argv: string[];
  cwd?: string;
  reportedAt: number;
  updatedAt: number;
  engine?: string;
  label?: string;
  workspaceId?: string;
  matterId?: string;
  nativeSessionId?: string;
}

export interface ListResumableRequest {
  type: "pty.list_resumable";
  requestId: string;
}

export interface ResizePtyRequest {
  type: "pty.resize";
  requestId?: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
  cols: number;
  rows: number;
}

export interface CreditPtyRequest {
  type: "pty.credit";
  ptyId: string;
  attachEpoch: DecimalOffset;
  ackOffset: DecimalOffset;
}

export interface ResyncPtyRequest {
  type: "pty.resync";
  requestId?: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
  historyLines?: number;
}

export interface StopPtyRequest {
  type: "pty.stop";
  requestId: string;
  ptyId: string;
  signal?: string;
  cleanupWorkspace?: boolean;
  forceCleanupWorkspace?: boolean;
}

export interface StopPtyResult extends PtySummary {
  workspaceCleanup?: CleanupWorkspaceResult;
  orphanedHelperPtyIds?: string[];
}

export interface ReadScreenRequest {
  type: "pty.read_screen";
  requestId: string;
  ptyId: string;
  lines?: number;
}

export interface UpdateMetadataRequest {
  type: "pty.update_metadata";
  requestId: string;
  ptyId: string;
  patch: Partial<
    Pick<
      PtyMetadata,
      | "engine"
      | "label"
      | "displayTitle"
      | "conversationId"
      | "workspaceName"
      | "workspaceRoot"
      | "sidebarOrder"
      | "workspaceId"
      | "matterId"
      | "nativeSessionId"
      | "nativeSessionVerified"
    >
  >;
}

export interface SetThemePtyRequest {
  type: "pty.set_theme";
  requestId: string;
  ptyId?: string;
  theme: TerminalThemeSpec;
}

export interface ListPtysRequest {
  type: "pty.list";
  requestId: string;
  includeExited?: boolean;
}

export interface InspectPtyRequest {
  type: "pty.inspect";
  requestId: string;
  ptyId: string;
}

export interface DaemonStatusRequest {
  type: "daemon.status";
  requestId: string;
}

export interface DaemonShutdownRequest {
  type: "daemon.shutdown";
  requestId: string;
  forceStopPtys?: boolean;
}

export interface DaemonRetireIfIdleRequest {
  type: "daemon.retire_if_idle";
  requestId: string;
}

export interface DaemonRetireIfIdleResult {
  retired: boolean;
  runningPtyCount: number;
  reason?: string;
}

export interface HelloRequest {
  type: "hello";
  protocolVersion: typeof MANAGED_PTY_PROTOCOL_VERSION;
  token?: string;
  scopedToken?: string;
  clientId: string;
  clientKind: ClientKind;
  principal?: BoardPrincipalContext;
}

export type ClientMessage =
  | HelloRequest
  | DaemonStatusRequest
  | DaemonShutdownRequest
  | DaemonRetireIfIdleRequest
  | SpawnPtyRequest
  | LaunchSessionRequest
  | ProbeOccupancyRequest
  | ListResumableRequest
  | ListPtysRequest
  | InspectPtyRequest
  | GetOwnershipTreeRequest
  | AttachPtyRequest
  | DetachPtyRequest
  | SetModeRequest
  | InputPtyRequest
  | SendPromptRequest
  | PutAttachmentRequest
  | InterruptPtyRequest
  | ResizePtyRequest
  | CreditPtyRequest
  | ResyncPtyRequest
  | ReadScreenRequest
  | UpdateMetadataRequest
  | SetThemePtyRequest
  | StopPtyRequest
  | BoardClientMessage
  | CleanupWorkspaceRequest
  | ListWorkspacesRequest;

export interface HelloAckEvent {
  type: "hello_ack";
  protocolVersion: typeof MANAGED_PTY_PROTOCOL_VERSION;
  daemonId: string;
  pid: number;
  startedAt: number;
  daemonVersion?: string;
  capabilities?: string[];
  principalRole?: OwnershipPrincipalRole;
  actorPtyId?: string;
  actorHandle?: string;
}

export type HelloOk = HelloAckEvent;

export interface OkReply {
  type: "ok";
  requestId: string;
  data?: unknown;
}

export interface ErrorEvent {
  type: "error";
  requestId?: string;
  code: string;
  message: string;
}

export interface PtyAttachedEvent {
  type: "pty.attached";
  requestId: string;
  ptyId: string;
  attachEpoch: DecimalOffset;
  mode: AttachMode;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
  cols: number;
  rows: number;
  cutOffset: DecimalOffset;
  paintBase64: string;
  resumedFromOffset?: boolean;
  state: PtyLifecycleState;
  exitCode: number | null;
  signal: string | null;
  metadata: PtyMetadata;
}

export interface PtyDataEvent {
  type: "pty.data";
  ptyId: string;
  attachEpoch: DecimalOffset;
  seq: DecimalOffset;
  offset: DecimalOffset;
  nextOffset: DecimalOffset;
  dataBase64: string;
}

export interface PtyResyncPaintEvent {
  type: "pty.resync_paint";
  ptyId: string;
  attachEpoch: DecimalOffset;
  cols: number;
  rows: number;
  cutOffset: DecimalOffset;
  paintBase64: string;
  reason: "slow_consumer" | "offset_missed" | "client_requested" | "mode_change";
}

export interface PtyModeChangedEvent {
  type: "pty.mode_changed";
  ptyId: string;
  attachEpoch: DecimalOffset;
  mode: AttachMode;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
  reason: "granted" | "takeover" | "downgraded" | "released";
}

export interface PtyResizeNoticeEvent {
  type: "pty.resize_notice";
  attachEpoch?: DecimalOffset;
  ptyId: string;
  cols: number;
  rows: number;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
}

export interface PtyMetaUpdatedEvent {
  type: "pty.meta_updated";
  attachEpoch?: DecimalOffset;
  ptyId: string;
  metadata: PtyMetadata;
  oscStatusCleared?: boolean;
  resumeSpecCleared?: boolean;
}

export interface PtyExitedEvent {
  type: "pty.exited";
  attachEpoch?: DecimalOffset;
  ptyId: string;
  exitOffset: DecimalOffset;
  exitCode: number | null;
  signal: string | null;
}

export interface PtyPromptAckEvent {
  type: "pty.prompt_ack";
  requestId: string;
  ptyId: string;
  ok: boolean;
  error?: string;
}

export type ServerMessage =
  | HelloAckEvent
  | OkReply
  | ErrorEvent
  | PtyAttachedEvent
  | PtyDataEvent
  | PtyResyncPaintEvent
  | PtyModeChangedEvent
  | PtyResizeNoticeEvent
  | PtyMetaUpdatedEvent
  | PtyExitedEvent
  | PtyPromptAckEvent;

export type ManagedPtyErrorCode = BoardDistributedErrorCode | (string & {});

export class ManagedPtyError extends Error {
  constructor(
    public readonly code: ManagedPtyErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "ManagedPtyError";
  }
}

export function isManagedAccessProfile(value: unknown): value is ManagedAccessProfile {
  return value === "read_only" || value === "workspace_write" || value === "full";
}

export function accessProfileRank(profile: ManagedAccessProfile): number {
  return ACCESS_PROFILE_RANK[profile];
}

export function compareAccessProfile(a: ManagedAccessProfile, b: ManagedAccessProfile): number {
  return ACCESS_PROFILE_RANK[a] - ACCESS_PROFILE_RANK[b];
}

export function canGrantAccessProfile(
  actorProfile: ManagedAccessProfile,
  requestedProfile: ManagedAccessProfile,
): boolean {
  return compareAccessProfile(actorProfile, requestedProfile) >= 0;
}

export function isReservedOwnershipHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase();
  if (!lower) return false;
  if (RESERVED_OWNERSHIP_HANDLE_SET.has(lower)) return true;
  return RESERVED_OWNERSHIP_HANDLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function validateOwnershipHandle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ManagedPtyError("invalid_ownership_handle", "Ownership handle must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ManagedPtyError("invalid_ownership_handle", "Ownership handle must not be empty");
  }
  if (isReservedOwnershipHandle(trimmed)) {
    throw new ManagedPtyError(
      "ownership_handle_reserved",
      `Ownership handle '${trimmed}' is reserved`,
    );
  }
  if (raw !== trimmed || !OWNERSHIP_HANDLE_RE.test(raw)) {
    throw new ManagedPtyError(
      "invalid_ownership_handle",
      "Ownership handle must match /^[a-z0-9][a-z0-9_-]{0,31}$/",
    );
  }
  return raw;
}

const UINT64_RE = /^(?:0|[1-9][0-9]{0,19})$/;
const UINT64_MAX = (1n << 64n) - 1n;

export function parseDecimalOffset(value: unknown, field = "offset"): bigint {
  if (typeof value !== "string" || !UINT64_RE.test(value)) {
    throw new ManagedPtyError("invalid_offset", `${field} must be a uint64 decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > UINT64_MAX) {
    throw new ManagedPtyError("invalid_offset", `${field} exceeds uint64 max`);
  }
  return parsed;
}

export function addDecimalOffset(base: DecimalOffset, deltaBytes: number): DecimalOffset {
  if (!Number.isInteger(deltaBytes) || deltaBytes < 0) {
    throw new ManagedPtyError("invalid_offset", "deltaBytes must be a non-negative integer");
  }
  const next = parseDecimalOffset(base) + BigInt(deltaBytes);
  if (next > UINT64_MAX) {
    throw new ManagedPtyError("offset_overflow", "offset exceeds uint64 max");
  }
  return next.toString();
}

export function clampGeometry(
  cols: unknown,
  rows: unknown,
  fallback: { cols: number; rows: number } = { cols: 120, rows: 36 },
): { cols: number; rows: number } {
  const c =
    typeof cols === "number" && Number.isFinite(cols)
      ? Math.max(MANAGED_PTY_LIMITS.minCols, Math.min(MANAGED_PTY_LIMITS.maxCols, Math.round(cols)))
      : fallback.cols;
  const r =
    typeof rows === "number" && Number.isFinite(rows)
      ? Math.max(MANAGED_PTY_LIMITS.minRows, Math.min(MANAGED_PTY_LIMITS.maxRows, Math.round(rows)))
      : fallback.rows;
  return { cols: c, rows: r };
}

export function encodeLengthPrefixed(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length === 0 || payload.length > MANAGED_PTY_LIMITS.maxFrameBytes) {
    throw new ManagedPtyError("frame_too_large", `Frame size ${payload.length} exceeds limit`);
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export class LengthPrefixedDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = MANAGED_PTY_LIMITS.maxFrameBytes) {}

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    if (this.buffer.length + chunk.length > this.maxFrameBytes + 4) {
      this.buffer = Buffer.alloc(0);
      throw new ManagedPtyError("frame_overflow", "IPC frame buffer overflow");
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length < 2 || length > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new ManagedPtyError("invalid_frame_length", `Invalid frame length: ${length}`);
      }
      if (this.buffer.length < 4 + length) break;
      const jsonText = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        throw new ManagedPtyError("invalid_frame_json", "Malformed JSON frame");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ManagedPtyError("invalid_frame_schema", "Frame root must be an object");
      }
      messages.push(parsed);
    }
    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
