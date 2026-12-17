// Per-session engine adapter. One instance per SessionRunner. Captures everything
// engine-specific: how to spawn the child, an optional async handshake before the
// first turn, how to encode stdin actions, and how to translate one parsed stdout
// JSON object into zero-or-more TranslatedFrame the cloud/phone understand.

import type { TranslatedFrame } from "../stream-translate.js";

/** Local proof carried only by an adapter that matched its outstanding RPC. */
export const nativeWriteCorrelation = Symbol("nativeWriteCorrelation");

/** Stdin writer the adapter uses during handshake / encoding. */
export type AdapterIO = {
  validateCreateCwd?: () => boolean;
  /** Write one already-newline-terminated line to the child's stdin. */
  write: (line: string) => void;
  /** Buffered transports must bypass handshake buffering for queued turns. */
  writeQueued?: (line: string) => QueuedWriteOutcome;
};

export type QueuedWriteOutcome = "sent" | "failed_unsent" | "uncertain";

type StdioWriter = Pick<AdapterIO, "write"> & Partial<Pick<import("node:stream").Writable,
  "destroyed" | "writableEnded" | "writableFinished" | "writable" | "closed" | "errored">>;

export function canWriteStdio(writer: StdioWriter) {
  return !writer.destroyed && !writer.writableEnded && !writer.writableFinished &&
    !writer.closed && !writer.errored && writer.writable !== false;
}

/** Node returns false for both backpressure and a closed stream. Check
 * liveness before handoff and never retry a write that raced shutdown. */
export function writeQueuedStdio(writer: StdioWriter, line: string): QueuedWriteOutcome {
  if (!canWriteStdio(writer)) return "failed_unsent";
  try {
    writer.write(line);
    return canWriteStdio(writer) ? "sent" : "uncertain";
  } catch (error) {
    const evidence = error as { written?: boolean; uncertain?: boolean; outcome?: string } | null;
    return !canWriteStdio(writer) || evidence?.written || evidence?.uncertain || evidence?.outcome === "uncertain"
      ? "uncertain" : "failed_unsent";
  }
}

export function queuedWriteOutcome(writer: AdapterIO, line: string): QueuedWriteOutcome {
  if (!writer.writeQueued) return writeQueuedStdio(writer, line);
  try { return writer.writeQueued(line); }
  catch { return "uncertain"; }
}

export function writeQueuedLine(line: string, writer: AdapterIO,
  settle?: (line: string, outcome: QueuedWriteOutcome) => void): boolean {
  const outcome = queuedWriteOutcome(writer, line);
  settle?.(line, outcome);
  return outcome === "sent";
}

export type EngineReadyState = {
  sessionId: string;
  capabilities: unknown;
};

export type EngineAdapter = {
  /** Substrings the engine's terminal TUI prints while a turn is running (e.g.
   * "esc to interrupt"). The pty turn-activity probe substring-matches these
   * (case-insensitively) against raw terminal output to detect running turns.
   * If the CLI ever changes its strings the probe simply never arms — silent
   * no-op, no false positives. */
  runningMarkers: string[];
  /** Spawn command + args. `resumeSessionId` continues an existing session.
   * `ctx` is optional engine context. `ctx.mcpConfigPath` (claude only) is the
   * per-session device-tool MCP config file to load via `--mcp-config`. Codex
   * ignores it (its MCP config lives in the shared `~/.codex/config.toml` the
   * app-server already reads). Optional so codex-adapter and existing
   * callers/tests compile unchanged. The optional `env` in the return value is
   * the child's provider-launch environment (claude: the session's inherited
   * Kimi / CC-Switch / official routing) — resolved ONCE here so argv and env
   * can never come from two different resolutions; the spawn site merges it. */
  command(
    resumeSessionId?: string,
    ctx?: { cwd?: string; mcpConfigPath?: string },
  ): { bin: string; args: string[]; env?: Record<string, string> };
  /** Run any pre-turn handshake (Claude: noop. Codex: initialize + thread setup).
   * Called once, right after the child's stdout starts flowing. */
  start(io: AdapterIO, resumeSessionId?: string): void;
  /** Optional: the spawned child is a fresh runtime rather than a warm daemon,
   * so its first thread may wait for MCP startup. Codex widens its new-session
   * ready budget; other engines ignore it. */
  noteColdStart?(): void;
  /** Release observers owned by this runtime, without changing its login. */
  dispose?(): void;
  /** Read-only probe before a non-replayable admission is consumed. */
  canWriteNow?(content: string, preparedRequestId?: string): boolean;
  /** Guarded creates await thread adoption without buffering the user turn. */
  waitForCreatedThread?(): Promise<boolean>;
  discardUnwrittenTurn?(requestId?: string): void;
  /** Encode a user turn → one stdin line. `requestId` (the phone send's wire
   * id, when present) lets the adapter emit a `send_receipt` event once the
   * engine ACKs/queues/fails the turn — the delivery proof that must drive the
   * phone's "已发送" state. Claude ignores it (the PTY path has its own ack
   * semantics). */
  encodeUserTurn(content: string, requestId?: string, immediateOnly?: boolean, correlation?: symbol): string;
  /** Optional: resolve remote media referenced by `content` (download trusted
   * image URLs into an in-memory data-URL cache) BEFORE encodeUserTurn is
   * called. Codex implements this (its app-server rejects remote image URLs);
   * Claude leaves it undefined. Must never reject. */
  prefetchTurnMedia?(content: string): Promise<void>;
  /** Encode an option-menu allow → one stdin line. */
  encodeAnswer(
    controlRequestId: string,
    updatedInput: unknown,
    responseId?: string,
  ): string;
  /** Encode an option-menu deny → one stdin line. */
  encodeDeny(
    controlRequestId: string,
    message: string,
    responseId?: string,
  ): string;
  /** Managed app-server has no response-to-response ACK; a successful stdin
   * write is the bridge receipt. Desktop emits its receipt after follower IPC. */
  controlResponseAck?: "stdin_write";
  /** Asynchronous steering must wait for the upstream RPC, not stdin delivery. */
  expectsControlReceipt?(controlRequestId: string): boolean;
  controlResponseWriteFailed?(controlRequestId: string, responseId?: string): void;
  /** Encode a model switch → one stdin line, or null if unsupported.
   * Claude: control_request set_model. Codex: records model+effort for the
   * next turn/start and emits an optimistic model_info event. */
  encodeSetModel?(
    model: string,
    effort?: string,
    serviceTier?: string,
  ): string | null;
  /** Translate one parsed stdout JSON object → frames (may advance internal state,
   * e.g. capturing the real session/thread id and finishing the handshake). */
  translate(parsed: unknown, io: AdapterIO): TranslatedFrame[];
  /** Optional adapter-originated frames, used by Codex queue state changes. */
  setEventSink?(sink: (frame: TranslatedFrame) => void): void;
  /** Optional managed-agent readiness. Line-oriented Claude/Codex adapters do
   * not implement this; ACP runtimes use it to expose the stable session id and
   * negotiated capabilities before cloud routing begins. */
  ready?(): Promise<EngineReadyState>;
  /** Optional managed-agent cancellation. It is deliberately separate from
   * Codex's local queue/steer controls. */
  cancel?(): void;
  cancelExpectedTurn?(expectedTurnId: string): boolean;
  /** Codex's asynchronous owned-command Stop must retain the exact execution
   * lease and network/child lifetime, not just the adapter's active turn. */
  setOwnedStopFence?(isCurrent: (threadId: string) => boolean): void;
  /** Optional once-only response path for managed agent requests. */
  respondRequest?(
    requestId: string,
    result: unknown,
    responseId: string,
  ): boolean;
  /** Optional Codex running-turn queue controls. */
  editQueuedTurn?(itemId: string, text: string): boolean;
  deleteQueuedTurn?(itemId: string): boolean;
  closeQueue?(): boolean;
  steerQueuedTurn?(itemId: string): string;
  /** Settle only the exact queued wire returned by steerQueuedTurn. */
  queuedTurnWriteResult?(line: string, outcome: QueuedWriteOutcome): void;
  steerLiveTurn?(content: string, requestId?: string): string;
  /** Replay only the current runtime-owned goal value; no reads or writes. */
  replayGoal?(): TranslatedFrame[];
  /** Optional Codex thread goal write, executed only by the owning app-server. */
  goalCommand?(
    action: import("./codex-thread-goal.js").CodexGoalAction,
    intent: import("./codex-thread-goal.js").CodexGoalIntent,
  ): import("./codex-thread-goal.js").CodexGoalCommand;
};

/** Factory signature — a fresh stateful adapter per session.
 * `approvalMode` is forwarded to the Codex adapter so
 * `codexThreadPolicy(approvalMode)` is applied at thread start.
 * `effort` seeds the adapter's pendingEffort so the first turn/start
 * carries the phone-selected reasoning effort.
 * `model` seeds the Codex adapter's pendingModel so the first turn/start
 * includes TurnStartParams.model (new-session path only).
 * Claude ignores all three args (Claude CLI flags are set at spawn time). */
export type EngineAdapterFactory = (
  approvalMode?: string,
  effort?: string,
  model?: string,
  /** Existing session id to resume; undefined for a brand-new session. Lets a
   * desktop-aware codex factory pick the desktop passthrough adapter for
   * existing threads. New sessions, including create-turn, stay on the
   * spawned app-server so they emit `system_init` and a real conversationId. */
  resumeSessionId?: string,
  /** Stable route/lease key for a provisional atomic create. */
  routeSessionId?: string,
  /** Kept for call-site compatibility. New sessions ignore this and stay managed. */
  preferDesktopForNew?: boolean,
  serviceTier?: string,
) => EngineAdapter;
