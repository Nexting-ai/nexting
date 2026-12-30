import type {
  AgentOscState,
  AttachMode,
  DecimalOffset,
  InterruptStrategy,
  LaunchPermissionMode,
  LaunchSessionMode,
  ManagedAgentEngine,
  PromptAttachmentInput,
  PromptAttachmentStyle,
  PtyLifecycleState,
  ReasoningEffort,
  SessionOccupancyState,
} from "./protocol.js";

/**
 * Metadata-only catalog entry broadcast from Bridge -> Cloud -> Mobile.
 * Sensitive user paths/titles (`cwd`, `title`, `label`) travel ONLY inside
 * session-bound E2E-protected `pty_sync_attached` / `pty_sync_meta` frames
 * when E2E encryption is enabled.
 */
export interface PtySyncCatalogItem {
  ptyId: string;
  /** Bound native agent sessionId when known, otherwise falls back to `ptyId`. */
  sessionId: string;
  sourceDeviceId?: string;
  engine?: string;
  cols: number;
  rows: number;
  state: PtyLifecycleState;
  controllerId: string | null;
  viewerCount: number;
  oscState?: AgentOscState;
  workspaceId?: string;
  matterId?: string;
  nativeSessionId?: string;
  nativeSessionVerified?: boolean;
}

// ── Bridge -> Cloud -> Mobile ───────────────────────────────────────────────

export interface PtySyncCatalogFrame {
  type: "pty_sync_catalog";
  items: PtySyncCatalogItem[];
}

export interface PtySyncAttachedFrame {
  type: "pty_sync_attached";
  viewerId: string;
  ptyId: string;
  sessionId: string;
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
  title?: string;
  cwd?: string;
  oscState?: AgentOscState;
}

export interface PtySyncDataFrame {
  type: "pty_sync_data";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  seq: DecimalOffset;
  offset: DecimalOffset;
  nextOffset: DecimalOffset;
  dataBase64: string;
}

export interface PtySyncResyncPaintFrame {
  type: "pty_sync_resync_paint";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  cols: number;
  rows: number;
  cutOffset: DecimalOffset;
  paintBase64: string;
  reason: "slow_consumer" | "offset_missed" | "client_requested" | "mode_change";
}

export interface PtySyncModeChangedFrame {
  type: "pty_sync_mode_changed";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  mode: AttachMode;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
  reason: "granted" | "takeover" | "downgraded" | "released";
}

export interface PtySyncResizeNoticeFrame {
  type: "pty_sync_resize_notice";
  ptyId: string;
  sessionId: string;
  cols: number;
  rows: number;
  controlEpoch: DecimalOffset;
  controllerId: string | null;
}

export interface PtySyncMetaFrame {
  type: "pty_sync_meta";
  ptyId: string;
  sessionId: string;
  title?: string;
  oscState?: AgentOscState;
  nativeSessionId?: string;
  nativeSessionVerified?: boolean;
}

export interface PtySyncExitedFrame {
  type: "pty_sync_exited";
  ptyId: string;
  sessionId: string;
  exitOffset: DecimalOffset;
  exitCode: number | null;
  signal: string | null;
}

export interface PtySyncPromptAckFrame {
  type: "pty_sync_prompt_ack";
  requestId: string;
  ptyId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
}

export interface PtySyncLaunchAckFrame {
  type: "pty_sync_launch_ack";
  requestId: string;
  ok: boolean;
  ptyId?: string;
  sessionId?: string;
  engine?: string;
  created?: boolean;
  reused?: boolean;
  attachmentStyle?: PromptAttachmentStyle;
  occupancyState?: SessionOccupancyState;
  error?: string;
}

/**
 * Metadata-only occupancy probe reply.
 * Deliberately excludes local filesystem paths and raw process command lines.
 */
export interface PtySyncProbeOccupancyAckFrame {
  type: "pty_sync_probe_occupancy_ack";
  requestId: string;
  ok: boolean;
  engine?: string;
  nativeSessionId?: string;
  state?: SessionOccupancyState;
  holderKinds?: Array<"managed_pty" | "external_cli" | "external_app">;
  holderCount?: number;
  error?: string;
}

export interface PtySyncAttachmentAckFrame {
  type: "pty_sync_attachment_ack";
  requestId: string;
  ptyId: string;
  sessionId: string;
  ok: boolean;
  attachmentId?: string;
  path?: string;
  sizeBytes?: number;
  error?: string;
}

export interface PtySyncInterruptAckFrame {
  type: "pty_sync_interrupt_ack";
  requestId: string;
  ptyId: string;
  sessionId: string;
  ok: boolean;
  strategy?: "escape" | "ctrl_c";
  settled?: boolean;
  oscState?: AgentOscState;
  error?: string;
}

export type PtySyncOutboundFrame =
  | PtySyncCatalogFrame
  | PtySyncAttachedFrame
  | PtySyncDataFrame
  | PtySyncResyncPaintFrame
  | PtySyncModeChangedFrame
  | PtySyncResizeNoticeFrame
  | PtySyncMetaFrame
  | PtySyncExitedFrame
  | PtySyncPromptAckFrame
  | PtySyncLaunchAckFrame
  | PtySyncProbeOccupancyAckFrame
  | PtySyncAttachmentAckFrame
  | PtySyncInterruptAckFrame;

// ── Mobile -> Cloud -> Bridge ───────────────────────────────────────────────

export interface PtySyncAttachFrame {
  type: "pty_sync_attach";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  /** SSE attach is always observe-only; upgrading to control uses authenticated `pty_sync_set_mode`. */
  mode?: "observe";
  historyLines?: number;
  lastOffset?: DecimalOffset;
}

export interface PtySyncDetachFrame {
  type: "pty_sync_detach";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch?: DecimalOffset;
}

export interface PtySyncSetModeFrame {
  type: "pty_sync_set_mode";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  mode: AttachMode;
  takeover?: boolean;
  cols?: number;
  rows?: number;
  intent?: string;
}

export interface PtySyncInputFrame {
  type: "pty_sync_input";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  seq: DecimalOffset;
  dataBase64: string;
}

export interface PtySyncSendPromptFrame {
  type: "pty_sync_send_prompt";
  requestId: string;
  ptyId: string;
  sessionId: string;
  text: string;
  submit?: boolean;
  bracketedPaste?: boolean | "auto";
  attachments?: PromptAttachmentInput[];
}

export interface PtySyncLaunchFrame {
  type: "pty_sync_launch";
  requestId: string;
  engine: ManagedAgentEngine;
  cwd: string;
  mode?: LaunchSessionMode;
  nativeSessionId?: string;
  model?: string;
  permissionMode?: LaunchPermissionMode;
  reasoningEffort?: ReasoningEffort;
  serviceTier?: string;
  cols?: number;
  rows?: number;
  reuseExisting?: boolean;
  intent?: string;
}

export interface PtySyncProbeOccupancyFrame {
  type: "pty_sync_probe_occupancy";
  requestId: string;
  engine: string;
  nativeSessionId: string;
}

export interface PtySyncPutAttachmentFrame {
  type: "pty_sync_put_attachment";
  requestId: string;
  ptyId: string;
  sessionId: string;
  filename?: string;
  mimeType?: string;
  dataBase64: string;
}

export interface PtySyncInterruptFrame {
  type: "pty_sync_interrupt";
  requestId: string;
  ptyId: string;
  sessionId: string;
  strategy?: InterruptStrategy;
  waitForIdleMs?: number;
  intent?: string;
}

export interface PtySyncResizeFrame {
  type: "pty_sync_resize";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  cols: number;
  rows: number;
  intent?: string;
}

export interface PtySyncCreditFrame {
  type: "pty_sync_credit";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  ackOffset: DecimalOffset;
}

export interface PtySyncResyncFrame {
  type: "pty_sync_resync";
  viewerId: string;
  ptyId: string;
  sessionId: string;
  attachEpoch: DecimalOffset;
  historyLines?: number;
  intent?: string;
}

export interface PtySyncStopFrame {
  type: "pty_sync_stop";
  requestId?: string;
  ptyId: string;
  sessionId: string;
  intent?: string;
}

export type PtySyncInboundFrame =
  | PtySyncAttachFrame
  | PtySyncDetachFrame
  | PtySyncSetModeFrame
  | PtySyncInputFrame
  | PtySyncSendPromptFrame
  | PtySyncLaunchFrame
  | PtySyncProbeOccupancyFrame
  | PtySyncPutAttachmentFrame
  | PtySyncInterruptFrame
  | PtySyncResizeFrame
  | PtySyncCreditFrame
  | PtySyncResyncFrame
  | PtySyncStopFrame;

export const PTY_SYNC_OUTBOUND_TYPES = new Set<string>([
  "pty_sync_catalog",
  "pty_sync_attached",
  "pty_sync_data",
  "pty_sync_resync_paint",
  "pty_sync_mode_changed",
  "pty_sync_resize_notice",
  "pty_sync_meta",
  "pty_sync_exited",
  "pty_sync_prompt_ack",
  "pty_sync_launch_ack",
  "pty_sync_probe_occupancy_ack",
  "pty_sync_attachment_ack",
  "pty_sync_interrupt_ack",
]);

export const PTY_SYNC_INBOUND_TYPES = new Set<string>([
  "pty_sync_attach",
  "pty_sync_detach",
  "pty_sync_set_mode",
  "pty_sync_input",
  "pty_sync_send_prompt",
  "pty_sync_launch",
  "pty_sync_probe_occupancy",
  "pty_sync_put_attachment",
  "pty_sync_interrupt",
  "pty_sync_resize",
  "pty_sync_credit",
  "pty_sync_resync",
  "pty_sync_stop",
]);

export function isPtySyncInboundType(type: unknown): type is PtySyncInboundFrame["type"] {
  return typeof type === "string" && PTY_SYNC_INBOUND_TYPES.has(type);
}

export function isPtySyncOutboundType(type: unknown): type is PtySyncOutboundFrame["type"] {
  return typeof type === "string" && PTY_SYNC_OUTBOUND_TYPES.has(type);
}
