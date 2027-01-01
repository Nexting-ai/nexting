/** Local presentation metadata, kept separately from lazily loaded tool arguments. */
export type CodexExecution = { kind: "wrapper" } | { kind: "command"; startedAt?: number };

export type CodexSubagent = { kind: "started" | "completed" | "interrupted"; name: string };

export type LocalTranscriptEngine = "cc" | "codex" | "cursor" | "grok";

// Cursor pages use a file offset or a verified native prefix, never a message index.
export type CursorHistoryBoundary = { inode: string; offset: number };

export type ClaudeTurn = {
  /** The CLI watch changed state without providing a conversation timestamp. */
  statusOnly?: boolean;
  sessionId: string;
  state: "running" | "waiting" | "interrupted" | "idle" | "failed" | "unknown";
  startedAt: number | null;
  updatedAt: number;
};

export type LocalTranscriptFileChange = {
  path: string;
  kind?: { type?: string; move_path?: string | null } | string;
};

type AnswerPair = { question: string; answer: string };

/** Never replace literal user text with a partial or mismatched answer list. */
export function matchesQuestionReplies(text: string | undefined, replies: unknown): replies is AnswerPair[] {
  return Array.isArray(replies) && replies.length > 0 &&
    replies.every(r => typeof r?.question === "string" && typeof r.answer === "string") &&
    replies.map(r => r.answer).join("\n\n") === text;
}

export type CodexDisplay = {
  /** Unanswered native questions. Showing them never blocks or changes the turn. */
  questions?: import("./codex-question").CodexQuestionBatch;
  status?: "running" | "completed" | "interrupted" | "failed";
  applied?: import("./codex-control").CodexSelection & {
    revision: number;
    fullAccess: boolean;
    profile?: import("./codex-control").CodexProfile;
    reviewer?: "user" | "auto_review";
  };
  /** A turn context is historical until an owner independently confirms this ID. */
  context?: import("./codex-control").CodexActive;
};

export type LocalTranscriptEntry = {
  codexWork?: { start: number; ms: number; answerStartedAt?: number };
  kind: string;
  detailDigest?: string;
  uuid?: string;
  text?: string;
  timestamp?: string | number | null;
  subtype?: string;
  name?: string;
  inputJson?: string;
  /** Public Codex action categories only. Shell commands stay in lazy details. */
  questionReplies?: AnswerPair[];
  questionText?: string;
  /** Text Codex sent to the user while its turn continued. */
  messageText?: string;
  codexSubagent?: CodexSubagent;
  codexExecution?: CodexExecution;
  commandActions?: { type: string }[];
  toolUseId?: string;
  isError?: boolean;
  isApiErrorMessage?: boolean;
  hiddenOnOfficialWindow?: boolean;
  fileChanges?: LocalTranscriptFileChange[];
  fileChangeStatus?: string;
};

export type LocalTranscriptResult = {
  found: boolean;
  /** Local file stat & epoch are unchanged at afterIndex === total; entries is empty. */
  unchanged?: true;
  /** Epoch matched and only newly appended tail entries starting at startIndex are returned. */
  incremental?: true;
  /** Not found because the open Claude window has not had its first message. */
  awaitingFirstMessage?: true;
  preview?: boolean;
  codexDisplay?: CodexDisplay;
  epoch?: string;
  engine: LocalTranscriptEngine | null;
  sessionId: string;
  title: string | null;
  cwd: string | null;
  updatedAt: number | null;
  entries: LocalTranscriptEntry[];
  startIndex: number;
  total: number;
  hasEarlier: boolean;
  before?: CursorHistoryBoundary;
};
