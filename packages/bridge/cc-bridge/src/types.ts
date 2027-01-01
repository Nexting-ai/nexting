// Shared data model — mirrors LoopWeave's SessionInfo, trimmed to read-only v1.

export type SessionStatus = "running" | "pending" | "idle";

/** Where the session list-row title came from.
 *  Defined here (not transcript.ts) to avoid a circular import — transcript.ts
 *  imports types.ts, so TitleSource must live here.
 *  "app-title" / "preview" are codex-only (thread/list name → app-title;
 *  thread/list preview → preview; session_index thread_name → degraded
 *  app-title fallback). */
export type TitleSource =
  | "custom-title"
  | "recap"
  | "ai-title"
  | "command"
  | "user-text"
  | "app-title"
  | "preview";

/** Who created a codex session (rollout session_meta.payload.originator). */
export type SessionOrigin = "desktop" | "cli" | "bridge" | "vscode";

export type SessionSource = "claude_code" | "codex";

export type Engine = "claude" | "codex";

export type RecentMessage = {
  role: string;
  text: string;
  timestamp: string | null;
};

/** A single discovered session — the unit the phone sees in the list. */
export type SessionInfo = {
  sessionId: string;
  /** CEK epoch used for protected fields in this exact session row. */
  e2eKeyRevision?: number;
  projectPath: string; // encoded cwd (the on-disk directory name)
  cwd: string; // real working directory
  status: SessionStatus;
  source: SessionSource;
  title: string | null;
  summary: string | null;
  lastActiveAt: string | null; // ISO — JSONL mtime
  firstMessageAt: string | null;
  lastAgentMessageAt: string | null;
  recentMessages: RecentMessage[];
  totalMessages: number;
  /** True when the bridge's local shell owns this session's process → the phone
   * can share live control of it (compose), not just read it. */
  controllable?: boolean;
  /** Explicit route restriction; readable history remains available. */
  controlDisabledReason?: "external_session_unavailable" | "codex_desktop_control_disabled_for_selfhost" | "cc_session_active_elsewhere";
  /** Where the title came from; undefined/null = old bridge or no title →
   * client should treat it conservatively (as "user-text"). */
  nameSource?: TitleSource | null;
  /** Opaque native title observation identity. It changes only when the
   * resolved native title changes and is safe to include in E2E list wakes. */
  titleRevision?: string | null;
  /** Native observation time used to reject stale projection merges. */
  titleUpdatedAt?: string | null;
  // --- codex-only status-transparency fields.
  // The claude engine leaves all three undefined — zero behavior change.
  /** originator mapping; null = unknown originator. */
  origin?: SessionOrigin | null;
  /** "desktop-app" when the Codex desktop app currently holds this session's
   * rollout open (lsof-verified); null/undefined otherwise. */
  openIn?: "desktop-app" | null;
  /** True when this thread is a desktop-app sidebar "对话" (projectless chat,
   * from ~/.codex/.codex-global-state.json projectless-thread-ids). */
  appChat?: boolean;
  /** True when the Codex desktop sidebar has this thread pinned. */
  pinned?: boolean;
  /** Zero-based position in Desktop's pinned-thread array. */
  pinnedPosition?: number | null;
  /** Canonical Desktop local-project identity for this thread. */
  projectId?: string | null;
  /** Canonical Desktop project root (an ancestor of cwd). */
  projectRoot?: string | null;
  /** Zero-based position in Desktop's pinned-project array. */
  projectPosition?: number | null;
  /** True when the Codex desktop sidebar has this thread's project folder pinned. */
  projectPinned?: boolean;
  /** Official Codex sidebar ordering timestamp (ISO, sourced from recencyAt). */
  recencyAt?: string | null;
  /** Official Codex desktop notification state. */
  hasUnreadTurn?: boolean;
  /** Official Codex runtime attention flags. */
  activeFlags?: string[];
  /** Git branch shown by the Codex desktop sidebar, when available. */
  gitBranch?: string | null;
  /** True when Codex has moved this thread to its archived list. */
  archived?: boolean;
};

/** One transcript entry, kind-tagged for the read-only viewer. */
export type TranscriptKind =
  | "user_text"
  | "assistant_text"
  | "thinking"
  | "reasoning_summary"
  | "tool_use"
  | "tool_result"
  | "task_result"
  | "task_snapshot"
  | "file_change"
  | "system"
  | "image";

export type CommandAction =
  | { type: "read"; command: string; name: string; path: string }
  | { type: "listFiles"; command: string; path: string | null }
  | {
      type: "search";
      command: string;
      query: string | null;
      path: string | null;
    }
  | { type: "unknown"; command: string };

export type PatchChangeKind =
  | { type: "add" }
  | { type: "delete" }
  | { type: "update"; move_path: string | null };

export type FileUpdateChange = {
  path: string;
  kind: PatchChangeKind;
  diff: string;
};

export type TranscriptMediaSource =
  "local_path" | "data_uri" | "remote_url" | "r2";

export type TranscriptMedia = {
  /** Source-confirmed image ownership, independent of shared uploaded bytes.
   * Omitted on assistant/tool/legacy images; never inferred from adjacent rows. */
  sourceRole?: "user";
  mediaId?: string;
  url?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  expiresAt?: string;
  degraded?: boolean;
  /** True when the upload bytes were AES-256-GCM sealed with the session CEK.
   * The phone/client must call openBytes before displaying/using the blob. */
  encrypted?: boolean;
  /** Session id required to derive media AAD on the receiving phone. */
  e2eSessionId?: string;
  /** A small, separately-uploaded thumbnail variant for fast inline rendering.
   * The client shows this and taps to load `url` (the full/display image). */
  thumbUrl?: string;
  thumbMediaId?: string;
  /** user_text only: the phone's attachments, stripped from the text so no
   * local path or signed URL is ever painted (cc-user-attachments.ts). */
  attachments?: TranscriptAttachment[];
  /** user_text only: the message had no words; `text` is a file-name fallback. */
  attachmentsOnly?: boolean;
  /** Bridge-internal source fields. Hydration strips these before sending to cloud/iOS. */
  source?: TranscriptMediaSource;
  localPath?: string;
  dataBase64?: string;
  sourceUrl?: string;
  /** "mention": a path that only appeared in model text (another session's
   * phone-media dir is refused; see local-image-policy.ts).
   * Absent: the engine itself produced or read the file as a tool result. */
  localPathOrigin?: "mention";
};

/** One item of a user_text `media.attachments` list: an image the phone
 * renders as a picture, or a file shown by name only. */
export type TranscriptAttachment = TranscriptMedia & {
  kind: "image" | "file";
  /** The computer no longer has this attachment's bytes (local file removed). */
  state?: "unavailable";
};

export type TranscriptEntry = {
  codexSubagent?: import("./engine/codex-observation.js").CodexSubagentActivity;
  kind: TranscriptKind;
  uuid?: string;
  isApiErrorMessage?: boolean;
  sessionId?: string;
  text?: string;
  timestamp?: string | null;
  name?: string; // tool_use: tool name
  inputJson?: string; // tool_use: serialized input
  commandActions?: CommandAction[]; // codex commandExecution: app-server parsed actions
  commandSource?: string; // codex commandExecution source, e.g. agent/userShell
  fileChanges?: FileUpdateChange[]; // codex fileChange patch summary
  fileChangeStatus?: string; // codex PatchApplyStatus, e.g. inProgress/completed
  /** Stable hash of cwd + item id + authoritative changes. Present only when
   * the bridge can validate a typed Undo/Reapply request for this card. */
  patchFingerprint?: string;
  patchAction?: "undo" | "reapply" | "unavailable";
  patchActionReason?:
    "unsupported" | "missingPatch" | "nonGitWorkspace" | "conflict";
  isError?: boolean; // tool_result
  toolUseId?: string; // tool_result/image correlation
  media?: TranscriptMedia; // image/file media metadata
  subtype?: string; // system; image: codex_generated_image
  truncatedChars?: number; // chars dropped when capped
  outputTokens?: number; // assistant_text: usage.output_tokens from the jsonl
  totalTokens?: number; // codex context_compacted: compacted context token count
  contextWindow?: number; // codex context_compacted: model context window
  replacementHistoryItems?: number; // codex context_compacted: new history item count
  compactionId?: string; // codex context_compacted: opaque compaction item id
  /** True when this turn was file-injected (`sdk-cli`) and the official
   * window will not paint it. Phone uses a black frame. */
  hiddenOnOfficialWindow?: boolean;
  /** codex user_text answering async questions: the quoted questions. Sent only
   * on opted-in history pages or the codex_question_replies patch event. */
  questionReplies?: import("./codex-user-message.js").CodexQuestionReply[];
};

/** A raw process row from `ps`. */
export type Proc = {
  pid: number;
  ppid: number;
  command: string;
};

/** One child directory in a folder-browser listing. */
export type DirEntry = {
  name: string;
  path: string; // absolute
};

/** A single directory level: its resolved path, its parent, and child dirs. */
export type DirListing = {
  path: string; // resolved absolute path that was listed
  parent: string; // path.dirname(path) — caps at "/"
  entries: DirEntry[];
  error?: string; // set (with empty entries) when the dir is unreadable
};

export type FilePreviewKind =
  "text" | "image" | "pdf" | "directory" | "binary" | "missing" | "unsupported";

export type FilePreviewFamily =
  | "text"
  | "html"
  | "markdown"
  | "image"
  | "pdf"
  | "document"
  | "audio"
  | "video"
  | "archive"
  | "ebook"
  | "model"
  | "directory"
  | "binary"
  | "missing"
  | "unsupported";

export type FilePreviewEntry = {
  name: string;
  path: string; // absolute for directories; archive-relative for ZIP entries
  kind: "file" | "directory";
  sizeBytes?: number;
  unsafe?: boolean;
};

/** Read-only preview for one local Mac path. Content is intentionally capped. */
export type FilePreview = {
  path: string; // original target requested by the phone
  resolvedPath: string; // resolved absolute local path
  name: string;
  kind: FilePreviewKind;
  family?: FilePreviewFamily;
  mimeType: string;
  sizeBytes: number;
  mtimeMs: number;
  sourceFingerprint?: string;
  lineStart?: number;
  text?: string;
  contentBase64?: string;
  truncated?: boolean;
  entries?: FilePreviewEntry[];
  error?: string;
};

/** One real skill discovered on the Mac (parsed from a SKILL.md frontmatter). */
export type SkillEntry = {
  name: string;
  description: string;
  source: "user" | "project" | "plugin";
};

/** One real custom slash command (parsed from a .md under a .claude/commands dir). */
export type CommandEntry = {
  name: string; // includes the leading slash, e.g. "/grill" or "/git:commit"
  description: string;
  scope: "user" | "project";
};

/** The bridge's answer to cc_list_skills: the user's real skills + custom commands. */
export type SkillListing = {
  skills: SkillEntry[];
  commands: CommandEntry[];
  error?: string; // set (with empty arrays) when scanning fails wholesale
};
