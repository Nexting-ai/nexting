import type { HandoffBridgeAdmissionPrecondition as BridgeAdmissionPrecondition, HandoffRawBridgeDeliveryAck as RawBridgeDeliveryAck } from "./scheduler/index.js";
// Wire protocol between the cc-bridge (user's Mac) and Nexting cloud.
// The control service implements the other side of this protocol.

import type {
  SessionInfo,
  TranscriptEntry,
  DirEntry,
  FilePreview,
  SkillEntry,
  CommandEntry,
} from "./types.js";
import type {
  CodexPatchActionRequest,
  CodexPatchActionResult,
} from "./codex-patch-actions.js";
import type {
  CCSubagentFailureCode,
  CCSubagentNextAction,
  CCSubagentStatus,
} from "./cc-subagent-types.js";
import type { CCSubagentEntry } from "./cc-subagent-window.js";
import type { CursorCapabilitySnapshot } from "./cursor/acp-capabilities.js";

export type E2ERouting = {
  e2eKeyRevision?: number;
  e2ePeerRevision?: number;
  /** Live protected frames use canonical AAD v2; absent only for disabled/history compatibility. */
  e2eAadVersion?: 2;
  /** Random per-frame id authenticated by AAD (diagnostics/correlation, not the replay high-water). */
  e2eFrameId?: string;
  /** Stable authenticated sender namespace for the crash-safe monotonic sequence. */
  e2eSenderDeviceId?: string;
  /** Persisted per-account/engine/sender monotonic sequence; never reused. */
  e2eSequence?: number;
  /**
   * Fresh Bridge-process epoch. Authenticated Bridge frames advertise it and
   * every enabled phone command must echo the current hello value.
   */
  e2eBridgeEpoch?: string;
  /**
   * Mandatory live v2 whole-frame proof. Snapshots carry one proof per session;
   * other protected frames carry one envelope. Absent only when E2E is off.
   */
  e2eFrameProof?: string | Record<string, string>;
};

export type OwnershipFence = {
  uid: string;
  bridgeId: string;
  epoch: number;
};

export type CCSubagentSummary = {
  parentHandle: string;
  childHandle?: string;
  parentSessionId: string;
  toolUseId: string;
  toolUsePlacementIndex: number;
  resultOnlyPlacementIndex?: number;
  cardAnchor: string;
  agentId?: string;
  parentAgentId?: string;
  agentType?: string;
  identityState: "pending" | "authoritative";
  status: CCSubagentStatus;
  resetEpoch?: number;
  generation?: string;
  revision?: number;
  detailAvailable: boolean;
  failureCode?: CCSubagentFailureCode;
  failureSummary?: string;
  nextAction?: CCSubagentNextAction;
  startedAt?: string;
  updatedAt?: string;
  endedAt?: string;
};

export type CCSubagentRequestRouting = E2ERouting & {
  requestId: string;
  sessionId: string;
  ownership: OwnershipFence;
  parentHandle: string;
  childHandle: string;
  cardAnchor: string;
};

// Bridge -> Cloud
export type BridgeCapabilitiesV2 = {
  protocolVersion: 2;
  atomicCreateTurn: boolean;
  approvalKinds: CodexControlKind[];
  desktopFollower: boolean;
  runtimes: Array<"managed" | "desktop">;
  distribution?: "nexting-mac-managed";
  encryptedAtomicCreate: boolean;
  /** Explicit desktop_app and managed_pty on create must be honored or rejected. */
  codexHostSelection?: true;
  e2eVersions: Array<1 | 2>;
  /** Native session-title mutation is supported for this bridge engine. */
  sessionRename?: boolean;
  /** Transcript RPCs are acknowledged before potentially slow disk work. */
  transcriptAck?: boolean;
  transcriptByteWindows?: boolean;
  /** Opt-in history windows up to 192 KiB; old clients keep 24 KiB. */
  transcriptAdaptiveWindows?: boolean;
  /** Native mutations publish a same-request durable sidebar projection. */
  correlatedProjection?: boolean;
  /** Encrypted, opaque-handle CC subagent transcript lane. */
  subagentLaneV2?: 1;
  /** History honors cc_get_transcript.questionReplies (Codex async answers). */
  transcriptQuestionReplies?: boolean;
  /** cc_refresh_sessions.codexWindow (pages / includeIds) is honored and each
   * snapshot is preceded by a plaintext `codex_sidebar_window` frame. */
  codexSidebarWindow?: 1;
};
export type E2ECapabilities = {
  envelopeVersions: readonly ["e2e:v1"];
  policyRevisionAck: true;
  protectedFrames: readonly string[];
  encryptedMedia: boolean;
  encryptedPushPreview: boolean;
  bridgeEpoch: "per_process_echo_required";
  aadVersions: readonly [2];
  replayProtection: "persistent_sender_sequence";
  sequencePersistence: {
    restoreProtection: "trusted_anchor" | "crash_safe_local_only";
    requiresExplicitRekeyAfterRestore: boolean;
  };
};
export type CcHello = {
  type: "cc_hello";
  host: string;
  version: string;
  bridgeId?: string;
  accountDeviceId?: string;
  machineName?: string;
  executionAvailable?: boolean;
  executionUnavailableCode?: string;
  executionUnavailableReason?: string;
  capabilities?: BridgeCapabilitiesV2;
  e2eBridgeEpoch?: string;
  e2eCapabilities?: E2ECapabilities;
};
// Since 0.6.0 codex sessions also carry origin/openIn/appChat (optional —
// see SessionInfo); claude sessions never set them.
export type CodexSessionListHealth = {
  source: "official_sidebar" | "disk_fallback";
  observedAt: number;
  lastOfficialAt: number | null;
};

export type CcSnapshot = E2ERouting & {
  type: "cc_snapshot";
  sessions: SessionInfo[];
  executionAvailable?: boolean;
  executionUnavailableCode?: string;
  executionUnavailableReason?: string;
  requestId?: string;
  sessionListHealth?: CodexSessionListHealth;
};
export type CcTranscriptResult = E2ERouting & {
  type: "cc_transcript_result";
  requestId: string;
  sessionId: string;
  parentSessionId?: string;
  observation?: import("./engine/codex-observation.js").CodexObservation;
  ownership?: OwnershipFence;
  parentHandle?: string;
  entries: TranscriptEntry[];
  /** Absolute index of entries[0] in the transcript. */
  startIndex: number;
  /** Authoritative transcript entry count at read time. */
  total?: number;
  sourceEpoch?: string;
  notFound: boolean;
  subagents?: CCSubagentSummary[];
  error?: "ambiguous_session" | "unknown_parent_handle" | "parent_identity_conflict" | "subagent_not_authorized" | "subagent_unavailable" | "history_source_changed" | "history_record_too_large";
};
export type CcTranscriptAck = E2ERouting & {
  type: "cc_transcript_ack";
  requestId: string;
  sessionId: string;
  ownership?: OwnershipFence;
  parentHandle?: string;
  childHandle?: string;
  cardAnchor?: string;
};
export type CCSubagentTranscriptResult = CCSubagentRequestRouting & {
  type: "cc_subagent_transcript_result";
  toolUseId: string;
  resetEpoch: number;
  generation: string;
  revision: number;
  authoritativeReset: boolean;
  startIndex: number;
  total: number;
  entries: CCSubagentEntry[];
  failureSummary?: string;
  error?: CCSubagentRpcError;
};
export type CCSubagentFilePreviewError =
  | "unknown_parent_handle"
  | "parent_identity_conflict"
  | "unknown_child_handle"
  | "subagent_identity_conflict"
  | "subagent_entry_conflict"
  | "entry_path_mismatch"
  | "relative_path_context_missing"
  | "workspace_removed"
  | "file_access_denied"
  | "file_not_found"
  | "file_changed"
  | "unsupported_file_type";
export type CCSubagentRpcError =
  | CCSubagentFilePreviewError
  | "subagent_identity_pending"
  | "subagent_clone_ambiguous"
  | "same_epoch_different_generation"
  | "detail_unavailable";
export type CCSubagentFilePreviewPayload = {
  ok: boolean;
  name?: string;
  kind?: "text" | "image" | "pdf" | "binary" | "unsupported";
  mimeType?: string;
  sizeBytes?: number;
  lineStart?: number;
  truncated?: boolean;
  text?: string;
  contentBase64?: string;
  error?: CCSubagentRpcError;
};
export type CCSubagentFilePreviewResult = CCSubagentRequestRouting &
  CCSubagentFilePreviewPayload & {
    type: "cc_subagent_file_preview_result";
    toolUseId: string;
    resetEpoch: number;
    generation: string;
    absoluteIndex: number;
    entryIdentity: string;
    pathOrdinal: number;
    /** Safe routing-only enum; the detailed error leaf remains encrypted. */
    routingError?: CCSubagentRpcError;
  };
export type CCSubagentChanged = E2ERouting & {
  type: "cc_subagent_changed";
  sessionId: string;
  ownership: OwnershipFence;
  parentHandle: string;
  childHandle: string;
  cardAnchor: string;
  toolUseId: string;
  resetEpoch: number;
  generation: string;
  revision: number;
  status: CCSubagentStatus;
  authoritativeReset?: boolean;
};
export type CCOwnershipFenceChanged = E2ERouting & {
  type: "cc_ownership_fence_changed";
  sessionId: string;
  ownership: OwnershipFence;
};
export type CcDirResult = {
  type: "cc_dir_result";
  requestId: string;
  path: string;
  parent: string;
  entries: DirEntry[];
  error?: string;
};
export type CcFileResult = FilePreview & {
  type: "cc_file_result";
  requestId: string;
};
export type CcFileStreamBegin = E2ERouting & {
  type: "cc_file_stream_begin";
  requestId: string;
  sessionId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
};
export type CcFileStreamChunk = E2ERouting & {
  type: "cc_file_stream_chunk";
  requestId: string;
  sessionId: string;
  sequence: number;
  contentBase64: string;
};
export type CcFileStreamEnd = {
  type: "cc_file_stream_end";
  requestId: string;
  bytesSent: number;
};
export type CcFileStreamError = {
  type: "cc_file_stream_error";
  requestId: string;
  error: string;
};
export type CcSkillsResult = {
  type: "cc_skills_result";
  requestId: string;
  skills: SkillEntry[];
  commands: CommandEntry[];
  error?: string;
};
// Live token-usage snapshot — answered without sending a message (CC: OAuth
// usage endpoint; Codex: latest stream-derived rate_limit cache).
export type UsageWindowInfo = {
  sourceUpdatedAt?: number;
  id: string; // "five_hour" | "seven_day" | "seven_day_spark" | "seven_day_<model>"
  usedPercent: number | null;
  resetsAt: number | null; // epoch seconds
};
export type CcUsageResult = {
  sourceScope?: string;
  type: "cc_usage_result";
  requestId: string;
  windows: UsageWindowInfo[];
  error?: string;
};
export type CcGetUsage = { type: "cc_get_usage"; requestId: string };

export type CodexPatchActionFrame = CodexPatchActionRequest &
  E2ERouting & {
    type: "codex_patch_action";
    intent: "codex_patch_action";
  };
export type CodexPatchActionResultFrame = CodexPatchActionResult &
  E2ERouting & {
    type: "codex_patch_action_result";
  };

// Model info — current model+effort and the selectable list (powers the model
// picker). No message sent; list is engine-maintained, current read from config.
export type ModelOptionInfo = {
  model: string;
  effort: string | null;
  label: string;
  desc?: string | null;
  serviceTiers?: { id: string; name: string; desc: string | null }[];
};
export type CcModelInfoResult = {
  type: "cc_model_info_result";
  requestId: string;
  current: {
    model: string | null;
    effort: string | null;
    serviceTier?: string | null;
  };
  available: ModelOptionInfo[];
  error?: string;
};
export type CcGetModelInfo = { type: "cc_get_model_info"; requestId: string };

export type Heartbeat = {
  type: "heartbeat";
  /** Codex Desktop message-question leases; identifiers only, never content. */
  activeAsyncControls?: Array<{ sessionId: string; controlRequestId: string }>;
  sessionListHealth?: CodexSessionListHealth;
  /** Codex bridges only: the desktop app (ChatGPT/Codex) is reachable on the
   * local IPC bus (socket exists AND handshake done) — i.e. desktop-hosted
   * threads can actually be driven. Omitted by CC bridges and by codex
   * bridges older than the field; the cloud treats "absent" as unknown. */
  desktopAlive?: boolean;
};
export type BridgeUpdateStatusState =
  | "checking"
  | "current"
  | "available"
  | "installing"
  | "staged"
  | "updated"
  | "skipped"
  | "error";
export type BridgeUpdateStatus = {
  state: BridgeUpdateStatusState;
  currentVersion: string;
  latestVersion?: string;
  installedVersion?: string | null;
  relaunch: boolean;
  error?: string;
  at: number;
};
export type BridgeUpdateStatusFrame = BridgeUpdateStatus & {
  type: "bridge_update_status";
};

// --- v2 remote-control: live session frames (bridge -> cloud -> phone) ---
// `kind`/`payload` mirror Claude Code's SDK message stream (see stream-translate).
export type CcEvent = E2ERouting & {
  type: "cc_event";
  sessionId: string;
  kind: string;
  payload: Record<string, unknown>;
};
export type CodexControlKind =
  | "command_execution"
  | "file_change"
  | "user_input"
  | "permissions"
  | "mcp_elicitation";
export type CodexControlEnvelopeV1 = {
  version: 1;
  method:
    | "item/commandExecution/requestApproval"
    | "item/fileChange/requestApproval"
    | "item/tool/requestUserInput"
    | "item/permissions/requestApproval"
    | "mcpServer/elicitation/request";
  kind: CodexControlKind;
  requestId: string | number;
  threadId?: string;
  turnId?: string | null;
  itemId?: string;
  params: Record<string, unknown>;
};
export type CodexRouteEvidence = {
  runtimeKind: "desktop" | "managed";
  runtimeId: string;
  executionLeaseId: string;
  connectionEpoch?: number;
};
// Claude Code or Codex is asking the user to choose. Codex requests carry a
// versioned `input.codexControl` envelope and must be answered exactly once.
export type CcControlRequest = E2ERouting & {
  type: "cc_control_request";
  sessionId: string;
  controlRequestId: string;
  toolName: string;
  input: unknown;
  routeEvidence?: CodexRouteEvidence;
};
export type CcControlCancel = E2ERouting & {
  type: "cc_control_cancel";
  sessionId: string;
  controlRequestId: string;
  intent: "cc_control_cancel";
};

// Cloud -> Bridge
export type CcGetTranscript = E2ERouting & {
  type: "cc_get_transcript";
  requestId: string;
  sessionId: string;
  parentSessionId?: string;
  /** Required only when subagentLaneV2 is negotiated. */
  ownership?: OwnershipFence;
  /** Exact local parent binding; sessionId remains E2E context only. */
  parentHandle?: string;
  tailTurns?: number;
  /** Optional hydrated JSON byte budget; one entry is indivisible. */
  maxBytes?: number;
  preferTail?: boolean;
  tail?: number;
  fromIndex?: number;
  limit?: number;
  /** The phone renders async-answer quotes; include entry.questionReplies. */
  questionReplies?: boolean;
  historyFormat?: 1;
  expectedSourceEpoch?: string;
};
export type CCGetSubagentTranscript = CCSubagentRequestRouting & {
  type: "cc_get_subagent_transcript";
  toolUseId: string;
  knownResetEpoch?: number;
  knownGeneration?: string;
  fromIndex?: number;
};
export type CCGetSubagentFilePreview = CCSubagentRequestRouting & {
  type: "cc_get_subagent_file_preview";
  toolUseId: string;
  resetEpoch: number;
  generation: string;
  absoluteIndex: number;
  entryIdentity: string;
  pathOrdinal: number;
};
export type CcListDir = {
  type: "cc_list_dir";
  requestId: string;
  path?: string; // empty/omitted = home (~)
};
export type CcReadFile = {
  type: "cc_read_file";
  requestId: string;
  path: string;
  cwd?: string;
  maxBytes?: number;
};
export type CcFileStreamStart = E2ERouting & {
  type: "cc_file_stream_start";
  requestId: string;
  sessionId: string;
  path: string;
  cwd?: string;
  sourceFingerprint: string;
  maxBytes?: number;
};
export type CcFileStreamAck = {
  type: "cc_file_stream_ack";
  requestId: string;
  sequence: number;
};
export type CcFileStreamCancel = {
  type: "cc_file_stream_cancel";
  requestId: string;
};
export type CcListSkills = {
  type: "cc_list_skills";
  requestId: string;
  cwd?: string; // active session's project, for project-scoped skills/commands
};
export type CcRefreshSessions = {
  type: "cc_refresh_sessions";
  requestId: string;
  /** Codex only; sent by Cloud only to bridges advertising codexSidebarWindow. */
  codexWindow?: { pages?: number; includeIds?: string[] };
};
export type SessionRenameError =
  | "invalid_title"
  | "bridge_offline"
  | "session_not_found"
  | "native_write_failed"
  | "native_timeout"
  | "revision_conflict";
type SessionRenameRequestBase = {
  requestId: string;
  sessionId: string;
  /** Plaintext when E2E is disabled; an Envelope object when it is enabled. */
  title: unknown;
  expectedTitleRevision?: string;
};
export type CcSessionRename = SessionRenameRequestBase & {
  type: "cc_session_rename";
};
export type CodexSessionRename = SessionRenameRequestBase & {
  type: "codex_session_rename";
};
type SessionRenameResultBase = {
  requestId: string;
  sessionId: string;
  ok: boolean;
  projectionRequestId?: string;
  nativeCommitted?: boolean;
  title?: unknown;
  nameSource?: "custom-title" | "app-title";
  titleRevision?: string;
  titleUpdatedAt?: string;
  error?: SessionRenameError;
};
export type CcSessionRenameResult = SessionRenameResultBase & {
  type: "cc_session_rename_result";
};
export type CodexSessionRenameResult = SessionRenameResultBase & {
  type: "codex_session_rename_result";
};
export type CodexSessionMutationAction =
  "archive" | "unarchive" | "pin" | "unpin";
export type CodexSessionMutation = {
  type: "codex_session_mutation";
  requestId: string;
  sessionId: string;
  action: CodexSessionMutationAction;
};
export type CodexSessionMutationResult = {
  type: "codex_session_mutation_result";
  requestId: string;
  sessionId: string;
  action: CodexSessionMutationAction;
  ok: boolean;
  projectionRequestId?: string;
  nativeCommitted?: boolean;
  error?: string;
};
export type HeartbeatAck = {
  type: "heartbeat_ack";
  /** Global maintenance gate. Business frames stay queued locally until the
   * server reports that protected delivery is available again. */
  e2eProtectedDeliveryPaused?: boolean;
};

// --- v2 remote-control: legacy wire names for Codex adapter sessions. ---
// Claude Code phone sends are Mac-PTY-only: cc_term_start + cc_term_input.
export type CcAttach = E2ERouting & {
  type: "cc_attach";
  sessionId: string;
  cwd: string;
  previousSessionId?: string;
  /** Phone-selected approval mode; forwarded to the Codex adapter. */
  approvalMode?: string;
  /** Phone-selected reasoning effort; forwarded to the Codex adapter. */
  effort?: string;
  /** Phone-selected model for new sessions; forwarded to the Codex adapter as
   *  pendingModel so the first turn/start includes TurnStartParams.model. */
  model?: string;
};
export type CcInterrupt = E2ERouting & {
  type: "cc_interrupt";
  sessionId: string;
  expectedTurnId?: string;
  requestId: string;
};
export type DispatchAdmission = {
  operationId?: string;
  dispatchId?: string;
  dispatchAdmittedSeq?: number;
  queueTicket?: string | null;
  idleOnly?: boolean;
  admissionPrecondition?: BridgeAdmissionPrecondition;
};

export type DispatchReceiptPayload = Partial<RawBridgeDeliveryAck> & {
  ok: boolean;
  dispatchAdmittedSeq?: number;
  error?: string;
} & ({ requestId: string } | { intentId: string });

export type DispatchReceiptEvent = CcEvent & {
  kind: "send_receipt" | "create_turn_receipt";
  payload: DispatchReceiptPayload;
};

export type CcSend = E2ERouting & DispatchAdmission & {
  type: "cc_send";
  sessionId: string;
  requestId: string;
  intentId?: string;
  content: string;
  /** Optional resume bootstrap. When no runner is live, the Bridge atomically
   * attaches this session before dispatching the same authenticated send. */
  cwd?: string;
};
/** Atomic creation command. `provisionalSessionId` is unique per intent, so
 * concurrent new-thread requests never share the legacy global "new" slot. */
export type CcCreateTurn = E2ERouting & DispatchAdmission & {
  type: "cc_create_turn";
  provisionalSessionId: string;
  intentId: string;
  cwd: string;
  content: string;
  /** Encrypted atomic-create bootstrap: the phone originates a provisional CEK
   * without exposing its first prompt to the cloud. The CEK is X25519-wrapped
   * to this exact bridge and re-keyed after Codex assigns the canonical id. */
  e2eBootstrapVersion?: 1;
  keyEpoch?: number;
  wrappedCek?: string;
  preferredMachineId?: string;
  previousSessionId?: string;
  approvalMode?: string;
  effort?: string;
  model?: string;
};
export type CcAnswer = E2ERouting & {
  type: "cc_answer";
  sessionId: string;
  controlRequestId: string;
  updatedInput: unknown;
  responseId?: string;
  routeEvidence?: Partial<CodexRouteEvidence>;
};
export type CcDeny = E2ERouting & {
  type: "cc_deny";
  sessionId: string;
  controlRequestId: string;
  message: string;
  responseId?: string;
  routeEvidence?: Partial<CodexRouteEvidence>;
};
// Phone asks the engine to switch model for one live session (official /model semantics).
export type CcSetModel = E2ERouting & {
  type: "cc_set_model";
  sessionId: string;
  model: string;
  effort?: string; // official Sol: low…ultra
  serviceTier?: string; // official Fast: default | priority
};
export type CcDetach = E2ERouting & {
  type: "cc_detach";
  sessionId: string;
  intent: "cc_detach";
};

// --- terminal mirror (bridge ⇄ cloud) ---
// bridge → cloud
export type CcTermHello = E2ERouting & {
  type: "cc_term_hello";
  termId: string;
  cwd: string;
  title: string;
  cols: number;
  rows: number;
  sessionId?: string;
};
export type CcTermOutput = E2ERouting & {
  type: "cc_term_output";
  termId: string;
  sessionId: string;
  data: string;
}; // base64
export type CcTermBye = { type: "cc_term_bye"; termId: string };
export type CcTermPromptOption = {
  index: number;
  label: string;
  selected: boolean;
};
export type CcTermPrompt = E2ERouting & {
  type: "cc_term_prompt";
  termId: string;
  sessionId: string;
  promptId: string;
  kind: "permission" | "select";
  title: string;
  detail?: string;
  options: CcTermPromptOption[];
  multiSelect: false;
};
export type CcTermPromptGone = {
  type: "cc_term_prompt_gone";
  termId: string;
  promptId: string;
};
// cloud → bridge
export type CcTermInput = E2ERouting & {
  type: "cc_term_input";
  termId: string;
  sessionId: string;
  data: string;
  // Optional: when the cloud tags a send with a requestId, the bridge answers
  // with a send_receipt cc_event once the input is injected into the pty
  // (0.13.0+). sessionId is cloud-supplied so BOTH the hub and single-mirror
  // paths can echo the receipt without knowing the session locally.
  requestId?: string;
};
export type CcTermStart = E2ERouting & {
  type: "cc_term_start";
  termId: string;
  sessionId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  announceAsNew?: boolean;
  /** Phone-selected permission mode for new sessions; forwarded as --permission-mode. */
  permissionMode?: string;
  /** Phone-selected effort level for new sessions; forwarded as --effort. */
  effort?: string;
  /** Phone-selected model for new sessions; forwarded as --model. */
  model?: string;
  /** Phone-originated CEK bootstrap for a genuinely new terminal session. */
  e2eBootstrapVersion?: 1;
  keyEpoch?: number;
  wrappedCek?: string;
  preferredMachineId?: string;
};
export type CcTermResize = E2ERouting & {
  type: "cc_term_resize";
  termId: string;
  sessionId: string;
  cols: number;
  rows: number;
  intent: "cc_term_resize";
};
export type CcTermRefresh = E2ERouting & {
  type: "cc_term_refresh";
  termId: string;
  sessionId: string;
  intent: "cc_term_refresh";
};
export type CcTermStop = E2ERouting & {
  type: "cc_term_stop";
  termId: string;
  sessionId: string;
  intent: "cc_term_stop";
};
export type CcTermPromptAnswer = E2ERouting & {
  responseId?: string;
  type: "cc_term_prompt_answer";
  termId: string;
  sessionId: string;
  promptId: string;
  optionIndex?: number;
  answer?: unknown;
  answers?: unknown;
};

export type CcAskUserAnswer = E2ERouting & {
  type: "cc_ask_user_answer";
  termId: string;
  sessionId: string;
  promptId: string;
  answers: unknown;
};

export type CodexQueueEdit = E2ERouting & {
  type: "codex_queue_edit";
  sessionId: string;
  itemId: string;
  content: string;
};
export type CodexQueueClose = E2ERouting & {
  type: "codex_queue_close";
  sessionId: string;
  intent: "codex_queue_close";
};
export type CodexQueueDelete = E2ERouting & {
  type: "codex_queue_delete";
  sessionId: string;
  itemId: string;
  intent: "codex_queue_delete";
};
export type CodexQueueSteer = E2ERouting & {
  type: "codex_queue_steer";
  sessionId: string;
  itemId: string;
  intent: "codex_queue_steer";
};
export type CodexSteerLive = E2ERouting & {
  type: "codex_steer_live";
  sessionId: string;
  content: string;
  requestId?: string;
};

export type BridgeOutbound =
  | CcHello
  | CcSnapshot
  | CcTranscriptResult
  | CcTranscriptAck
  | CCSubagentTranscriptResult
  | CCSubagentFilePreviewResult
  | CCSubagentChanged
  | CCOwnershipFenceChanged
  | CcDirResult
  | CcFileResult
  | CcFileStreamBegin
  | CcFileStreamChunk
  | CcFileStreamEnd
  | CcFileStreamError
  | CcSkillsResult
  | CcUsageResult
  | CcModelInfoResult
  | CcSessionRenameResult
  | CodexSessionRenameResult
  | CodexSessionMutationResult
  | CodexPatchActionResultFrame
  | CcEvent
  | CcControlRequest
  | CcControlCancel
  | CcTermHello
  | CcTermOutput
  | CcTermBye
  | CcTermPrompt
  | CcTermPromptGone
  | BridgeUpdateStatusFrame
  | Heartbeat;
export type BridgeInbound =
  | CcGetTranscript
  | CCGetSubagentTranscript
  | CCGetSubagentFilePreview
  | CcListDir
  | CcReadFile
  | CcFileStreamStart
  | CcFileStreamAck
  | CcFileStreamCancel
  | CcListSkills
  | CcGetUsage
  | CcGetModelInfo
  | CodexPatchActionFrame
  | CcRefreshSessions
  | CcSessionRename
  | CodexSessionRename
  | CodexSessionMutation
  | CcAttach
  | CcSend
  | CcInterrupt
  | CcCreateTurn
  | CcAnswer
  | CcDeny
  | ({ type: "codex_settings_request" } & import("./engine/codex-session-settings.js").CodexSettingsRequest)
  | ({ type: "codex_goal_request" } & import("./engine/codex-thread-goal.js").CodexGoalRequest)
  | CcSetModel
  | CcInterrupt
  | CcDetach
  | CodexQueueEdit
  | CodexQueueClose
  | CodexQueueDelete
  | CodexQueueSteer
  | CodexSteerLive
  | CcTermStart
  | CcTermInput
  | CcTermResize
  | CcTermRefresh
  | CcTermStop
  | CcTermPromptAnswer
  | CcAskUserAnswer
  | HeartbeatAck;

// Cursor uses a separate wire family and route. These types intentionally do
// not join BridgeInbound/BridgeOutbound above: that would make it too easy for
// Cursor traffic to enter Claude/Codex queue, desktop, or sidebar handlers.
export type CursorSessionProjection = {
  sessionId: string;
  sourceDeviceId: string;
  cwd?: string;
  title?: string;
  summary?: string;
  status: "running" | "pending" | "idle";
  updatedAt?: string;
  createdAt?: string;
  capabilityRevision: string;
  controllable: boolean;
  e2eKeyRevision?: number;
};

export type CursorHello = {
  type: "cursor_hello";
  engine: "cursor";
  host: string;
  version: string;
  bridgeId: string;
  accountDeviceId: string;
  agentName?: string;
  agentVersion?: string;
  authState: "authenticated" | "login_required" | "unknown";
  capabilityRevision: string;
  e2eBridgeEpoch: string;
  capabilities: {
    acp: CursorCapabilitySnapshot;
    protectedFrames: readonly string[];
    sourceDeviceBinding: true;
    codexQueue: false;
    codexDesktop: false;
  };
};

export type CursorSnapshot = E2ERouting & {
  type: "cursor_snapshot";
  sessions: CursorSessionProjection[];
  requestId?: string;
  catalogHealth: "ready" | "degraded";
};

export type CursorEvent = E2ERouting & {
  type: "cursor_event";
  sessionId: string;
  sourceDeviceId: string;
  kind: string;
  payload: unknown;
  requestId?: string;
  responseId?: string;
  intentId?: string;
  deliveryState?: "acceptedByACP" | "completed" | "failedBeforeHandoff" | "unknown";
  controlKind?: "permission" | "question" | "plan";
  capabilityRevision?: string;
  expiresAt?: string;
};

export type CursorFileResult = E2ERouting & {
  type: "cursor_file_result";
  requestId: string;
  sessionId: string;
  sourceDeviceId: string;
  preview: FilePreview;
};

export type CursorBridgeOutbound =
  | CursorHello
  | CursorSnapshot
  | CursorEvent
  | CursorFileResult
  | (E2ERouting & {
      type: "cursor_scm_result" | "cursor_config_result" | "cursor_close_result";
      requestId: string;
      sessionId: string;
      sourceDeviceId: string;
      result: unknown;
    })
  | (E2ERouting & {
      type: "cursor_file_stream_chunk";
      requestId: string;
      sessionId: string;
      sourceDeviceId: string;
      sequence: number;
      contentBase64: string;
    })
  | (E2ERouting & {
      type: "cursor_file_stream_begin";
      requestId: string;
      sessionId: string;
      sourceDeviceId: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    })
  | (E2ERouting & {
      type: "cursor_file_stream_end";
      requestId: string;
      sessionId: string;
      sourceDeviceId: string;
      bytesSent: number;
    })
  | (E2ERouting & {
      type: "cursor_file_stream_error";
      requestId: string;
      sessionId: string;
      sourceDeviceId: string;
      error: string;
    });

type CursorExistingSessionRoute = E2ERouting & {
  sessionId: string;
  sourceDeviceId: string;
};

export type CursorBridgeInbound =
  | (E2ERouting & {
      type: "cursor_create_turn";
      provisionalSessionId: string;
      preferredMachineId: string;
      intentId: string;
      capabilityRevision: string;
      cwd: string;
      content: string;
      e2eBootstrapVersion?: 1;
      keyEpoch?: number;
      wrappedCek?: string;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_send";
      requestId?: string;
      intentId: string;
      capabilityRevision: string;
      content: string;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_cancel";
      requestId: string;
      intent: "cursor_cancel";
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_control_response";
      requestId: string;
      responseId: string;
      capabilityRevision: string;
      result: unknown;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_get_file";
      requestId: string;
      path: string;
      maxBytes?: number;
      metadataOnly?: boolean;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_file_stream_start";
      requestId: string;
      path: string;
      sourceFingerprint: string;
      maxBytes?: number;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_close";
      requestId: string;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_load_history";
      requestId: string;
      historyBefore?: { inode: string; offset: number } | { kind: "native-v1"; sequence: number; eventId: string; digest: string };
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_set_config";
      requestId: string;
      capabilityRevision: string;
      configId: string;
      value: unknown;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_scm_request";
      requestId: string;
      operation: "review" | "status" | "diff" | "pull_request" | "merge";
      input?: unknown;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_file_stream_ack";
      requestId: string;
      sequence: number;
    })
  | (CursorExistingSessionRoute & {
      type: "cursor_file_stream_cancel";
      requestId: string;
    })
  | { type: "cursor_refresh_sessions"; requestId?: string };
