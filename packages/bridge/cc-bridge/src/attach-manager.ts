import { createHash } from "node:crypto";
import type { DispatchAdmission } from "./protocol.js";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
// Owns adapter-attached sessions. Existing live Claude TUI sessions receive
// serialized typed input; --print is allowed only before anything was typed.

import { verifyBridgeAdmissionPrecondition7Way, type HandoffBridgeAdmissionPrecondition as BridgeAdmissionPrecondition, type BridgeLiveSessionState, type PortableDispatchAction } from "./scheduler/index.js";
import type { CodexGoalAction, CodexGoalIntent, CodexGoalResult } from "./engine/codex-thread-goal.js";
import {
  createSessionRunner,
  type SessionRunner,
  type SpawnFn,
} from "./session-runner.js";
import {
  bindNetworkExecutionFence,
  getNetworkExecutionFence,
  inheritNetworkExecutionFence,
  isNetworkExecutionCurrent,
} from "./network-execution-fence.js";
import type { TranslatedFrame } from "./stream-translate.js";
import { createRelayLease, type BusRelayIssuer } from "./bus-relay.js";
import { nativeWriteCorrelation, type EngineAdapterFactory } from "./engine/adapter.js";
import type { ObservedControlReply } from "./engine/codex-desktop-observed-controls.js";
import {
  applyCodexLiveStatusFrame,
  moveCodexLiveStatusLatch,
  replayCodexLiveStatus,
  type CodexLiveStatusLatch,
} from "./engine/codex-live-status.js";
import { CODEX_STALL_RED_CARD } from "./engine/codex-adapter.js";
import {
  CODEX_DESKTOP_MISS_RED_CARD,
  CODEX_ACCOUNT_UNVERIFIED_MESSAGE,
  CodexAppLinkUnavailableError,
  CODEX_APP_LINK_UNAVAILABLE_MESSAGE,
  CodexAccountUnverifiedError,
} from "./engine/codex-engine-select.js";
import { recordRateLimit } from "./usage-fetch.js";
import { CodexDesktopControlDisabledError, CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE } from "./engine/codex-desktop-driver.js";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import {
  commandForPid,
  isPrintRunnerCommand,
  officialTuiStatusKey,
  parseOfficialTuiScreen,
  isUntypedMiss,
  liveTuiMissMessage,
  LIVE_TUI_NO_FORK,
  shouldStopOfficialTuiWatch,
  shouldWatchOfficialTuiStatus,
  type TuiInjectMiss,
  type TuiInjectResult,
  type OfficialTuiTarget,
} from "./host-terminal-inject.js";

import type { OfficialQuestion } from "./host-terminal-question.js";
import { runOfficialTuiTask, type OfficialTuiTask, type OfficialTuiTaskResult } from "./host-terminal-task.js";
import {
  claudeInterruptReceipt,
  type ClaudeInterruptOutcome,
} from "./claude-interrupt.js";

/** Upper bound a queued Claude send waits for its pty input_ack before the
 * next queued send may type. The ready gate caps at 3.5s and the submit-safe
 * writer adds well under a second; this only stops a lost ack from wedging
 * the per-session FIFO. It never emits a receipt of its own. */
export const PTY_INPUT_RECEIPT_WAIT_MS = 30_000;

/** Ends in LIVE_TUI_NO_FORK so phones show it as a refused send under the
 * bubble's Retry (CCSendDeliveryPolicy), not as runner death. */
export const PTY_AMBIGUOUS_MESSAGE =
  `这个会话同时在这台 Mac 上的多个 Nexting 终端里运行，Nexting 无法确定该打进哪一个。请关掉多余的那个后重发。 / This session is running in more than one Nexting terminal on this Mac, so Nexting cannot tell which one to type into. Close the extra one, then resend. ${LIVE_TUI_NO_FORK}`;

/** Matches the helper's liveness interval, so the retry may ask Ghostty again. */
export const TUI_AUTOMATION_RETRY_MS = 5_000;

/** Paused/busy before any key was sent: retrying cannot duplicate input. */
export function isRetryableAutomationMiss(result: TuiInjectResult | undefined): boolean {
  return result?.status === "miss" && result.typed === false &&
    (result.reason === "automation-paused" || result.reason === "automation-busy");
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function authorizedCreateCwd(cwd?: string, root?: string): string | null {
  if (!root || !cwd || !path.isAbsolute(root) || !path.isAbsolute(cwd)) return null;
  try {
    const workspace = realpathSync(root), target = realpathSync(cwd);
    const relative = path.relative(workspace, target);
    if (target === path.parse(target).root || relative === ".." || relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative) || !statSync(target).isDirectory()) return null;
    accessSync(target, constants.R_OK | constants.X_OK);
    return target;
  } catch { return null; }
}

export type TrustedAdmissionState = BridgeLiveSessionState & {
  expectedAction: PortableDispatchAction;
  expectedPromptSha256: string;
  /** Host-local, single-use budget gate. Never read this from a wire message. */
  admitWrite: (checkBridge?: () => boolean, registerUnwritten?: (rollback: () => void) => void,
    registerCommit?: (commit: () => boolean) => void) => boolean;
  /** Trusted project root, required when creating a new native thread. */
  workspaceDir?: string;
  nativeComputerId: string;
  nativeSessionId: string;
  /** Existing durable ticket for this operation. Never enqueue the payload twice. */
  queueTicket?: string;
  dispatchAdmittedSeq: number;
  dispatchId: string;
  activeGrant?: BridgeAdmissionPrecondition["approvalGrant"];

};

export type AttachManagerDeps = {
  /** Compare and consume the attempt and its approval in one durable transaction. */
  consumeAdmission?: (claim: import("./admission-consumer.js").AdmissionClaim) => boolean | Promise<boolean>;
  getTrustedAdmissionState?: (sessionId: string, operationId: string, dispatchId: string) => TrustedAdmissionState | null;
  send: (msg: unknown) => void;
  spawn: SpawnFn;
  /** Clock for the pending-input settle window (tests). */
  now?: () => number;
  command?: string;
  /** Engine adapter factory (fresh per runner). Defaults to claude inside session-runner. */
  adapterFactory?: EngineAdapterFactory;
  /** Engine label for user-facing error copy. */
  engine?: "claude" | "codex";
  /** When false, cc_send refuses to start a runner (legacy PTY-only).
   * Claude Code and Codex both allow session inject. */
  allowRemoteAttach?: boolean;
  /** Official interactive TUI for this session, if any. */
  liveHarness?: (sessionId: string) => { pid: number; cwd?: string } | null;
  /** Type into the host emulator so the live TUI records a cli/typed turn. */
  injectLiveTui?: (input: {
    text: string;
    cwd?: string;
    pid?: number;
    sessionId?: string;
  }) => boolean | TuiInjectResult | Promise<boolean | TuiInjectResult>;
  /** Injectable worker boundary for deterministic terminal-operation tests. */
  runTuiTask?: (task: OfficialTuiTask, options: { signal: AbortSignal }) => Promise<OfficialTuiTaskResult>;
  /** True only when the session jsonl gained a cli/typed user turn. */
  waitForTypedUser?: (sessionId: string, text: string) => boolean;
  /** Called as soon as a phone-created session reports its canonical id.
   * Security/bootstrap work that must precede the first send belongs here. */
  onSessionCreated?: (realId: string) => void;
  /** Marks system_init so the cloud holds a new-session attach response until
   * the bridge explicitly reports that the session key is ready. */
  sessionCreationRequiresReadyAck?: boolean;
  /** Called after a phone-CREATED session completes a turn (codex only), once
   * its rollout has content. Return true when desktop handoff was initiated;
   * the temporary spawned runner is then released so the next phone attach can
   * select the desktop owner. Return false to keep the fallback runner alive. */
  onNewSessionReady?: (realId: string) =>
    | boolean
    | void
    | {
        handedOff: boolean;
        decision: {
          route: string;
          reasonCode: string;
          safeToRetry: boolean;
          blockers?: string[];
        };
      };
  onManagedTurnStart?: (sessionId: string, cwd: string) => void;
  onManagedSessionRekey?: (oldId: string, newId: string) => void;
  /** Viewer-only notify after a managed turn completes. Must not release the
   * runner or transfer the send lease. */
  onManagedTurnComplete?: (realId: string) => void;
  onCodexRunnerExit?: (sessionId: string) => void;
  onClaudeRunnerExit?: (sessionId: string) => void;
  /** Codex runtime-lease hooks. Kept structurally neutral so Claude paths do not
   * import or branch inside Codex state machines. */
  onSessionRekey?: (oldId: string, newId: string) => void;
  onDispatchStarted?: (sessionId: string) => void | Promise<void>;
  assertAccountAdmission?: (sessionId: string) => void;
  accountAdmissionMessage?: string;
  appLinkAdmissionMessage?: string;
  onRuntimeFrame?: (sessionId: string, frame: TranslatedFrame) => void;
  /** Answers any observed Desktop control (with or without a runner).
   * Returns false when the control is not a Desktop control. */
  replyObservedControl?: (reply: ObservedControlReply) => boolean;
  /** Snapshot of the exact Codex execution lease that produced a control
   * request. The cloud binds responses to this evidence. */
  runtimeRouteEvidence?: (sessionId: string) =>
    | {
        runtimeKind: "desktop" | "managed";
        runtimeId: string;
        executionLeaseId: string;
        connectionEpoch?: number;
      }
    | undefined;
  /** Official Codex App already hosts this thread. Interrupt that client
   * without spawning a managed runner. Return true only after the IPC call
   * was accepted. */
  interruptHosted?: (sessionId: string, expectedTurnId?: string) => Promise<boolean>;
  /** Claude Code only: Nexting-owned hub ptys (phone new/resume, Next create,
   * shim terminals) hosting this session. Adopted official harness terms are
   * excluded — their tty is screen output, not TUI input. */
  ptyTermsForSession?: (sessionId: string) => string[];
  /** Claude Code only: one `cc_term_input` into that pty with the phone
   * `/cc/term/input` semantics (requestId dedup, ready gate, submit-safe
   * write, input_ack → send_receipt, jsonl delivery confirmation). Resolves
   * with the receipt outcome, or undefined when the term closed first. */
  sendPtyInput?: (frame: {
    type: "cc_term_input";
    termId: string;
    sessionId: string;
    data: string;
    requestId?: string;
  }) => Promise<{ ok: boolean; error?: string; duplicate?: boolean } | undefined>;
  /** Claude Code only: why typing into this pty now would be wrong — an open
   * permission/selection/plan prompt, or leftover text in a shim terminal's
   * composer. Null when it may be typed into. */
  ptyInputBlocker?: (termId: string) => "question" | "composer-dirty" | null;
  /** Claude Code only: Esc into a Nexting-owned pty hosting this session.
   * Resolves null when no such pty exists here. */
  interruptPty?: (
    sessionId: string,
    fenceSource: Record<string, unknown>,
  ) => Promise<ClaudeInterruptOutcome | null>;
  /**
   * New-session thread/start blackhole: restart the mute managed daemon
   * (pid-file only) or fall back to stdio. Return value decides the retry
   * spawn. Omitted in tests that do not exercise heal.
   */
  healMuteManagedDaemon?: (input: {
    otherManagedTurnsActive: boolean;
  }) => Promise<"restarted" | "stdio" | "failed">;
  /** Drop a stale Desktop lease so the next runner is managed resume. */
  forceManagedRuntime?: (threadId: string) => void;
  /** True when this idle runner holds a Desktop lease but the official App no
   * longer hosts the thread (App restarted or closed it). Checked before
   * dispatch, so retiring the runner is a fresh route, not a cross-runtime
   * retry of a possibly executed turn. */
  desktopOwnerLost?: (threadId: string) => boolean;
  /** Per-session MCP wiring handed to each runner. This distribution writes no
   * device-tool server (mcp-config.ts), so it only carries the service origin
   * and credentials the runner's cleanup paths expect. */
  mcp?: {
    /** Operator-provided service origin, without a trailing slash. */
    cloudUrl: string;
    /** device-tool-scoped bearer token (the bridge's pbt agent-bus token). */
    busToken: string;
    /** darwin: bus relay — the proxy gets a per-holder nonce, never the token. */
    relay?: BusRelayIssuer;
    /** Home for per-session MCP configs (default os.homedir()). */
    home?: string;
  };
};

type AttachMsg = {
  type: "cc_attach";
  sessionId: string;
  cwd: string;
  /** Phone-selected approval mode forwarded to the Codex adapter. */
  approvalMode?: string;
  /** Phone-selected reasoning effort forwarded to the Codex adapter. */
  effort?: string;
  /** Phone-selected model forwarded to the Codex adapter as the initial
   *  pendingModel so the first turn/start includes TurnStartParams.model. */
  model?: string;
  /** Official Fast: "priority" or "default". */
  serviceTier?: string;
};
type SendMsg = DispatchAdmission & {
  type: "cc_send";
  sessionId: string;
  requestId: string;
  content: string;
  cwd?: string;
  /** Set only by the local channel, together with the mode a runner started for
   * this send must use. A session that already runs keeps the mode it has. */
  localOrigin?: string;
  approvalMode?: string;
};
type CreateTurnMsg = DispatchAdmission & {
  type: "cc_create_turn";
  provisionalSessionId: string;
  intentId: string;
  cwd: string;
  content: string;
  approvalMode?: string;
  effort?: string;
  model?: string;
  serviceTier?: string;
};
type AnswerMsg = {
  type: "cc_answer";
  sessionId: string;
  controlRequestId: string;
  updatedInput: unknown;
  responseId?: string;
  routeEvidence?: {
    runtimeId?: string;
    executionLeaseId?: string;
    connectionEpoch?: number;
  };
};
type DenyMsg = {
  type: "cc_deny";
  sessionId: string;
  controlRequestId: string;
  message: string;
  responseId?: string;
  routeEvidence?: {
    runtimeId?: string;
    executionLeaseId?: string;
    connectionEpoch?: number;
  };
};
type SetModelMsg = {
  type: "cc_set_model";
  sessionId: string;
  model: string;
  effort?: string; // codex only
  serviceTier?: string; // official Fast
};
type InterruptMsg = {
  type: "cc_interrupt";
  sessionId: string;
  requestId: string;
  expectedTurnId?: string;
};
type DetachMsg = { type: "cc_detach"; sessionId: string };
type QueueEditMsg = {
  type: "codex_queue_edit";
  sessionId: string;
  itemId: string;
  content: string;
};
type QueueDeleteMsg = {
  type: "codex_queue_delete";
  sessionId: string;
  itemId: string;
};
type QueueCloseMsg = { type: "codex_queue_close"; sessionId: string };
type QueueSteerMsg = {
  type: "codex_queue_steer";
  sessionId: string;
  itemId: string;
};
type SteerLiveMsg = {
  type: "codex_steer_live";
  sessionId: string;
  content: string;
  requestId?: string;
};

export type AttachInbound =
  | AttachMsg
  | SendMsg
  | CreateTurnMsg
  | AnswerMsg
  | DenyMsg
  | SetModelMsg
  | InterruptMsg
  | DetachMsg
  | QueueEditMsg
  | QueueDeleteMsg
  | QueueCloseMsg
  | QueueSteerMsg
  | SteerLiveMsg
  | InterruptMsg;

export type AttachManager = {
  handle: (msg: AttachInbound | { type: string; [k: string]: unknown }) => void;
  stopAll: () => void;
  /** Stop only the remote-attached (non-owned) runners — used on a transient WS
   * disconnect so the user's local terminal shell survives a reconnect. */
  stopRemote: () => void;
  /** Create (or reuse) a runner the local terminal shell owns. Returns it so the
   * shell can add a terminal sink and read its frames. Owned runners are NOT
   * killed by a remote cc_detach and are reported as `controllable`. */
  attachLocal: (opts: { sessionId: string; cwd: string }) => SessionRunner;
  /** Re-key a runner once a brand-new session reports its real id (system_init). */
  rekey: (oldId: string, newId: string) => void;
  /** Session ids the local shell owns — stamped `controllable:true` in snapshots. */
  controllableIds: () => string[];
  /** Managed/stdio turns in flight — overlay onto snapshot status=running. */
  runningIds: () => string[];
  claudeTurnWorkspaces: () => ReadonlyMap<string, string>;
  /** A turn is running, or phone input/answers are still being delivered.
   * Replacing the bridge process now would kill or drop that work. */
  hasPendingWork: () => boolean;
  hasRunner: (sessionId: string) => boolean;
  /** The runner for this thread owns a goal-capable app-server. */
  canControlGoal: (sessionId: string) => boolean;
  goalCommand: (sessionId: string, action: CodexGoalAction, intent: CodexGoalIntent) => Promise<CodexGoalResult>;
  observeTurn: (sessionId: string, turnId: string, status: string) => void;
  /** Re-send the latched official activity_status / term_turn for a watch. */
  reemitLive: (sessionId: string) => void;
  /** Stop the official TUI screen scrape when the phone unwatches. */
  stopOfficialTuiWatch: (sessionId: string) => void;
  stopTuiOperations: (options?: { preserveAcceptedAnswers?: boolean }) => void;
};

const TURN_INPUT_TYPES = new Set([
  "cc_send",
  "cc_create_turn",
  "cc_answer",
  "codex_queue_steer",
  "codex_steer_live",
]);
const TURN_INPUT_SETTLE_MS = 30_000;

export function createAttachManager(deps: AttachManagerDeps): AttachManager {
  const SEEN_SEND_CAP = 512, seenSendRequests = new Map<string, "pending" | "accepted" | "unconfirmed">();
  const runnerSendKeys = new Map<string, Array<{ requestId: string; key: string }>>();
  const senderOf = (raw: unknown): string => {
    const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    for (const k of ["e2eSenderDeviceId", "senderDeviceId", "deviceId"]) if (typeof m[k] === "string" && m[k]) return m[k] as string;
    return "";
  };
  const sendRequestKey = (sender: string, sessionId: string, requestId?: string): string =>
    sessionId && typeof requestId === "string" && requestId ? `${sender}\0${sessionId}\0${requestId}` : "";
  const rememberSendRequest = (key: string, state: "pending" | "accepted" | "unconfirmed"): boolean => {
    if (!key) return true;
    if (!seenSendRequests.has(key)) {
      while (seenSendRequests.size >= SEEN_SEND_CAP) {
        const removable = [...seenSendRequests].find(([, v]) => v !== "pending")?.[0];
        if (!removable) return false;
        seenSendRequests.delete(removable);
      }
    } else seenSendRequests.delete(key);
    seenSendRequests.set(key, state); return true;
  };
  const settleSendKey = (key: string, state: "accepted" | "unconfirmed" | "retryable"): void => {
    if (!key) return;
    if (state === "retryable") seenSendRequests.delete(key); else if (seenSendRequests.has(key)) rememberSendRequest(key, state);
  };
  const settleSend = (m: SendMsg, state: "accepted" | "unconfirmed" | "retryable"): void => settleSendKey(sendRequestKey(senderOf(m), m.sessionId, m.requestId), state);
  const releasePendingSend = (m: SendMsg): void => {
    const key = sendRequestKey(senderOf(m), m.sessionId, m.requestId);
    if (key && seenSendRequests.get(key) === "pending") seenSendRequests.delete(key);
    const id = receiptKey(m.sessionId, m.requestId);
    reportControlledFailure(m, !!admissions.get(id)?.runner);
  };
  const enqueueRunnerSendKey = (sid: string, requestId: string | undefined, key: string): void => { if (requestId && key) runnerSendKeys.set(sid, [...(runnerSendKeys.get(sid) ?? []), { requestId, key }]); };
  const popRunnerSendKey = (sid: string, requestId: string): string => {
    const list = runnerSendKeys.get(sid), idx = list ? list.findIndex((x) => x.requestId === requestId) : -1;
    if (!list || idx < 0) return "";
    const [hit] = list.splice(idx, 1); if (!list.length) runnerSendKeys.delete(sid); return hit.key;
  };
  const dropRunnerSendKey = (key: string): void => {
    for (const [sid, list] of runnerSendKeys) { const next = list.filter((x) => x.key !== key); if (!next.length) runnerSendKeys.delete(sid); else if (next.length !== list.length) runnerSendKeys.set(sid, next); }
  };
  const runners = new Map<string, SessionRunner>();
  type TuiWatch = { question?: OfficialQuestion; poll?: () => void; controller: AbortController; timer?: ReturnType<typeof setTimeout>; target?: OfficialTuiTarget; pending?: Promise<OfficialTuiTaskResult> };
  const officialTuiWatches = new Map<string, TuiWatch>();
  // Accepted input belongs to the session, never to an SSE observer.
  type QuestionOperation = { requestId: string; controller: AbortController; pending: Promise<OfficialTuiTaskResult> };
  const questionOperations = new Map<string, QuestionOperation>();
  const stoppingTuiWatches = new Map<string, Promise<void>>();
  const cancelledTuiWatches = new Set<string>();
  type TuiQueue = { controller: AbortController; pending: SendMsg[] };
  const tuiQueues = new Map<string, TuiQueue>();
  const runTuiTask = deps.runTuiTask ?? runOfficialTuiTask;
  const owned = new Set<string>(); // session ids owned by the local terminal shell
  const runningTurns = new Set<string>();
  const claudeTurnWorkspaces = new Map<string, string>();
  // A send is accepted before the engine reports term_turn running. Count that
  // gap as pending so a relaunch cannot kill a just-submitted phone message.
  const now = deps.now ?? Date.now;
  let lastTurnInputAt = Number.NEGATIVE_INFINITY;
  const liveLatches = new Map<string, CodexLiveStatusLatch>();

  // Recheck after every asynchronous lease/media boundary. No message field
  // supplies the live account, reservation, writer lease, or native identity.
  const admissions = new Map<string, { msg: SendMsg; live: TrustedAdmissionState;
    correlation: symbol; runner?: SessionRunner; runtimeSessionId?: string; provenTurn?: string }>();
  const denied = new WeakSet<SendMsg>();
  const creates = new WeakSet<SendMsg>();
  const usedAdmissions = new Set<string>();
  const usedGrants = new Set<string>();
  const receiptKey = (sid: string, id: string) => JSON.stringify([sid, id]);
  const send = deps.send;
  deps = { ...deps, send(frame) {
    const event = frame as { kind?: string; sessionId: string; payload?: Record<string, unknown> };
    const payload = event.payload;
    const creation = event.kind === "create_turn_receipt";
    const request = creation ? payload?.intentId : payload?.requestId;
    if (!payload || (!creation && event.kind !== "send_receipt") || typeof request !== "string") return send(frame);
    const key = receiptKey(event.sessionId, request);
    const entry = admissions.get(key);
    if (!entry) return send(frame);
    const { msg, live } = entry;
    if (creates.has(msg) && !creation) return;
    if (payload.ok === true && payload.turnId && payload.turnId !== entry.provenTurn) return;
    Reflect.deleteProperty(payload, nativeWriteCorrelation);
    admissions.delete(key);
    const queued = payload.queued === true;
    const ticket = queued && typeof payload.queueTicket === "string" ? payload.queueTicket : null;
    const turn = payload.turnId ?? null;
    const transportStatus = payload.error === "session_busy" ? "busy" : queued ? (ticket ? "queued" : "uncertain") :
      payload.ok === true && turn ? "acked" : (payload.error === "not_attached" || payload.error === "controlled_write_failed") ? "target_unavailable" : "uncertain";
    send({ ...event, payload: { ...payload, operationId: msg.operationId, dispatchId: msg.dispatchId, dispatchAdmittedSeq: live.dispatchAdmittedSeq, transportStatus,
      nativeAccountScopePresent: true, nativeAccountScope: live.currentAccountScope,
      nativeComputerId: live.nativeComputerId, nativeEngine: deps.engine === "codex" ? "codex" : "cc",
      nativeSessionId: creation ? payload.canonicalSessionId ?? null : live.nativeSessionId, nativeTurnId: turn, queueTicket: ticket } });
  } };

  // The receipt wrapper consumes this exact admission before notifying the host.
  function reportControlledFailure(m: SendMsg, uncertain = false, sessionId = m.sessionId) {
    if (!m.requestId || admissions.get(receiptKey(sessionId, m.requestId))?.msg !== m) return;
    denied.add(m);
    const create = creates.has(m);
    try {
      deps.send({ type: "cc_event", sessionId, kind: create ? "create_turn_receipt" : "send_receipt",
        payload: { ...(create ? { intentId: m.requestId } : { requestId: m.requestId }),
          ok: false, error: uncertain ? "process_error_unconfirmed" : "controlled_write_failed", safeToRetry: false } });
    } catch { /* The wrapper consumed the admission before the disconnected transport threw. */ }
  }

  function settleControlledAdmissions(sessionId?: string) {
    for (const entry of [...admissions.values()]) {
      if (sessionId !== undefined && (entry.runtimeSessionId ?? entry.live.nativeSessionId) !== sessionId) continue;
      reportControlledFailure(entry.msg, !!entry.runner, entry.live.nativeSessionId);
    }
  }

  function admitSend(m: SendMsg): boolean;
  function admitSend(m: SendMsg, consume: true): boolean | Promise<() => boolean>;
  function admitSend(m: SendMsg, consume: false, prior: TrustedAdmissionState): boolean;
  function admitSend(m: SendMsg, consume = false, prior?: TrustedAdmissionState): boolean | Promise<() => boolean> {
    if (denied.has(m)) return false;
    const pre = m.admissionPrecondition;
    const v2 = pre !== undefined || m.dispatchId !== undefined || m.operationId !== undefined || m.dispatchAdmittedSeq !== undefined || m.queueTicket !== undefined;
    if (!v2 && !m.idleOnly && !admissions.has(receiptKey(m.sessionId, m.requestId))) return true;
    const key = receiptKey(m.sessionId, m.requestId);
    function refuse(transportStatus: string, error: string, queueTicket: string | null = null) {
      denied.add(m);
      if (admissions.get(key)?.msg === m) admissions.delete(key);
      send({ type: "cc_event", sessionId: m.sessionId, kind: creates.has(m) ? "create_turn_receipt" : "send_receipt", payload: {
        ...(creates.has(m) ? { intentId: m.requestId } : { requestId: m.requestId }),
        ...(v2 ? { operationId: m.operationId, dispatchId: m.dispatchId } : {}), ok: transportStatus === "queued",
        transportStatus, error, detail: error, queueTicket, nativeAccountScopePresent: false, nativeAccountScope: null,
        nativeComputerId: null, nativeEngine: null, nativeSessionId: null, nativeTurnId: null,
      } });
      return false;
    }
    const existing = admissions.get(key);
    if (existing && existing.msg !== m) return refuse("uncertain", "request_in_flight");
    const requestSuffix = sendRequestKey("", m.sessionId, m.requestId);
    if (!existing && v2 && requestSuffix && [...seenSendRequests.keys()].some(id => id.endsWith(requestSuffix)))
      return refuse("uncertain", "request_in_flight");
    const waiting = !!officialTuiWatches.get(m.sessionId)?.question || questionOperations.has(m.sessionId);
    const busy = runningTurns.has(m.sessionId) ||
      [...(pendingCodexSendIds.get(m.sessionId) ?? [])].some(id => id !== m.requestId) ||
      [...admissions.values()].some(a => a.msg !== m && a.live.nativeSessionId === m.sessionId);
    if (!v2) return waiting ? refuse("waiting_user", "session_waiting_user") : busy ? refuse("busy", "session_busy") : true;
    try {
      if (!pre || !Number.isSafeInteger(m.dispatchAdmittedSeq) || m.dispatchAdmittedSeq! <= 0 ||
          typeof pre.idleOnly !== "boolean" || !m.operationId?.trim() || !m.dispatchId?.trim() || !m.requestId?.trim())
        return refuse("revoked", "invalid_admission");
      if (!deps.consumeAdmission) return refuse("revoked", "missing_admission_consumer");
      const live = deps.getTrustedAdmissionState?.(m.sessionId, m.operationId, m.dispatchId);
      const initial = existing?.live;
      if (live && (creates.has(m) ? live.expectedAction !== "open_new" :
          live.expectedAction !== "resume_hot" && live.expectedAction !== "resume_cold"))
        return refuse("revoked", initial ? "admission_changed" : "invalid_admission");
      if (live && (typeof m.content !== "string" ||
          createHash("sha256").update(m.content).digest("hex") !== live.expectedPromptSha256 ||
          (initial && initial.expectedPromptSha256 !== live.expectedPromptSha256)))
        return refuse("revoked", initial ? "admission_changed" : "invalid_admission");
      if ((prior && prior !== initial) || (initial && (!live || initial.currentAccountScope !== live.currentAccountScope ||
          initial.expectedAction !== live.expectedAction || initial.workspaceDir !== live.workspaceDir || initial.nativeSessionId !== live.nativeSessionId || initial.dispatchId !== live.dispatchId ||
          initial.operationId !== live.operationId || initial.currentBudgetGeneration !== live.currentBudgetGeneration ||
          initial.nativeComputerId !== live.nativeComputerId || initial.matterId !== live.matterId ||
          initial.activeReservationId !== live.activeReservationId || initial.dispatchAdmittedSeq !== live.dispatchAdmittedSeq)))
        return refuse("revoked", "admission_changed");
      if (!live || typeof live.admitWrite !== "function" || live.operationId !== m.operationId || live.nativeSessionId !== m.sessionId ||
          !live.nativeComputerId?.trim() || live.currentAccountScope === undefined ||
          !live.activeReservationId?.trim() || !Number.isSafeInteger(live.currentBudgetGeneration) ||
          !Number.isSafeInteger(live.currentAuthorizationRevision) || !Number.isSafeInteger(live.currentMatterRevision) ||
          typeof live.cancelled !== "boolean" || typeof live.waitingUser !== "boolean" || typeof live.busy !== "boolean" ||
          !live.matterId?.trim() || !Number.isFinite(live.now) || typeof live.readOnly !== "boolean" ||
          typeof live.requiresConfirmBeforeSideEffect !== "boolean" || live.dispatchId !== m.dispatchId ||
          live.dispatchAdmittedSeq !== m.dispatchAdmittedSeq)
        return refuse("revoked", "trusted_admission_missing");
      if (creates.has(m) && !authorizedCreateCwd(m.cwd, live.workspaceDir)) return refuse("revoked", "invalid_admission");
      if (!creates.has(m) && m.sessionId === "new") return refuse("revoked", "invalid_admission");
      const token = JSON.stringify([live.currentAccountScope, live.activeReservationId, live.dispatchAdmittedSeq]);
      const grant = pre.approvalGrant;
      if ((!prior && usedAdmissions.has(token)) ||
          (grant && ((!prior && usedGrants.has(grant.grantId)) || !isDeepStrictEqual(grant, live.activeGrant))))
        return refuse("revoked", "admission_revoked");
      // Check revocation and approval before reporting busy (which may allow local queuing).
      const result = verifyBridgeAdmissionPrecondition7Way({ ...pre, idleOnly: false }, live);
      if (!result.admitted) return refuse(result.transportStatus, result.detail);
      if (waiting || live.waitingUser) return refuse("waiting_user", "session_waiting_user");
      if (live.queueTicket?.trim()) return refuse("queued", "already_queued", live.queueTicket);
      if (busy || live.busy) return refuse("busy", "session_busy");
      if (!existing) admissions.set(key, { msg: m, live: Object.freeze({ ...live }), correlation: Symbol() });
      if (!consume) return true;
      const claim = { operationId: live.operationId, dispatchId: live.dispatchId, accountScope: live.currentAccountScope,
        reservationId: live.activeReservationId, dispatchAdmittedSeq: live.dispatchAdmittedSeq,
        budgetGeneration: live.currentBudgetGeneration, grantId: grant?.grantId ?? null };
      const commit = (ok: boolean) => {
        if (denied.has(m)) return false;
        if (ok !== true) return refuse("revoked", "admission_revoked");
        usedAdmissions.add(token);
        if (grant) usedGrants.add(grant.grantId);
        return true;
      };
      const consumed = deps.consumeAdmission(claim);
      if (typeof consumed === "boolean") return commit(consumed);
      // The runner invokes this continuation synchronously at the write boundary.
      return consumed.then(ok => () => {
        if (ok !== true) return commit(false);
        if (!admitSend(m)) return false;
        const current = admissions.get(key)?.live;
        return commit(current?.currentAccountScope === claim.accountScope && current?.nativeComputerId === live.nativeComputerId &&
          current?.activeReservationId === claim.reservationId && current?.dispatchAdmittedSeq === claim.dispatchAdmittedSeq);
      }, () => () => commit(false));
    } catch { return refuse("revoked", "invalid_admission"); }
  }

  function confirmNativeWrite(m: SendMsg, runner: SessionRunner, current: () => boolean,
    registerUnwritten: (rollback: () => void) => void): boolean {
    const key = receiptKey(m.sessionId, m.requestId);
    const entry = admissions.get(key);
    if (!entry || entry.msg !== m) return false;
    let checked: boolean | undefined;
    let commit: (() => boolean) | undefined, rollback: (() => void) | undefined;
    // A wrapper dropping the commit hook must not let the budget finalize
    // during preparation, even if the host still reports a live session.
    const checkBridge = () => checked = current() && admitSend(m, false, entry.live) && current() && !!commit;
    try {
      const prepared = entry.live.admitWrite(checkBridge, undo => {
        rollback = undo;
        registerUnwritten(() => { const fn = rollback; rollback = undefined; fn?.(); });
      }, fn => { commit = fn; });
      if (prepared === true && checked === true && commit?.() === true) {
        entry.runner = runner;
        return true;
      }
    } catch { /* fail closed */ }
    const undo = rollback;
    rollback = undefined;
    try { undo?.(); } catch { /* still refuse the native write */ }
    if (denied.has(m)) return false;
    admissions.delete(key);
    denied.add(m);
    send({ type: "cc_event", sessionId: m.sessionId, kind: creates.has(m) ? "create_turn_receipt" : "send_receipt",
      payload: { ...(creates.has(m) ? { intentId: m.requestId } : { requestId: m.requestId }),
        operationId: m.operationId, dispatchId: m.dispatchId, ok: false, transportStatus: "revoked",
        error: "admission_revoked", detail: "admission_revoked" } });
    return false;
  }

  function liveLatchKey(sessionId: string): string {
    return sessionId.toLowerCase();
  }

  function rememberLiveStatus(sessionId: string, frame: TranslatedFrame): void {
    const key = liveLatchKey(sessionId);
    const next = applyCodexLiveStatusFrame(liveLatches.get(key), frame);
    if (next) liveLatches.set(key, next);
    else liveLatches.delete(key);
  }

  function replayLiveStatus(sessionId: string): void {
    const latch = liveLatches.get(liveLatchKey(sessionId));
    for (const frame of replayCodexLiveStatus(latch)) {
      if (frame.type !== "event") continue;
      deps.send({
        type: "cc_event",
        sessionId,
        kind: frame.kind,
        payload: frame.payload,
      });
    }
  }
  // Resource bound: every runner is a spawned
  // engine process on this Mac. runners was unbounded — a phone retry loop
  // (cc_send with cwd auto-attaches) could stack engine processes until the
  // host ran out of memory. Cap only REMOTE-attached runners; the local
  // terminal shell (attachLocal) is the user sitting at the machine and is
  // never refused. Remote attaches past the cap get an in-band result_error
  // (same shape as allowRemoteAttach=false) so the phone shows it.
  const MAX_REMOTE_RUNNERS = Math.max(
    1,
    Number(process.env.NEXTING_ATTACH_MAX_RUNNERS) || 32,
  );
  const remoteRunnerCount = () => {
    let n = 0;
    for (const id of runners.keys()) if (!owned.has(id)) n += 1;
    return n;
  };
  const sendCapRefusal = (sessionId: string) =>
    deps.send({
      type: "cc_event",
      sessionId,
      kind: "result_error",
      payload: {
        errors: [
          `这台电脑上同时运行的会话进程已达上限（${MAX_REMOTE_RUNNERS}）。请先结束不再使用的会话，再发送新消息。`,
        ],
      },
    });
  // Model switches issued while a session has no live process. Stashed here and
  // applied the moment a runner spawns for that session (attach or the cc_send
  // autostart), so a switch from the phone is never silently dropped.
  const pendingModel = new Map<
    string,
    { model: string; effort?: string; serviceTier?: string }
  >();
  // Switches acknowledged to the phone (optimistic echo) but not yet visible in
  // the stream. A mid-turn switch takes effect on the NEXT turn, so the
  // in-flight turn keeps emitting model_info frames carrying the OLD model —
  // forwarding those would flip the phone's chip right back (the "跳回旧模型"
  // bug). While a switch is pending we drop stream model_info that doesn't
  // match the target and let the first matching frame through (confirmation).
  const pendingConfirm = new Map<string, { model: string; at: number }>();
  // Safety valve: if the engine silently ignored the switch, stop suppressing
  // the authoritative stream after this long so the chip converges on truth.
  const CONFIRM_TTL_MS = 10 * 60 * 1000;
  // The phone may send a family alias ("opus") while stream frames carry the
  // full API id ("claude-opus-4-8[-YYYYMMDD]") — or a full id while the frame
  // has a date suffix. Case-insensitive containment either way covers both.
  function modelMatches(target: string, incoming: string): boolean {
    const t = target.toLowerCase();
    const i = incoming.toLowerCase();
    return i.includes(t) || t.includes(i);
  }
  // Runners we are killing ON PURPOSE (detach / shutdown / WS-disconnect
  // cleanup): their exit must NOT be reported as a session death.
  const stopping = new WeakSet<SessionRunner>();
  // A runner may still emit ACKs after its session bookkeeping was removed.
  const controlledRequests = new WeakMap<SessionRunner, Set<string>>();
  const healedCreateIntents = new Set<string>();
  const failedOverSends = new Set<string>();
  // The create-turn intent's own content, captured at cc_create_turn. The heal
  // rescue must replay THIS — lastSendBySession may already hold a follow-up
  // cc_send that landed on the same unminted provisional session.
  const atomicSendBySession = new Map<
    string,
    { requestId: string; content: string; controlled: boolean }
  >();
  const pendingCodexSendIds = new Map<string, Set<string>>();
  function forgetPendingCodexSend(sessionId: string, requestId?: string) {
    const pending = pendingCodexSendIds.get(sessionId);
    if (!pending || !requestId) return;
    pending.delete(requestId);
    if (pending.size === 0) pendingCodexSendIds.delete(sessionId);
  }
  const lastSendBySession = new Map<
    string,
    {
      requestId: string;
      content: string;
      controlled: boolean;
      cwd: string;
      approvalMode?: string;
      effort?: string;
      model?: string;
      serviceTier?: string;
    }
  >();
  const sessionMeta = new Map<
    string,
    {
      cwd: string;
      approvalMode?: string;
      effort?: string;
      model?: string;
      serviceTier?: string;
    }
  >();

  function stopRunner(r: SessionRunner) {
    stopping.add(r);
    r.stop();
  }

  function otherManagedTurnsActive(exceptId: string): boolean {
    for (const id of runningTurns) {
      if (id !== exceptId) return true;
    }
    return false;
  }

  function rememberSessionMeta(
    sessionId: string,
    cwd: string,
    approvalMode?: string,
    effort?: string,
    model?: string,
    serviceTier?: string,
  ): void {
    sessionMeta.set(sessionId, {
      cwd,
      ...(approvalMode ? { approvalMode } : {}),
      ...(effort ? { effort } : {}),
      ...(model ? { model } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    });
  }

  function dispatchAfterLease(
    sessionId: string,
    origin: object,
    dispatch: () => void | Promise<void>,
    currentSessionId: () => string = () => sessionId,
  ): void | Promise<void> {
    const releaseIfSend = () => { if ((origin as { type?: unknown }).type === "cc_send") releasePendingSend(origin as SendMsg); };
    const reject = (error: unknown) => rejectAccountMessage(error, origin);
    const guardedDispatch = (): void | Promise<void> => {
      if (!isNetworkExecutionCurrent(origin)) { releaseIfSend(); return; }
      const current = currentSessionId();
      // Creation can finish while the provisional transcript baseline is
      // awaiting I/O. Follow that same runner to its canonical identity and
      // prepare its real baseline before the first model bytes are written.
      if (current !== sessionId) {
        return dispatchAfterLease(current, origin, dispatch, currentSessionId);
      }
      try {
        deps.assertAccountAdmission?.(sessionId);
        return dispatch();
      } catch (error) {
        if (!reject(error)) throw error;
      }
    };
    if (!isNetworkExecutionCurrent(origin)) { releaseIfSend(); return; }
    try {
      const ready = deps.onDispatchStarted?.(sessionId);
      if (ready && typeof (ready as Promise<void>).then === "function") {
        // The transcript baseline must exist before model bytes leave this
        // process. Otherwise a very fast reply can land inside baseline() and
        // be counted but never emitted after the phone backgrounds.
        return Promise.resolve(ready).then(guardedDispatch, (error) => {
          if (!reject(error)) return guardedDispatch();
        });
      }
    } catch (error) {
      if (reject(error)) return;
      // Observability must never prevent the user's turn from running.
    }
    return guardedDispatch();
  }

  /** Admission failures mean this request was not executed. Never preserve it
   * for a later account change or disguise it as a missing session/media error. */
  function rejectAccountAdmission(
    error: unknown,
    sessionId: string,
    requestId?: string,
    intentId?: string,
    runtimeSessionId = sessionId,
  ): boolean {
    if (!(error instanceof CodexAccountUnverifiedError) && !(error instanceof CodexDesktopControlDisabledError)) return false;
    forgetPendingCodexSend(runtimeSessionId, requestId);
    if (intentId) {
      healedCreateIntents.delete(intentId);
      if (atomicSendBySession.get(runtimeSessionId)?.requestId === intentId) {
        atomicSendBySession.delete(runtimeSessionId);
      }
    }
    if (lastSendBySession.get(runtimeSessionId)?.requestId === (intentId ?? requestId)) {
      lastSendBySession.delete(runtimeSessionId);
    }
    deps.onRuntimeFrame?.(runtimeSessionId, {
      type: "event", kind: "send_receipt",
      payload: { requestId: intentId ?? requestId, ok: false, error: error.code },
    });
    if (intentId || requestId) {
      deps.send({
        type: "cc_event", sessionId,
        kind: intentId ? "create_turn_receipt" : "send_receipt",
        payload: {
          ...(intentId ? { intentId } : { requestId }),
          ok: false, error: error.code, safeToRetry: true,
        },
      });
    }
    deps.send({
      type: "cc_event", sessionId, kind: "result_error",
      payload: { errors: [error instanceof CodexDesktopControlDisabledError
        ? CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE
        : error instanceof CodexAppLinkUnavailableError
        ? deps.appLinkAdmissionMessage ?? CODEX_APP_LINK_UNAVAILABLE_MESSAGE
        : deps.accountAdmissionMessage ?? CODEX_ACCOUNT_UNVERIFIED_MESSAGE] },
    });
    return true;
  }

  function rejectAccountMessage(error: unknown, origin: object): boolean {
    const m = origin as {
      type?: string;
      sessionId?: string; provisionalSessionId?: string;
      requestId?: string; intentId?: string;
    };
    const isCreate = m.type === "cc_create_turn";
    const sessionId = isCreate ? m.provisionalSessionId : m.sessionId;
    const rejected = typeof sessionId === "string" && rejectAccountAdmission(
      error, sessionId, m.requestId ?? m.intentId, isCreate ? m.intentId : undefined,
    );
    if (rejected && m.type === "cc_send") releasePendingSend(origin as SendMsg);
    return rejected;
  }

  function forward(sessionId: string, frame: TranslatedFrame) {
    if (frame.type === "event") {
      if (frame.kind === "model_info") {
        const pend = pendingConfirm.get(sessionId);
        if (pend) {
          if (Date.now() - pend.at > CONFIRM_TTL_MS) {
            pendingConfirm.delete(sessionId); // expired — stream wins again
          } else {
            const m = (frame.payload as Record<string, unknown> | undefined)
              ?.model;
            if (typeof m === "string" && modelMatches(pend.model, m)) {
              pendingConfirm.delete(sessionId); // confirmed — forward it
            } else {
              return; // in-flight old-model echo — would flip the chip back
            }
          }
        }
      }
      if (frame.kind === "rate_limit") {
        // Feed the query-only usage cache (cc_get_usage) — Codex has no
        // fetchable endpoint, so stream frames are its only source.
        const p = frame.payload as Record<string, unknown>;
        if (typeof p?.windowId === "string") {
          recordRateLimit(deps.engine ?? "claude", {
            id: p.windowId,
            usedPercent:
              typeof p.usedPercent === "number" ? p.usedPercent : null,
            resetsAt: typeof p.resetsAt === "number" ? p.resetsAt : null,
          });
        }
      }
      deps.send({
        type: "cc_event",
        sessionId,
        kind: frame.kind,
        payload:
          frame.kind === "system_init" && deps.sessionCreationRequiresReadyAck
            ? {
                ...(frame.payload as Record<string, unknown> | undefined),
                e2eKeyReadyExpected: true,
              }
            : frame.payload,
      });
    } else if (frame.type === "control_request") {
      const routeEvidence = deps.runtimeRouteEvidence?.(sessionId);
      deps.send({
        type: "cc_control_request",
        sessionId,
        controlRequestId: frame.controlRequestId,
        ...(frame.requestId ? { requestId: frame.requestId } : {}),
        ...(frame.turnId ? { turnId: frame.turnId } : {}),
        toolName: frame.toolName,
        input: frame.input,
        ...(routeEvidence ? { routeEvidence } : {}),
      });
    } else {
      deps.send({
        type: "cc_control_cancel",
        sessionId,
        controlRequestId: frame.controlRequestId,
        intent: "cc_control_cancel",
      });
    }
  }

  function routeMatches(
    sessionId: string,
    expected:
      | {
          runtimeId?: string;
          executionLeaseId?: string;
          connectionEpoch?: number;
        }
      | undefined,
  ): boolean {
    if (!expected || Object.keys(expected).length === 0) return true;
    const current = deps.runtimeRouteEvidence?.(sessionId);
    if (!current) return false;
    return (
      (expected.runtimeId === undefined ||
        expected.runtimeId === current.runtimeId) &&
      (expected.executionLeaseId === undefined ||
        expected.executionLeaseId === current.executionLeaseId) &&
      (expected.connectionEpoch === undefined ||
        expected.connectionEpoch === current.connectionEpoch)
    );
  }

  function stopOfficialTuiWatch(sessionId: string): void | Promise<void> {
    const watch = officialTuiWatches.get(sessionId);
    if (!watch) return stoppingTuiWatches.get(sessionId);
    officialTuiWatches.delete(sessionId);
    if (watch.question) deps.send({ type: "cc_control_cancel", sessionId, controlRequestId: watch.question.id, intent: "cc_control_cancel" });
    if (watch.timer) clearTimeout(watch.timer);
    watch.controller.abort();
    if (watch.pending) {
      const stopped = watch.pending.then(() => {}, () => {});
      stoppingTuiWatches.set(sessionId, stopped);
      void stopped.then(() => {
        if (stoppingTuiWatches.get(sessionId) === stopped) stoppingTuiWatches.delete(sessionId);
      });
      return stopped;
    }
  }

  function stopTuiOperations(options: { preserveAcceptedAnswers?: boolean } = {}): void {
    if (!options.preserveAcceptedAnswers) { for (const op of questionOperations.values()) op.controller.abort(); questionOperations.clear(); }
    for (const id of [...officialTuiWatches.keys()]) stopOfficialTuiWatch(id);
    for (const queue of tuiQueues.values()) {
      for (const queued of queue.pending) releasePendingSend(queued);
      queue.pending.length = 0;
      queue.controller.abort();
    }
  }

  function watchOfficialTuiStatus(sessionId: string, send: (msg: unknown) => void, target?: OfficialTuiTarget, pid?: number): void {
    const existing = officialTuiWatches.get(sessionId);
    if (existing && !target) {
      if (existing.question) publishOfficialQuestion(sessionId, existing.question, send);
      return;
    }
    const previousWatchStopped = stopOfficialTuiWatch(sessionId);
    const watch: TuiWatch = { controller: new AbortController(), target };
    officialTuiWatches.set(sessionId, watch);
    const isCurrent = () => officialTuiWatches.get(sessionId) === watch && !watch.controller.signal.aborted;
    let lastKey = "";
    let misses = 0;
    const tick = async () => {
      if (previousWatchStopped) await previousWatchStopped;
      if (!isCurrent() || questionOperations.has(sessionId)) return;
      try {
        watch.pending = runTuiTask({ kind: "screen", sessionId, pid, target: watch.target }, { signal: watch.controller.signal });
        const response = await watch.pending;
        watch.pending = undefined;
        if (!isCurrent()) return;
        watch.target = response.target ?? watch.target;
        if (typeof response.screen !== "string") throw new Error("screen_unavailable");
        misses = 0;
        const question = response.question ?? undefined;
        if (watch.question?.id !== question?.id) {
          if (watch.question) send({ type: "cc_control_cancel", sessionId, controlRequestId: watch.question.id, intent: "cc_control_cancel" });
          watch.question = question;
          if (question) publishOfficialQuestion(sessionId, question, send);
        } else { watch.question = question; }
        const status = parseOfficialTuiScreen(response.screen);
        const key = officialTuiStatusKey(status);
        if (key && key !== lastKey) {
          lastKey = key;
          send({ type: "cc_event", sessionId, kind: "tui_status", payload: {
            ...(status.verb ? { verb: status.verb } : {}),
            ...(status.tip ? { tip: status.tip } : {}),
            ...(status.error ? { error: status.error } : {}),
            ...(status.elapsedSeconds != null ? { elapsed_seconds: status.elapsedSeconds } : {}),
            ...(status.outputTokens != null ? { output_tokens: status.outputTokens } : {}),
          } });
        }
        if (shouldStopOfficialTuiWatch(status)) {
          // No result_error: Claude writes the API Error into the jsonl, so the
          // transcript already shows it; a pinned phone notice duplicated it.
          stopOfficialTuiWatch(sessionId);
          return;
        }
      } catch {
        if (!isCurrent()) return;
        watch.pending = undefined;
        // Reopening the paper or sending can restart a removed window's watch.
        if (++misses >= 3) { stopOfficialTuiWatch(sessionId); return; }
      }
      if (isCurrent()) {
        watch.timer = setTimeout(() => { void tick(); }, 800 * 2 ** misses);
        watch.timer.unref?.();
      }
    };
    watch.poll = () => { void tick(); };
    void tick();
  }

  function publishOfficialQuestion(
    sessionId: string,
    question: OfficialQuestion,
    send = deps.send,
  ) {
    send({
      type: "cc_control_request",
      sessionId,
      controlRequestId: question.id,
      toolName: "AskUserQuestion",
      input: { questions: question.questions, nativeQuestionProtocol: 2 },
    });
  }

  async function answerOfficialWindow(m: AnswerMsg): Promise<void> {
    const input = m.updatedInput as
      | {
          answers?: Record<string, unknown>;
          attemptId?: string;
          verifyOnly?: boolean;
        }
      | undefined;
    const attemptId =
      typeof input?.attemptId === "string" ? input.attemptId : m.responseId;
    const receipt = (
      status: "applied" | "retryable" | "unknown" | "submitting" | "closed",
    ) =>
      deps.send({
        type: "cc_event",
        sessionId: m.sessionId,
        kind: "control_receipt",
        payload: {
          controlRequestId: m.controlRequestId,
          ok: status === "applied",
          status,
          ...(attemptId ? { responseId: attemptId } : {}),
        },
      });
    if (
      !input?.answers ||
      typeof input.answers !== "object" ||
      (!input.verifyOnly && !Object.keys(input.answers).length)
    ) {
      receipt("unknown");
      return;
    }
    const inFlight = questionOperations.get(m.sessionId);
    if (inFlight) {
      if (input.verifyOnly)
        receipt(
          inFlight.requestId === m.controlRequestId ? "submitting" : "unknown",
        );
      return;
    }
    const watch = officialTuiWatches.get(m.sessionId);
    if (input.verifyOnly) {
      try {
        const live = liveClaudeHarness(m.sessionId);
        const result = await runTuiTask(
          {
            kind: "question-status",
            sessionId: m.sessionId,
            requestId: m.controlRequestId,
            answers: input.answers,
            target: watch?.target,
            pid: live?.pid,
          },
          { signal: new AbortController().signal },
        );
        // Status reads can overlap a newly accepted answer; never unlock it.
        receipt(
          questionOperations.has(m.sessionId)
            ? "submitting"
            : (result.questionStatus ?? "unknown"),
        );
      } catch {
        receipt("unknown");
      }
      return;
    }
    if (
      !watch?.target ||
      watch.question?.id !== m.controlRequestId ||
      tuiQueues.has(m.sessionId)
    ) {
      receipt("unknown");
      return;
    }
    if (watch.timer) clearTimeout(watch.timer);
    const controller = new AbortController();
    const pending = (async () => {
      if (watch.pending) await watch.pending.catch(() => undefined);
      if (controller.signal.aborted) return {};
      return runTuiTask(
        {
          kind: "question-answer",
          sessionId: m.sessionId,
          requestId: m.controlRequestId,
          answers: input.answers!,
          target: watch.target!,
        },
        { signal: controller.signal },
      );
    })();
    const op: QuestionOperation = { requestId: m.controlRequestId, controller, pending };
    questionOperations.set(m.sessionId, op);
    try {
      const result = await pending;
      if (!controller.signal.aborted)
        receipt(result.answered === true ? "applied" : "unknown");
    } catch {
      if (!controller.signal.aborted) receipt("unknown");
    } finally {
      if (questionOperations.get(m.sessionId) === op)
        questionOperations.delete(m.sessionId);
      const current = officialTuiWatches.get(m.sessionId);
      current?.poll?.();
    }
  }

  function rejectStaleControl(
    sessionId: string,
    controlRequestId: string,
    responseId?: string,
  ): void {
    deps.send({
      type: "cc_event",
      sessionId,
      kind: "control_receipt",
      payload: {
        controlRequestId,
        ...(responseId ? { responseId } : {}),
        ok: false,
        status: "stale_route",
      },
    });
  }

  // A runner's forwarding id is mutable: a brand-new session is created under
  // "new" and re-keyed to its real id once system_init arrives (see rekey).
  const idBox = new WeakMap<SessionRunner, { current: string }>();

  function rekey(oldId: string, newId: string) {
    if (oldId === newId) return;
    const r = runners.get(oldId);
    if (r) {
      runners.delete(oldId);
      runners.set(newId, r);
      const box = idBox.get(r);
      if (box) box.current = newId;
    }
    for (const [key, entry] of admissions) {
      if ((entry.runtimeSessionId ?? entry.live.nativeSessionId) !== oldId) continue;
      if (creates.has(entry.msg)) {
        entry.runtimeSessionId = newId;
        continue;
      }
      admissions.delete(key);
      admissions.set(receiptKey(newId, entry.msg.requestId), { ...entry, live: { ...entry.live, nativeSessionId: newId } });
    }
    if (owned.delete(oldId)) owned.add(newId);
    if (runningTurns.delete(oldId)) runningTurns.add(newId);
    deps.onManagedSessionRekey?.(oldId, newId);
    const workspace = claudeTurnWorkspaces.get(oldId);
    if (workspace !== undefined) {
      claudeTurnWorkspaces.delete(oldId);
      claudeTurnWorkspaces.set(newId, workspace);
    }
    // The heal/failover bookkeeping belongs to the conversation, not the
    // provisional id — carry it across the mint rekey.
    const pendingIds = pendingCodexSendIds.get(oldId);
    if (pendingCodexSendIds.delete(oldId) && pendingIds) pendingCodexSendIds.set(newId, pendingIds);
    const rKeys = runnerSendKeys.get(oldId);
    if (runnerSendKeys.delete(oldId) && rKeys) runnerSendKeys.set(newId, rKeys);
    const pending = lastSendBySession.get(oldId);
    if (lastSendBySession.delete(oldId) && pending) {
      lastSendBySession.set(newId, pending);
    }
    const atomic = atomicSendBySession.get(oldId);
    if (atomicSendBySession.delete(oldId) && atomic) {
      atomicSendBySession.set(newId, atomic);
    }
    const meta = sessionMeta.get(oldId);
    if (sessionMeta.delete(oldId) && meta) sessionMeta.set(newId, meta);
    moveCodexLiveStatusLatch(liveLatches, liveLatchKey(oldId), liveLatchKey(newId));
  }

  /** The one terminal surface for a lost create-turn intent: failure receipt
   * + the stall red card, exactly what the phone saw before the rescue
   * existed. Every rescue failure path funnels here — the phone must never
   * wait on silence after we intercepted its receipt. IDEMPOTENT: settlement
   * is owed only while the intent is still marked intercepted; the emit
   * consumes the mark so a late heal .catch or a second teardown path never
   * doubles the red card. */
  function emitCreateTurnTerminal(sessionId: string, intentId: string) {
    if (!healedCreateIntents.delete(intentId)) return;
    atomicSendBySession.delete(sessionId);
    deps.send({
      type: "cc_event",
      sessionId,
      kind: "create_turn_receipt",
      payload: {
        intentId,
        ok: false,
        error: "session_not_ready_timeout",
      },
    });
    deps.send({
      type: "cc_event",
      sessionId,
      kind: "result_error",
      payload: { errors: [CODEX_STALL_RED_CARD] },
    });
  }

  /** If a heal intercepted this session's intent (we owe the phone a
   * settlement) but the session is going away before the rescue resolved
   * (detach / runner exit), settle it terminally first. */
  function settleHealedIntent(sessionId: string) {
    const atomic = atomicSendBySession.get(sessionId);
    if (atomic) emitCreateTurnTerminal(sessionId, atomic.requestId);
  }

  /** Forget every heal/failover crumb for a session (runner death / detach /
   * remote cleanup) — including the one-shot guards keyed by its last send's
   * requestId, so the Sets cannot grow for the life of the bridge process. */
  function cleanupFailedLaunch(m: SendMsg, error: unknown) {
    if (!m.admissionPrecondition) throw error;
    const failed = runners.get(m.sessionId);
    runners.delete(m.sessionId);
    forgetSendBookkeeping(m.sessionId);
    if (failed) stopRunner(failed);
  }

  function forgetSendBookkeeping(sessionId: string) {
    // A normal Codex term_turn(false) has already relinquished this turn.
    if (runningTurns.delete(sessionId) && deps.engine === "codex") deps.onCodexRunnerExit?.(sessionId);
    if (claudeTurnWorkspaces.delete(sessionId)) deps.onClaudeRunnerExit?.(sessionId);
    const pending = lastSendBySession.get(sessionId);
    if (pending) {
      failedOverSends.delete(pending.requestId);
    }
    const atomic = atomicSendBySession.get(sessionId);
    if (atomic) {
      healedCreateIntents.delete(atomic.requestId);
    }
    lastSendBySession.delete(sessionId);
    settleControlledAdmissions(sessionId);
    pendingCodexSendIds.delete(sessionId);
    for (const item of runnerSendKeys.get(sessionId) ?? []) settleSendKey(item.key, "unconfirmed");
    runnerSendKeys.delete(sessionId);
    atomicSendBySession.delete(sessionId);
    sessionMeta.delete(sessionId);
  }

  function makeRunner(
    sessionId: string,
    cwd: string,
    approvalMode?: string,
    effort?: string,
    model?: string,
    forceNew = false,
    atomicIntentId?: string,
    serviceTier?: string,
    spawnOpts?: { preferStdio?: boolean; validateCreateCwd?: () => boolean },
  ): SessionRunner | undefined {
    const isNew = forceNew || sessionId === "new";
    const provisionalSessionId = sessionId;
    const box = { current: sessionId };
    let canonicalSessionId: string | undefined;
    let atomicReceiptSent = false;
    let runnerFailed = false;
    const controlledIds = new Set<string>();
    // Evaluate desktop handoff exactly once, at the first completed-turn boundary
    // with no queued follow-up already continuing on this fallback runner.
    let desktopHandoffEvaluated = false;
    // Set when the mute-daemon rescue intercepts this runner's stall receipt:
    // the adapter's paired 「消息未能递交」 red card is withheld while the heal
    // is in flight (a rescued send must not red-card and then succeed).
    // failTerminal re-emits it verbatim when the rescue is terminally lost.
    let stallRedCardWithheld = false;
    const engineName = deps.engine === "codex" ? "Codex" : "Claude Code";

    const canonicalCwd = cwd;

    const resumeSessionId = isNew ? undefined : sessionId;
    const runner = createSessionRunner({
      sessionId,
      cwd: canonicalCwd,
      resumeSessionId,
      routeSessionId: sessionId,
      preferDesktopForNew: forceNew,
      preferStdio: spawnOpts?.preferStdio,
      validateCreateCwd: spawnOpts?.validateCreateCwd,
      ...(deps.engine === "codex" && deps.assertAccountAdmission ? {
        beforeSend: () => deps.assertAccountAdmission!(box.current),
        onSendError: (error: unknown, requestId?: string) => {
          const intentId = requestId === atomicIntentId ? atomicIntentId : undefined;
          rejectAccountAdmission(error, intentId ? provisionalSessionId : box.current,
            requestId, intentId, box.current);
        },
      } : {}),
      spawn: deps.spawn,
      command: deps.command,
      // Pass resumeSessionId so a desktop-aware codex factory keeps new sessions
      // on the spawned app-server (they must emit system_init at attach).
      adapter: deps.adapterFactory?.(
        approvalMode,
        effort,
        model,
        resumeSessionId,
        sessionId,
        forceNew,
        serviceTier,
      ),
      // Inject the device-tool MCP proxy when the bridge has cloud wiring. The
      // file/block key is the spawn sessionId (stable across the "new"→real
      // rekey); the route id starts equal and is updated on rekey below.
      mcp: deps.mcp
        ? {
            engine: deps.engine === "codex" ? "codex" : "claude",
            sessionId,
            cloudUrl: deps.mcp.cloudUrl,
            busToken: deps.mcp.busToken,
            // One lease per runner: its own nonce, revoked only when THIS
            // runner ends (a same-session replacement keeps its own).
            relay: deps.mcp.relay ? createRelayLease(deps.mcp.relay) : undefined,
            home: deps.mcp.home,
          }
        : undefined,
      onFrame: (frame) => {
        if (runnerFailed) return;
        if (frame.type === "event" && (frame.kind === "codex_goal" || frame.kind === "term_turn") &&
            (stopping.has(runner) || runners.get(box.current) !== runner)) return;
        if (deps.engine === "codex" && frame.type === "event" && frame.kind === "codex_observation" && typeof frame.payload.turnId === "string" && typeof frame.payload.status === "string") observeTurn(box.current, frame.payload.turnId, frame.payload.status);
        const receiptPayload = (frame.type === "event"
          ? frame.payload
          : undefined) as
          | { requestId?: unknown; ok?: unknown; error?: unknown; turnId?: unknown }
          | undefined;
        if (frame.type === "event" && frame.kind === "send_receipt" && receiptPayload?.ok === true &&
            typeof receiptPayload.requestId === "string" && typeof receiptPayload.turnId === "string") {
          const sid = atomicIntentId === receiptPayload.requestId ? provisionalSessionId : box.current;
          const admission = admissions.get(receiptKey(sid, receiptPayload.requestId));
          if (admission) {
            if (admission.runner !== runner || runners.get(box.current) !== runner ||
                Reflect.get(receiptPayload, nativeWriteCorrelation) !== admission.correlation) return;
            admission.provenTurn = receiptPayload.turnId;
          }
        }
        const receiptError =
          typeof receiptPayload?.error === "string"
            ? receiptPayload.error
            : "";
        const receiptRequestId =
          typeof receiptPayload?.requestId === "string"
            ? receiptPayload.requestId
            : "";
        // Revocation consumes the admission before the runner reports its failure.
        // A late receipt must never turn a controlled attempt into a legacy retry.
        const pendingSend = lastSendBySession.get(box.current);
        const controlledCreate = atomicIntentId === receiptRequestId && !!spawnOpts?.validateCreateCwd;
        const controlledSend = controlledIds.has(receiptRequestId) ||
          (pendingSend?.requestId === receiptRequestId && pendingSend.controlled);
        if (frame.type === "event" && frame.kind === "send_receipt" &&
            (controlledCreate || controlledSend) &&
            (stopping.has(runner) || runners.get(box.current) !== runner ||
              !admissions.has(receiptKey(controlledCreate ? provisionalSessionId : box.current, receiptRequestId)))) {
          if (controlledCreate) atomicReceiptSent = true;
          return;
        }
        if (
          deps.engine === "codex" &&
          frame.type === "event" &&
          frame.kind === "send_receipt" &&
          receiptPayload?.ok !== true &&
          receiptError === "session_not_ready_timeout" &&
          !controlledCreate &&
          !admissions.has(receiptKey(provisionalSessionId, receiptRequestId)) &&
          atomicIntentId &&
          receiptRequestId === atomicIntentId &&
          !healedCreateIntents.has(atomicIntentId) &&
          // Liveness: the adapter's stall timer is NOT cancelled on child
          // death — if the runner already exited/was detached (bookkeeping
          // gone), this late receipt belongs to the phone, not the rescue.
          runners.get(box.current) === runner &&
          atomicSendBySession.get(provisionalSessionId)?.requestId ===
            atomicIntentId &&
          deps.healMuteManagedDaemon
        ) {
          try {
            deps.assertAccountAdmission?.(box.current);
          } catch (error) {
            if (rejectAccountAdmission(error, provisionalSessionId, undefined, atomicIntentId)) {
              stallRedCardWithheld = true;
              return;
            }
            throw error;
          }
          healedCreateIntents.add(atomicIntentId);
          stallRedCardWithheld = true;
          const exceptId = box.current;
          const previous = runner;
          // One shared terminal surface for every way the rescue can fail
          // AFTER the original receipt was intercepted (the phone is still
          // waiting — never leave the intent unsettled).
          const failTerminal = () =>
            emitCreateTurnTerminal(provisionalSessionId, atomicIntentId);
          void Promise.resolve(
            deps.healMuteManagedDaemon({
              otherManagedTurnsActive: otherManagedTurnsActive(exceptId),
            }),
          )
            .then((result) => {
              // The heal is ASYNC with a multi-second window (daemon kill +
              // restart + socket poll). Re-validate before resurrecting:
              // - record gone → detach/stopRemote during the window; that IS
              //   the semantic end, do not respawn anything.
              // - record holds a DIFFERENT intent, or a NEW runner took the
              //   registry slot → a re-entrant create/send owns this session
              //   now; settle the old intent, never overwrite the live runner.
              const atomicSend = atomicSendBySession.get(provisionalSessionId);
              if (!atomicSend) return;
              if (
                atomicSend.controlled || atomicSend.requestId !== atomicIntentId ||
                (runners.has(exceptId) && runners.get(exceptId) !== previous)
              ) {
                failTerminal();
                return;
              }
              if (runners.get(exceptId) === previous) {
                stopRunner(previous);
                runners.delete(exceptId);
              }
              let retry: SessionRunner | undefined;
              try {
                retry = makeRunner(
                  provisionalSessionId,
                  canonicalCwd,
                  approvalMode,
                  effort,
                  model,
                  true,
                  atomicIntentId,
                  serviceTier,
                  { preferStdio: result !== "restarted" },
                );
              } catch (error) {
                // A reserve/ownership throw must never escape as an
                // unhandledRejection — that shuts the whole bridge down.
                if (rejectAccountAdmission(error, provisionalSessionId, undefined, atomicIntentId)) return;
                failTerminal();
                return;
              }
              if (retry) {
                retry.send(atomicSend.content, atomicSend.requestId);
                return;
              }
              failTerminal();
            })
            .catch(() => {
              failTerminal();
            });
          return;
        }
        if (
          deps.engine === "codex" &&
          frame.type === "event" &&
          frame.kind === "send_receipt" &&
          receiptPayload?.ok !== true &&
          receiptError === "desktop_thread_not_open" &&
          !admissions.has(receiptKey(box.current, receiptRequestId)) &&
          !admissions.has(receiptKey(provisionalSessionId, receiptRequestId)) &&
          receiptRequestId
        ) {
          // The engine-select child deliberately withholds its result_error
          // for a not-open miss — the failover owns the outcome. Whenever the
          // failover cannot run (already spent on this requestId, no matching
          // in-flight send, or the managed respawn threw), reproduce the exact
          // pre-failover surface here: failure receipt + the red card.
          const failClosed = () => {
            forward(box.current, frame);
            deps.send({
              type: "cc_event",
              sessionId: box.current,
              kind: "result_error",
              payload: { errors: [CODEX_DESKTOP_MISS_RED_CARD] },
            });
          };
          const pending = lastSendBySession.get(box.current);
          if (
            pending && !pending.controlled &&
            pending.requestId === receiptRequestId &&
            !failedOverSends.has(receiptRequestId)
          ) {
            failedOverSends.add(receiptRequestId);
            try {
              deps.forceManagedRuntime?.(box.current);
            } catch (error) {
              if (!rejectAccountAdmission(error, box.current, receiptRequestId)) failClosed();
              return;
            }
            const sid = box.current;
            const previous = runner;
            if (runners.get(sid) === previous) {
              stopRunner(previous);
              runners.delete(sid);
            }
            const meta = sessionMeta.get(sid);
            let retry: SessionRunner | undefined;
            try {
              retry = makeRunner(
                sid,
                pending.cwd,
                meta?.approvalMode ?? pending.approvalMode,
                meta?.effort ?? pending.effort,
                meta?.model ?? pending.model,
                false,
                undefined,
                meta?.serviceTier ?? pending.serviceTier,
              );
            } catch (error) {
              // A reserve/ownership throw must never escape — it would shut
              // the whole bridge down via unhandledRejection.
              if (rejectAccountAdmission(error, sid, receiptRequestId)) return;
              retry = undefined;
            }
            if (retry) {
              retry.send(pending.content, pending.requestId);
              return;
            }
          }
          failClosed();
          return;
        }
        if (
          stallRedCardWithheld &&
          frame.type === "event" &&
          frame.kind === "result_error" &&
          (
            (frame.payload as { errors?: unknown[] } | undefined)?.errors ?? []
          ).includes(CODEX_STALL_RED_CARD)
        ) {
          // The adapter emits this red card synchronously right after the
          // intercepted stall receipt; swallow exactly one copy while the
          // rescue decides. failTerminal re-emits it on terminal loss.
          stallRedCardWithheld = false;
          return;
        }
        if (frame.type === "event" && frame.kind === "send_receipt" && receiptRequestId) {
          forgetPendingCodexSend(box.current, receiptRequestId);
          const rKey = popRunnerSendKey(box.current, receiptRequestId);
          if (rKey) settleSendKey(rKey, receiptPayload?.ok === true ? "accepted" : (receiptPayload as Record<string, unknown>)?.safeToRetry === true || receiptError === "not_attached" ? "retryable" : "unconfirmed");
        }
        // system_init must use the provisional encryption key before that key
        // moves. Always finish adoption, even when publication fails; otherwise
        // the first turn can succeed while every canonical continuation fails.
        try {
          // A guarded create emits a single receipt under the provisional key, including after adoption.
          const guardedCreateReceipt = frame.type === "event" && frame.kind === "send_receipt" &&
            atomicIntentId && receiptRequestId === atomicIntentId && admissions.has(receiptKey(provisionalSessionId, atomicIntentId));
          if (!guardedCreateReceipt) forward(box.current, frame);
          rememberLiveStatus(box.current, frame);
        } finally {
          if (
            box.current === provisionalSessionId &&
            frame.type === "event" &&
            frame.kind === "system_init"
          ) {
            const real = (frame.payload as Record<string, unknown> | undefined)
              ?.session_id;
            if (typeof real === "string" && real) {
              const oldId = box.current;
              canonicalSessionId = real;
              rekey(oldId, real);
              deps.onSessionRekey?.(oldId, real);
              // Re-point the device-tool MCP proxy at the real session id so its
              // calls reach the phone's SSE subscription (which moves to the real
              // id after system_init). Config file path stays stable; only the
              // routed NEXTING_SESSION_ID changes.
              runner.rewriteMcpRoute(real);
              try {
                deps.onSessionCreated?.(real);
              } catch {
                // Security/bootstrap publication is retried by the normal
                // snapshot loop; never break session adoption here.
              }
            }
          }
        }
        if (
          atomicIntentId &&
          !atomicReceiptSent &&
          frame.type === "event" &&
          frame.kind === "send_receipt" &&
          (frame.payload as { requestId?: unknown } | undefined)?.requestId ===
            atomicIntentId
        ) {
          atomicReceiptSent = true;
          // The intent is settled (ok or terminal failure) — consume the
          // rescue bookkeeping so a later detach/exit of this long-lived
          // session never re-settles a message that already reached the phone.
          atomicSendBySession.delete(box.current);
          healedCreateIntents.delete(atomicIntentId);
          const payload = frame.payload as {
            ok?: unknown;
            error?: unknown;
          };
          const routeEvidence = deps.runtimeRouteEvidence?.(box.current);
          deps.send({
            type: "cc_event",
            sessionId: provisionalSessionId,
            kind: "create_turn_receipt",
            payload: {
              intentId: atomicIntentId,
              ok: payload.ok === true,
              ...(payload.error === "session_busy" ? { safeToRetry: true } : {}),
              ...(admissions.has(receiptKey(provisionalSessionId, atomicIntentId)) && typeof receiptPayload?.turnId === "string"
                ? { turnId: receiptPayload.turnId } : {}),
              ...(canonicalSessionId ? { canonicalSessionId } : {}),
              ...(typeof payload.error === "string"
                ? { error: payload.error }
                : {}),
              ...(routeEvidence ? { routeEvidence } : {}),
            },
          });
        }
        // Feed runtime ownership AFTER a possible new→canonical rekey, so the
        // lease and frame always use the same stable thread id. A completed
        // term_turn clears activeTurn before the handoff check below.
        deps.onRuntimeFrame?.(box.current, frame);
        if (
          frame.type === "event" &&
          frame.kind === "term_turn"
        ) {
          if (runners.get(box.current) !== runner) return;
          if (deps.engine !== "codex") claudeTurnWorkspaces.set(box.current, canonicalCwd);
          const running =
            (frame.payload as { running?: unknown } | undefined)?.running ===
            true;
          const continued =
            (frame.payload as { continued?: unknown } | undefined)
              ?.continued === true;
          if (running) {
            const started = !runningTurns.has(box.current);
            runningTurns.add(box.current);
            if (started) {
              try {
                deps.onManagedTurnStart?.(box.current, canonicalCwd);
              } catch {
                // Local indexing must not interrupt the runner.
              }
            }
          } else if (!continued) {
            runningTurns.delete(box.current);
            try {
              deps.onManagedTurnComplete?.(box.current);
            } catch {
              // Viewer notify is best-effort. Never break the send lease.
            }
          }
        }
        // Hand a phone-created session to the desktop after a completed turn.
        // The rollout now has content, so the desktop can resume+index it. A
        // successful handoff must also release this fallback runner; otherwise
        // iOS's attach-before-send loop keeps reusing the shadow app-server and
        // every later phone turn remains invisible in the desktop GUI.
        if (
          isNew &&
          !desktopHandoffEvaluated &&
          box.current !== provisionalSessionId &&
          !owned.has(box.current) &&
          frame.type === "event" &&
          frame.kind === "term_turn" &&
          (frame.payload as { running?: unknown } | undefined)?.running ===
            false &&
          (frame.payload as { continued?: unknown } | undefined)?.continued !==
            true
        ) {
          desktopHandoffEvaluated = true;
          let handedOff = false;
          let handoff:
            | {
                handedOff: boolean;
                decision: {
                  route: string;
                  reasonCode: string;
                  safeToRetry: boolean;
                  blockers?: string[];
                };
              }
            | undefined;
          try {
            const result = deps.onNewSessionReady?.(box.current);
            if (result === true) {
              handedOff = true;
            } else if (result && typeof result === "object") {
              handoff = result;
              handedOff = result.handedOff;
            }
          } catch {
            // Desktop registration is best-effort. Keep the fallback owner so a
            // failed handoff never breaks continued phone-only operation.
          }
          if (handedOff) {
            if (runners.get(box.current) === runner) {
              runners.delete(box.current);
              owned.delete(box.current);
              forgetSendBookkeeping(box.current);
              stopRunner(runner);
            }
          } else if (handoff) {
            deps.send({
              type: "cc_event",
              sessionId: box.current,
              kind: "runtime_route",
              payload: {
                route: "managed",
                reasonCode: handoff.decision.reasonCode,
                blockers: handoff.decision.blockers ?? [],
                safeToRetry: handoff.decision.safeToRetry,
              },
            });
          }
        }
      },
      onError: (err) => {
        if (runnerFailed || runners.get(box.current) !== runner) return;
        runnerFailed = true;
        // Correlate launch rejection to every waiting continuation. A banner
        // alone leaves Cloud /send (and the phone bubble) waiting for a receipt.
        const safeToRetry = ["ENOENT", "EACCES", "ENOEXEC"].includes(
          (err as NodeJS.ErrnoException).code ?? "");
        const pendingIds = pendingCodexSendIds.get(box.current);
        pendingCodexSendIds.delete(box.current);
        for (const requestId of pendingIds ?? []) {
          const rKey = popRunnerSendKey(box.current, requestId);
          if (rKey) settleSendKey(rKey, safeToRetry ? "retryable" : "unconfirmed");
          deps.send({
            type: "cc_event", sessionId: box.current, kind: "send_receipt",
            payload: { requestId, ok: false,
              error: safeToRetry ? "spawn_failed" : "process_error_unconfirmed", safeToRetry },
          });
        }
        // Codex delivery is already owned by the message receipt. Do not also
        // paint a global process/path error over that same message. Keep the
        // diagnostic on the computer; attach/active-turn failures without a
        // waiting receipt still need to end the phone's working state.
        const hasCodexReceipt = deps.engine === "codex" &&
          (Boolean(pendingIds?.size) || Boolean(atomicIntentId && !atomicReceiptSent));
        if (deps.engine === "codex") {
          console.error("[attach-manager] Codex runner error:", err.message);
        }
        if (!hasCodexReceipt) {
          deps.send({
            type: "cc_event",
            sessionId: box.current,
            kind: "result_error",
            payload: {
              errors: [deps.engine === "codex"
                ? "Codex 暂时不可用，请稍后重试。"
                : `无法启动 ${engineName} 会话进程：${err.message}`],
            },
          });
        }
        if (atomicIntentId && !atomicReceiptSent) {
          atomicReceiptSent = true;
          // The spawn_failed receipt IS the settlement — consume the rescue
          // mark so settleHealedIntent below cannot emit a second receipt
          // with a different error.
          healedCreateIntents.delete(atomicIntentId);
          atomicSendBySession.delete(box.current);
          deps.send({
            type: "cc_event",
            sessionId: provisionalSessionId,
            kind: "create_turn_receipt",
            payload: {
              intentId: atomicIntentId,
              ok: false,
              error: "spawn_failed",
            },
          });
        }
        if (runners.get(box.current) === runner) {
          runners.delete(box.current);
          owned.delete(box.current);
          settleHealedIntent(box.current);
          forgetSendBookkeeping(box.current);
          stopRunner(runner);
        }
      },
      onExit: (code, signal) => {
        // EVERY unexpected exit gets reported — not just non-zero codes. A
        // clean exit (code 0) and a signal kill (code null) used to be silent,
        // leaving the phone spinning "working" on a process that no longer
        // exists. Only intentional stops (detach/shutdown/reconnect cleanup)
        // stay quiet.
        if (!stopping.has(runner) && deps.engine !== "codex") {
          const msg =
            code && code !== 0
              ? `会话进程意外退出（code ${code}）。`
              : signal
                ? `会话进程被终止（${signal}）。发送消息会自动重启会话。`
                : `会话进程已退出。发送消息会自动重启会话。`;
          deps.send({
            type: "cc_event",
            sessionId: box.current,
            kind: "result_error",
            payload: { errors: [msg] },
          });
        }
        // A released fallback can emit exit after its desktop replacement was
        // already installed under the same id. Never delete that newer runner.
        if (runners.get(box.current) === runner) {
          runners.delete(box.current);
          owned.delete(box.current);
          settleHealedIntent(box.current);
          forgetSendBookkeeping(box.current);
        }
      },
    });
    runners.set(sessionId, runner);
    idBox.set(runner, box);
    controlledRequests.set(runner, controlledIds);
    // A model switch issued while the session had no live process applies now.
    // Claude: writes a set_model control_request after the initialize handshake;
    // Codex: the adapter stashes it for the next turn. Either way the phone's
    // earlier optimistic echo becomes true here.
    const pend = pendingModel.get(sessionId);
    if (pend) {
      pendingModel.delete(sessionId);
      runner.setModel(pend.model, pend.effort, pend.serviceTier);
    }
    return runner;
  }

  /** Returns true when the attach was REFUSED and a user-visible error was
   * already sent (callers must not emit a second, misleading error). */
  function attach(
    sessionId: string,
    cwd: string,
    approvalMode?: string,
    effort?: string,
    model?: string,
    serviceTier?: string,
  ): boolean {
    rememberSessionMeta(
      sessionId,
      cwd,
      approvalMode,
      effort,
      model,
      serviceTier,
    );
    if (runners.has(sessionId)) {
      // Already attached (incl. local shell) — reuse.
      return false;
    }
    // A Nexting-owned pty already runs this Claude session. A `--print`
    // runner beside it would be a second Claude writing the same jsonl.
    if (ptyTermsFor(sessionId).length > 0) return false;
    if (deps.allowRemoteAttach === false) {
      deps.send({
        type: "cc_event",
        sessionId,
        kind: "result_error",
        payload: {
          errors: [
            "Claude Code 手机发送必须进入这台 Mac 上的实时 PTY 壳；不会启动 headless Claude。请打开一个实时会话后重试。",
          ],
        },
      });
      return true;
    }
    if (remoteRunnerCount() >= MAX_REMOTE_RUNNERS) {
      sendCapRefusal(sessionId);
      return true;
    }
    makeRunner(sessionId, cwd, approvalMode, effort, model, false, undefined, serviceTier);
    return false;
  }

  function observeTurn(
    sessionId: string,
    turnId: string,
    status: string,
  ): void {
    if (!["interrupted", "completed", "failed"].includes(status)) return;
    for (const [requestId, pending] of interruptRequests) {
      if (
        pending.sessionId !== sessionId ||
        pending.expectedTurnId !== turnId ||
        pending.terminal
      )
        continue;
      pending.terminal = {
        ok: true,
        cancelled: status === "interrupted",
        state: status === "interrupted" ? "interrupted" : "finished",
      };
      deps.send({
        type: "cc_event",
        sessionId,
        kind: "interrupt_receipt",
        payload: { requestId, expectedTurnId: turnId, ...pending.terminal },
      });
    }
  }

  const interruptRequests = new Map<
    string,
    {
      sessionId: string;
      expectedTurnId?: string;
      result: Promise<Record<string, unknown>>;
      terminal?: Record<string, unknown>;
    }
  >();
  /** Claude Stop routes, in order: hosted client, managed runner, Nexting
   * pty, official TUI window. Null = superseded by a newer network binding. */
  async function interruptClaudeTurn(
    m: InterruptMsg,
  ): Promise<ClaudeInterruptOutcome | null> {
    if (deps.interruptHosted && (await deps.interruptHosted(m.sessionId)))
      return { state: "interrupted", route: "desktop" };
    // Hosted lookup is asynchronous; a replaced session network must not
    // let its old interrupt fall through to a newly bound managed child.
    if (!isNetworkExecutionCurrent(m)) return null;
    const runner = runners.get(m.sessionId);
    if (runner) {
      return runner.cancel()
        ? { state: "interrupted", route: "managed" }
        : { state: "not_running", route: "managed" };
    }
    const pty = await deps.interruptPty?.(m.sessionId, m);
    if (pty) return pty;
    if (!isNetworkExecutionCurrent(m)) return null;
    const live = liveClaudeHarness(m.sessionId);
    if (!live) return { state: "not_running" };
    // Keep the status scraper off the clipboard while we read/press.
    const hadWatch = officialTuiWatches.has(m.sessionId);
    const watchStopped = stopOfficialTuiWatch(m.sessionId);
    if (watchStopped) await watchStopped;
    if (!isNetworkExecutionCurrent(m)) return null;
    let response: OfficialTuiTaskResult;
    try {
      response = await runTuiTask(
        { kind: "interrupt", sessionId: m.sessionId, pid: live.pid },
        { signal: new AbortController().signal },
      );
    } catch {
      // The worker may have pressed Esc before it died or timed out.
      response = {};
    }
    // Resume the scraper so the phone sees the official window's new state.
    if (hadWatch && !cancelledTuiWatches.has(m.sessionId))
      watchOfficialTuiStatus(m.sessionId, deps.send, undefined, live.pid);
    return (
      response.interrupt ?? {
        state: "unproven",
        route: "official_tui",
        error: "interrupt_unconfirmed",
      }
    );
  }

  async function interruptSession(m: InterruptMsg): Promise<void> {
    if (deps.engine !== "codex") {
      const answer = questionOperations.get(m.sessionId);
      if (answer) { answer.controller.abort(); await answer.pending.catch(() => undefined); }
      let outcome: ClaudeInterruptOutcome | null;
      try {
        outcome = await interruptClaudeTurn(m);
      } catch (error) {
        outcome = {
          state: "failed",
          error: error instanceof Error ? error.message : "interrupt_failed",
        };
      }
      // A replaced session network must not answer for the new binding.
      if (!outcome) return;
      deps.send({
        type: "cc_event",
        sessionId: m.sessionId,
        kind: "interrupt_receipt",
        payload: { requestId: m.requestId, ...claudeInterruptReceipt(outcome) },
      });
      return;
    }
    const requestId = typeof m.requestId === "string" ? m.requestId : "";
    const prior = interruptRequests.get(requestId);
    const emit = (payload: Record<string, unknown>) =>
      deps.send({
        type: "cc_event",
        sessionId: m.sessionId,
        kind: "interrupt_receipt",
        payload: {
          requestId,
          ...(m.expectedTurnId ? { expectedTurnId: m.expectedTurnId } : {}),
          ...payload,
        },
      });
    if (
      !requestId ||
      (prior &&
        (prior.sessionId !== m.sessionId ||
          prior.expectedTurnId !== m.expectedTurnId))
    ) {
      emit({
        ok: false,
        cancelled: false,
        state: "rejected",
        error: "request_id_conflict",
      });
      return;
    }
    if (prior) {
      const result = await prior.result;
      emit(prior.terminal ?? result);
      return;
    }
    // Bound memory without evicting dispatched IDs: once exhausted fail closed.
    if (interruptRequests.size >= 4096) {
      emit({
        ok: false,
        cancelled: false,
        state: "rejected",
        error: "request_capacity",
      });
      return;
    }
    const result = (async (): Promise<Record<string, unknown>> => {
      try {
        if (!m.expectedTurnId)
          return {
            ok: false,
            cancelled: false,
            state: "rejected",
            error: "missing_expected_turn_id",
          };
        if (
          deps.interruptHosted &&
          (await deps.interruptHosted(m.sessionId, m.expectedTurnId))
        ) {
          return {
            ok: true,
            cancelled: false,
            state: "accepted",
            route: "desktop",
          };
        }
        if (runners.get(m.sessionId)?.cancelExpectedTurn(m.expectedTurnId))
          return {
            ok: true,
            cancelled: false,
            state: "accepted",
            route: "managed",
          };
        return {
          ok: false,
          cancelled: false,
          state: "rejected",
          error: "turn_mismatch",
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "interrupt_failed";
        if (
          message === "turn_finished" ||
          message === "turn_already_interrupted"
        )
          return {
            ok: true,
            cancelled: message === "turn_already_interrupted",
            state:
              message === "turn_already_interrupted"
                ? "interrupted"
                : "finished",
          };
        const uncertain =
          error instanceof Error &&
          error.name === "DesktopDispatchUnconfirmedError";
        const known = [
          "missing_expected_turn_id",
          "observation_unavailable",
          "turn_mismatch",
        ];
        return {
          ok: false,
          cancelled: false,
          state: uncertain ? "unconfirmed" : "rejected",
          error: uncertain
            ? "dispatch_unconfirmed"
            : known.includes(message)
              ? message
              : "interrupt_failed",
        };
      }
    })();
    interruptRequests.set(requestId, {
      sessionId: m.sessionId,
      expectedTurnId: m.expectedTurnId,
      result,
    });
    const accepted = await result;
    emit(interruptRequests.get(requestId)?.terminal ?? accepted);
  }

  function dispatchCodexSend(m: SendMsg): void | Promise<void> {
    const sendKey = sendRequestKey(senderOf(m), m.sessionId, m.requestId), state = { sendKey, handedOff: false };
    let asyncPending = false;
    const finalize = (): void => {
      if (state.handedOff && (!sendKey || seenSendRequests.get(sendKey) !== "pending")) return;
      if (!state.handedOff) { forgetPendingCodexSend(m.sessionId, m.requestId); releasePendingSend(m); }
      else if (![...runnerSendKeys.values()].some((l) => l.some((x) => x.key === sendKey))) settleSendKey(sendKey, "unconfirmed");
    };
    try {
      const leased = sendThroughRunner(m, state);
      if (leased && typeof (leased as Promise<void>).then === "function") { asyncPending = true; return Promise.resolve(leased).finally(finalize); }
    } finally { if (!asyncPending) finalize(); }
  }

  function sendThroughRunner(m: SendMsg, state = { sendKey: sendRequestKey(senderOf(m), m.sessionId, m.requestId), handedOff: false }): void | Promise<void> {
    const meta = sessionMeta.get(m.sessionId);
    const localMode = m.localOrigin === "nexting-shell" ? m.approvalMode ?? "on-request" : undefined;
    // A Codex started here gets the mode chosen for the session. A local
    // message asks first, unless that mode asks even more often.
    const startMode = meta?.approvalMode === "on-failure" ? meta.approvalMode : localMode ?? meta?.approvalMode;
    // Without a mode Codex runs with full access, so a rescue that replaces
    // this session's runner must also know that a local message asks first.
    const approvalMode = runners.has(m.sessionId) ? meta?.approvalMode ?? localMode : startMode;
    if (deps.engine === "codex" && m.requestId) {
      const pending = pendingCodexSendIds.get(m.sessionId) ?? new Set<string>();
      pending.add(m.requestId);
      pendingCodexSendIds.set(m.sessionId, pending);
    }
    lastSendBySession.set(m.sessionId, {
      controlled: !!m.admissionPrecondition,
      requestId: m.requestId,
      content: m.content,
      cwd: m.cwd || meta?.cwd || "",
      ...(approvalMode ? { approvalMode } : {}),
      ...(meta?.effort ? { effort: meta.effort } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.serviceTier ? { serviceTier: meta.serviceTier } : {}),
    });
    let r = runners.get(m.sessionId);
    let attachRefused = false;
    let attachCwd = m.cwd;
    if (
      r &&
      deps.engine === "codex" &&
      !owned.has(m.sessionId) &&
      !runningTurns.has(m.sessionId) &&
      [...(pendingCodexSendIds.get(m.sessionId) ?? [])].every((id) => id === m.requestId) &&
      deps.desktopOwnerLost?.(m.sessionId) === true
    ) {
      // A Desktop runner outlives a Codex App restart. The thread is now
      // unhosted, so re-route before dispatch instead of letting the App
      // refuse it and the Desktop→managed rescue fail closed.
      stopRunner(r);
      runners.delete(m.sessionId);
      r = undefined;
      attachCwd = m.cwd || meta?.cwd;
    }
    if (
      !r &&
      deps.allowRemoteAttach !== false &&
      typeof attachCwd === "string" &&
      attachCwd.length > 0
    ) {
      try { attachRefused = attach(m.sessionId, attachCwd, startMode); }
      catch (error) { return cleanupFailedLaunch(m, error); }
      r = runners.get(m.sessionId);
    }
    if (!r) {
      forgetPendingCodexSend(m.sessionId, m.requestId);
      // No live runner. Two responses:
      //  1. A failure receipt so the cloud's /send answers
      //     delivered:false in-band instead of leaving a silent "已发送".
      //  2. A human-readable result_error — engine-specific (below).
      if (m.requestId) {
        deps.send({
          type: "cc_event",
          sessionId: m.sessionId,
          kind: "send_receipt",
          payload: {
            requestId: m.requestId,
            ok: false,
            error: "not_attached",
          },
        });
      }
      // The result_error message is engine-specific — the two cases mean
      // different things:
      //
      // - Remote-attach engines (Codex): a resume with no runner means the
      //   session's rollout isn't on the currently-bound computer. The
      //   English "session not found" prefix is LOAD-BEARING — the phone's
      //   unresumable-session detector matches it and self-heals (forgets
      //   the foreign session, shows an actionable cross-device notice).
      //   This is the real symptom when the 1:1 binding moved machines.
      //   Platform-neutral wording (this bridge runs on Mac AND Windows).
      //
      // - Non-remote-attach engines (Claude Code, allowRemoteAttach=false):
      //   the session IS on this computer, it just has no live PTY shell.
      //   It must NOT carry the "session not found" marker — self-healing
      //   away a perfectly resumable local session would be wrong. Tell the
      //   user to open a live terminal session instead.
      //
      // - Cap-refused auto-attach: attach() already sent the accurate
      //   "too many sessions" error; a second generic one would mislead.
      if (attachRefused) return;
      const errors =
        deps.allowRemoteAttach === false
          ? [
              "Claude Code 手机发送需要这台电脑上的实时终端会话（不会启动 headless Claude）。请打开一个实时会话后重试。",
            ]
          : [
              "session not found on this computer (no live process). 该会话在当前连接的电脑上没有运行中的进程——它可能在你的另一台电脑上。请重新打开该会话，或在这台电脑上新建会话。",
            ];
      deps.send({
        type: "cc_event",
        sessionId: m.sessionId,
        kind: "result_error",
        payload: { errors },
      });
      return;
    }
    return dispatchAfterLease(m.sessionId, m, () => {
      const sid = idBox.get(r!)?.current ?? m.sessionId;
      if (runners.get(sid) !== r || !isNetworkExecutionCurrent(m)) return;
      const markHandoff = () => { state.handedOff = true; if (deps.engine === "codex" && m.requestId) enqueueRunnerSendKey(idBox.get(r!)?.current ?? sid, m.requestId, state.sendKey); };
      const acceptPrint = () => { if (deps.engine !== "codex") { settleSendKey(state.sendKey, "accepted"); if (m.requestId) deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: true } }); } };
      if (m.admissionPrecondition && m.requestId) controlledRequests.get(r!)?.add(m.requestId);
      const outcome = r!.send(m.content, m.requestId, () => isNetworkExecutionCurrent(m) && runners.get(idBox.get(r!)?.current ?? sid) === r, markHandoff,
        m.admissionPrecondition || m.idleOnly ? () => admitSend(m, true) : undefined,
        m.admissionPrecondition ? (current, register) => confirmNativeWrite(m, r!, current, register) : m.idleOnly ? () => admitSend(m) : undefined,
        admissions.get(receiptKey(m.sessionId, m.requestId))?.correlation);
      if (outcome && typeof (outcome as Promise<unknown>).then === "function") {
        return (outcome as Promise<"dispatched" | "skipped" | "error">).then((status) => {
          if (status === "dispatched") acceptPrint();
          else {
            if (status === "skipped") {
              state.handedOff = false;
              reportControlledFailure(m);
            }
            dropRunnerSendKey(state.sendKey);
            forgetPendingCodexSend(idBox.get(r!)?.current ?? sid, m.requestId);
            if (status === "error") settleSendKey(state.sendKey, "unconfirmed");
          }
        });
      }
      markHandoff(); acceptPrint();
    });
  }

  function liveClaudeHarness(sessionId: string): { pid: number; cwd?: string } | null {
    if (deps.engine === "codex") return null;
    if (deps.liveHarness) return deps.liveHarness(sessionId);
    return loadLiveHarnessSessions(defaultHarnessSessionsDir(), (pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }).filter((row) => row.sessionId === sessionId)
      .find((row) => !isPrintRunnerCommand(commandForPid(row.pid))) ?? null;
  }

  function ptyTermsFor(sessionId: string): string[] {
    if (deps.engine === "codex" || !deps.sendPtyInput) return [];
    return deps.ptyTermsForSession?.(sessionId) ?? [];
  }

  // Interactive keystrokes cannot be fenced at the native writer.
  function refuseControlledInjection(m: SendMsg) {
    if (!m.admissionPrecondition) return false;
    settleSend(m, "retryable");
    deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt",
      payload: { requestId: m.requestId, ok: false, error: "not_attached" } });
    return true;
  }

  /** The session lives in a Nexting-owned pty: type it there exactly like a
   * phone `/cc/term/input`. Holds this session's FIFO until the input_ack
   * (or the term closing) so queued sends never interleave. */
  async function sendThroughPty(
    m: SendMsg,
    termId: string,
    queue: TuiQueue,
    transportFenced: boolean,
  ): Promise<void> {
    if (refuseControlledInjection(m)) return;
    const frame = {
      type: "cc_term_input" as const,
      termId,
      sessionId: m.sessionId,
      data: `${m.content.replace(/\r+$/g, "")}\r`,
      ...(m.requestId ? { requestId: m.requestId } : {}),
    };
    // Carry only the transport's session-network fence, exactly as a phone
    // /cc/term/input does: a shim without fence support refuses any fenced
    // frame (network_fence_unsupported), so an unfenced send must stay
    // unfenced. The queue's own abort is checked once, at dispatch start,
    // which is synchronous with this write.
    if (transportFenced) inheritNetworkExecutionFence(m, frame);
    const receipt = deps.sendPtyInput!(frame);
    const outcome = await Promise.race([
      receipt,
      abortableDelay(PTY_INPUT_RECEIPT_WAIT_MS, queue.controller.signal),
    ]);
    if (outcome?.ok === true) settleSend(m, "accepted");
    else if (outcome && !outcome.ok) settleSend(m, "retryable");
    else settleSend(m, "unconfirmed");
  }

  function rejectPtyAmbiguous(m: SendMsg): void {
    settleSend(m, "retryable");
    deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, error: "pty_ambiguous", safeToRetry: true } });
    deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "result_error", payload: { errors: [PTY_AMBIGUOUS_MESSAGE], ...(m.requestId ? { requestId: m.requestId } : {}) } });
  }

  function dispatchClaudeSend(m: SendMsg, queue: TuiQueue): void | Promise<void> {
    if (queue.controller.signal.aborted || !isNetworkExecutionCurrent(m)) { releasePendingSend(m); return; }
    const transportFenced = getNetworkExecutionFence(m) !== undefined;
    bindNetworkExecutionFence(m, () => !queue.controller.signal.aborted);
    cancelledTuiWatches.delete(m.sessionId);
    // Nexting's own pty (phone new/resume, Next create) is checked before the
    // official-window registry: the pty's claude also writes
    // ~/.claude/sessions/<pid>.json, but it has no Ghostty/iTerm window, and
    // before that file exists a --print runner would fork a second Claude.
    const ptyTerms = ptyTermsFor(m.sessionId);
    const live = ptyTerms.length ? null : liveClaudeHarness(m.sessionId);
    if ((ptyTerms.length || live) && refuseControlledInjection(m)) return;
    if (ptyTerms.length > 1) { rejectPtyAmbiguous(m); return; }
    if (ptyTerms.length === 1) {
      // Same rule as the official window: never type into an open question
      // or over leftover input; nothing typed, so the phone may retry.
      const blocked = officialTuiWatches.get(m.sessionId)?.question || questionOperations.has(m.sessionId)
        ? "question"
        : deps.ptyInputBlocker?.(ptyTerms[0]) ?? null;
      if (blocked === "question") {
        settleSend(m, "retryable");
        deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, error: "question_requires_answer", safeToRetry: true } });
        return;
      }
      if (blocked === "composer-dirty") { rejectLiveTuiMiss(m, "composer-dirty"); return; }
      return sendThroughPty(m, ptyTerms[0], queue, transportFenced);
    }
    if (!live) {
      deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "tui_inject", payload: { status: "miss", reason: "no-live-tui", typed: false } });
      return dispatchCodexSend(m);
    }
    if (officialTuiWatches.get(m.sessionId)?.question || questionOperations.has(m.sessionId)) {
      settleSend(m, "retryable");
      deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, error: "question_requires_answer", safeToRetry: true } });
      return;
    }
    const watchStopped = stopOfficialTuiWatch(m.sessionId);
    return (async () => {
      const input = { text: m.content, cwd: live.cwd || m.cwd, pid: live.pid, sessionId: m.sessionId };
      const attempt = async (): Promise<OfficialTuiTaskResult> => {
        try {
          if (deps.injectLiveTui) {
            const raw = await deps.injectLiveTui(input);
            return { result: typeof raw === "boolean"
              ? raw ? { status: "delivered", proof: "cli-jsonl" } : { status: "miss", reason: "unproven", typed: false }
              : raw };
          }
          return await runTuiTask({ kind: "inject", ...input }, { signal: queue.controller.signal });
        } catch {
          // A timeout/crash may follow typing. It cannot authorize replay.
          return { result: { status: "miss", reason: "unproven", typed: true } };
        }
      };
      if (watchStopped) await watchStopped;
      if (queue.controller.signal.aborted || !isNetworkExecutionCurrent(m)) { releasePendingSend(m); return; }
      if (refuseControlledInjection(m)) return;
      let response = await attempt();
      // Nothing reached the terminal and Ghostty only looked slow: a busy
      // moment must not become the person's error. One later attempt, after
      // the helper's liveness interval, asks Ghostty again before giving up.
      if (isRetryableAutomationMiss(response.result)) {
        await abortableDelay(TUI_AUTOMATION_RETRY_MS, queue.controller.signal);
        if (queue.controller.signal.aborted || !isNetworkExecutionCurrent(m)) {
          settleSend(m, "retryable");
          return;
        }
        if (refuseControlledInjection(m)) return;
        response = await attempt();
      }
      if (queue.controller.signal.aborted || !isNetworkExecutionCurrent(m)) {
        settleSend(m, "unconfirmed");
        return;
      }
      const raw = response.result ?? { status: "miss", reason: "unproven", typed: true };
      const outcome: TuiInjectResult = raw.status === "miss" && typeof raw.typed !== "boolean"
        ? { ...raw, typed: raw.reason === "unproven" || raw.reason === "wrong-window" } : raw;
      deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "tui_inject", payload: outcome });
      if (outcome.status === "delivered") {
        settleSend(m, "accepted");
        if (m.requestId) deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: true } });
      }
      if (shouldWatchOfficialTuiStatus(outcome) && !deps.injectLiveTui && queue.pending.length === 0 && !cancelledTuiWatches.has(m.sessionId)) {
        watchOfficialTuiStatus(m.sessionId, deps.send, response.target, live.pid);
      }
      // A live official TUI owns this conversation. Nothing was typed, so a
      // `--print --resume` here would fork a second, invisible Claude writing
      // the same jsonl. Refuse with the reason; the phone can retry.
      if (isUntypedMiss(outcome)) rejectLiveTuiMiss(m, outcome.reason);
      else if (outcome.status === "miss") settleSend(m, "unconfirmed");
    })();
  }

  function rejectLiveTuiMiss(m: SendMsg, reason: TuiInjectMiss): void {
    settleSend(m, "retryable");
    deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, error: `tui_${reason}`, safeToRetry: true } });
    deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "result_error", payload: { errors: [liveTuiMissMessage(reason)], ...(m.requestId ? { requestId: m.requestId } : {}) } });
  }

  function queueClaudeSend(m: SendMsg): void {
    const current = tuiQueues.get(m.sessionId);
    if (current) { current.pending.push(m); return; }
    const queue: TuiQueue = { controller: new AbortController(), pending: [m] };
    tuiQueues.set(m.sessionId, queue);
    const drain = () => {
      if (tuiQueues.get(m.sessionId) !== queue) return;
      if (queue.controller.signal.aborted) {
        tuiQueues.delete(m.sessionId);
        // Abort settles only after the old worker exits. Requests admitted by
        // the replacement socket wait here until typing cannot overlap.
        for (const next of queue.pending) queueClaudeSend(next);
        return;
      }
      const next = queue.pending.shift();
      if (!next) { tuiQueues.delete(m.sessionId); return; }
      try {
        const pending = dispatchClaudeSend(next, queue);
        if (pending) {
          void pending.catch((error) => { if (!rejectAccountMessage(error, next)) settleSend(next, "unconfirmed"); }).finally(drain);
        } else drain();
      } catch (error) {
        if (!rejectAccountMessage(error, next)) {
          settleSend(next, "unconfirmed");
          deps.send({ type: "cc_event", sessionId: next.sessionId, kind: "send_receipt", payload: { requestId: next.requestId, ok: false, error: "tui_dispatch_failed", safeToRetry: false } });
        }
        drain();
      }
    };
    drain();
  }


  return {
    handle: (msg) => {
      if (!isNetworkExecutionCurrent(msg)) return;
      if (TURN_INPUT_TYPES.has(msg.type)) lastTurnInputAt = now();
      try {
      switch (msg.type) {
        case "cc_attach": {
          const am = msg as AttachMsg;
          attach(
            am.sessionId,
            am.cwd,
            typeof am.approvalMode === "string" ? am.approvalMode : undefined,
            typeof am.effort === "string" ? am.effort : undefined,
            typeof am.model === "string" && am.model.trim()
              ? am.model.trim()
              : undefined,
            typeof am.serviceTier === "string" ? am.serviceTier : undefined,
          );
          break;
        }
        case "cc_send": {
          const m = msg as SendMsg;
          if (!admitSend(m)) break;
          const sendKey = sendRequestKey(senderOf(m), m.sessionId, m.requestId);
          if (sendKey) {
            const prior = seenSendRequests.get(sendKey);
            if (prior) {
              if (prior === "accepted") deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: true, duplicate: true } });
              else if (prior === "unconfirmed") deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, state: "unknown", safeToRetry: false, duplicate: true } });
              break;
            }
            if (!rememberSendRequest(sendKey, "pending")) {
              deps.send({ type: "cc_event", sessionId: m.sessionId, kind: "send_receipt", payload: { requestId: m.requestId, ok: false, error: "network_fence_capacity", safeToRetry: true } });
              break;
            }
          }
          if (deps.engine !== "codex") queueClaudeSend(m);
          else {
            const dispatched = dispatchCodexSend(m);
            if (dispatched) void dispatched.catch((error) => { if (!rejectAccountMessage(error, m)) settleSend(m, "unconfirmed"); });
          }
          break;
        }
        case "cc_create_turn": {
          const m = msg as CreateTurnMsg;
          if (
            !m.provisionalSessionId ||
            !m.intentId ||
            (!m.cwd && !m.admissionPrecondition) ||
            typeof m.content !== "string"
          ) {
            break;
          }
          const guard: SendMsg = { ...m, type: "cc_send", sessionId: m.provisionalSessionId, requestId: m.intentId };
          creates.add(guard);
          if (!admitSend(guard)) break;
          // Claude emits no correlated native creation ACK. Refuse before
          // launch or grant consumption instead of leaving the host waiting.
          if (guard.admissionPrecondition && deps.engine !== "codex") {
            reportControlledFailure(guard);
            break;
          }
          lastSendBySession.set(m.provisionalSessionId, {
            controlled: !!guard.admissionPrecondition,
            requestId: m.intentId,
            content: guard.content,
            cwd: m.cwd,
            ...(m.approvalMode ? { approvalMode: m.approvalMode } : {}),
            ...(m.effort ? { effort: m.effort } : {}),
            ...(m.model ? { model: m.model } : {}),
            ...(m.serviceTier ? { serviceTier: m.serviceTier } : {}),
          });
          rememberSessionMeta(
            m.provisionalSessionId,
            m.cwd,
            m.approvalMode,
            m.effort,
            m.model,
            m.serviceTier,
          );
          if (runners.has(m.provisionalSessionId)) {
            deps.send({
              type: "cc_event",
              sessionId: m.provisionalSessionId,
              kind: "create_turn_receipt",
              payload: {
                intentId: m.intentId,
                ok: false,
                error: "duplicate_provisional_session",
              },
            });
            break;
          }
          // Same resource bound as attach(): a create-turn retry storm must not
          // stack engine processes on this Mac.
          if (remoteRunnerCount() >= MAX_REMOTE_RUNNERS) {
            deps.send({
              type: "cc_event",
              sessionId: m.provisionalSessionId,
              kind: "create_turn_receipt",
              payload: {
                intentId: m.intentId,
                ok: false,
                error: "too_many_sessions",
              },
            });
            sendCapRefusal(m.provisionalSessionId);
            break;
          }
          const createRoot = admissions.get(receiptKey(m.provisionalSessionId, m.intentId))?.live.workspaceDir;
          const cwd = guard.admissionPrecondition ? authorizedCreateCwd(m.cwd, createRoot) : m.cwd;
          if (!cwd) { admitSend(guard); break; }
          let runner: SessionRunner | undefined;
          try {
            runner = makeRunner(
              m.provisionalSessionId,
              cwd,
              m.approvalMode,
              m.effort,
              m.model,
              true,
              m.intentId,
              m.serviceTier,
              guard.admissionPrecondition ? { validateCreateCwd: () =>
                isNetworkExecutionCurrent(m) && authorizedCreateCwd(m.cwd, createRoot) === cwd && admitSend(guard) } : undefined,
            );
          } catch (error) {
            cleanupFailedLaunch(guard, error);
            break;
          }
          // Only an ACCEPTED intent becomes the session's atomic send — a
          // rejected duplicate/cap refusal must not poison a rescue already in
          // flight for the original intent.
          if (runner) {
            atomicSendBySession.set(m.provisionalSessionId, {
              controlled: !!guard.admissionPrecondition,
              requestId: m.intentId,
              content: guard.content,
            });
            const currentSessionId = () => idBox.get(runner)?.current ?? m.provisionalSessionId;
            let sent = false;
            const cleanup = () => {
              const sid = currentSessionId();
              if (!guard.admissionPrecondition || sent || runners.get(sid) !== runner) return;
              runners.delete(sid);
              forgetSendBookkeeping(sid);
              reportControlledFailure(guard);
              stopRunner(runner);
            };
            const dispatch = dispatchAfterLease(m.provisionalSessionId, m, async () => {
              if (runners.get(currentSessionId()) !== runner) return;
              const status = await runner.send(guard.content, m.intentId,
                () => isNetworkExecutionCurrent(m) && runners.get(currentSessionId()) === runner, undefined,
                guard.admissionPrecondition || guard.idleOnly ? () => admitSend(guard, true) : undefined,
                guard.admissionPrecondition ? (current, register) => confirmNativeWrite(guard, runner, current, register) : guard.idleOnly ? () => admitSend(guard) : undefined,
                admissions.get(receiptKey(guard.sessionId, guard.requestId))?.correlation);
              sent = status !== "skipped";
              if (!sent) reportControlledFailure(guard);
            }, currentSessionId);
            void Promise.resolve(dispatch).then(cleanup, cleanup);
          }
          break;
        }
        case "cc_answer": {
          const m = msg as AnswerMsg;
          if (!routeMatches(m.sessionId, m.routeEvidence)) {
            rejectStaleControl(m.sessionId, m.controlRequestId, m.responseId);
            break;
          }
          if (m.controlRequestId.startsWith("tui-check:tui-ask:")) {
            const input = m.updatedInput && typeof m.updatedInput === "object" ? m.updatedInput : {};
            void answerOfficialWindow({...m, controlRequestId: m.controlRequestId.slice("tui-check:".length), updatedInput: {...input, verifyOnly: true}});
            break;
          }
          if (m.controlRequestId.startsWith("tui-ask:")) {
            void answerOfficialWindow(m);
            break;
          }
          if (deps.replyObservedControl?.({ kind: "answer", sessionId: m.sessionId, controlRequestId: m.controlRequestId,
            updatedInput: m.updatedInput, ...(m.responseId ? { responseId: m.responseId } : {}) })) break;
          const runner = runners.get(m.sessionId);
          if (runner) {
            runner.answer(m.controlRequestId, m.updatedInput, m.responseId);
          } else {
            deps.send({
              type: "cc_event",
              sessionId: m.sessionId,
              kind: "control_receipt",
              payload: {
                controlRequestId: m.controlRequestId,
                ...(m.responseId ? { responseId: m.responseId } : {}),
                ok: false,
                status: "stale_route",
              },
            });
          }
          break;
        }
        case "cc_deny": {
          const m = msg as DenyMsg;
          if (!routeMatches(m.sessionId, m.routeEvidence)) {
            rejectStaleControl(m.sessionId, m.controlRequestId, m.responseId);
            break;
          }
          if (deps.replyObservedControl?.({ kind: "deny", sessionId: m.sessionId, controlRequestId: m.controlRequestId,
            message: m.message, ...(m.responseId ? { responseId: m.responseId } : {}) })) break;
          const runner = runners.get(m.sessionId);
          if (runner) {
            runner.deny(m.controlRequestId, m.message, m.responseId);
          } else {
            deps.send({
              type: "cc_event",
              sessionId: m.sessionId,
              kind: "control_receipt",
              payload: {
                controlRequestId: m.controlRequestId,
                ...(m.responseId ? { responseId: m.responseId } : {}),
                ok: false,
                status: "stale_route",
              },
            });
          }
          break;
        }
        case "cc_set_model": {
          const m = msg as SetModelMsg;
          const r = runners.get(m.sessionId);
          const ok = r?.setModel(m.model, m.effort, m.serviceTier) ?? false;
          if (!r) {
            // No live process — do NOT drop the switch. Stash it; makeRunner
            // applies it when this session next spawns (attach or the cc_send
            // autostart). The optimistic echo below is honest under this
            // contract: the value WILL take effect on the next process.
            pendingModel.set(m.sessionId, {
              model: m.model,
              ...(m.effort ? { effort: m.effort } : {}),
              ...(m.serviceTier ? { serviceTier: m.serviceTier } : {}),
            });
          } else if (!ok) {
            // Live runner refused (adapter has no set_model encoding). Tell the
            // phone instead of silently keeping the old model.
            deps.send({
              type: "cc_event",
              sessionId: m.sessionId,
              kind: "result_error",
              payload: {
                errors: [
                  "当前会话进程不支持切换模型（引擎适配器无 set_model）。",
                ],
              },
            });
          }
          // Optimistic echo so the phone's model chip flips immediately; the
          // authoritative value overwrites it on the next assistant/model_info
          // frame. Echo when a live runner accepted it OR when the switch was
          // stashed for the next spawn.
          if (ok || !r) {
            // Arm the stream gate: a mid-turn switch only takes effect on the
            // NEXT turn, so the in-flight turn's old-model model_info frames
            // must not overwrite this echo on the phone (see forward()).
            pendingConfirm.set(m.sessionId, {
              model: m.model,
              at: Date.now(),
            });
            deps.send({
              type: "cc_event",
              sessionId: m.sessionId,
              kind: "model_info",
              payload: {
                model: m.model,
                ...(m.effort ? { effort: m.effort } : {}),
                ...(m.serviceTier ? { serviceTier: m.serviceTier } : {}),
                source: "optimistic",
              },
            });
          }
          break;
        }
        case "cc_detach": {
          const m = msg as DetachMsg;
          // A locally-owned (terminal shell) runner must survive a remote detach:
          // the phone leaving doesn't end the session the user is driving locally.
          if (owned.has(m.sessionId)) break;
          const r = runners.get(m.sessionId);
          if (r) stopRunner(r);
          runners.delete(m.sessionId);
          settleHealedIntent(m.sessionId);
          forgetSendBookkeeping(m.sessionId);
          break;
        }
        case "codex_queue_edit": {
          const m = msg as QueueEditMsg;
          runners.get(m.sessionId)?.editQueuedTurn(m.itemId, m.content);
          break;
        }
        case "codex_queue_delete": {
          const m = msg as QueueDeleteMsg;
          runners.get(m.sessionId)?.deleteQueuedTurn(m.itemId);
          break;
        }
        case "codex_queue_close": {
          const m = msg as QueueCloseMsg;
          runners.get(m.sessionId)?.closeQueue();
          break;
        }
        case "codex_queue_steer": {
          const m = msg as QueueSteerMsg;
          runners.get(m.sessionId)?.steerQueuedTurn(m.itemId);
          break;
        }
        case "codex_steer_live": {
          const m = msg as SteerLiveMsg;
          runners.get(m.sessionId)?.steerLiveTurn(m.content, m.requestId);
          break;
        }
        case "cc_interrupt": {
          const m = msg as InterruptMsg;
          void interruptSession(m);
          break;
        }
        // unknown frames: ignore
      }
      } catch (error) {
        if (!rejectAccountMessage(error, msg)) throw error;
      }
    },
    stopAll: () => {
      settleControlledAdmissions();
      for (const r of runners.values()) stopRunner(r);
      runners.clear();
      runningTurns.clear();
      claudeTurnWorkspaces.clear();
      pendingCodexSendIds.clear();
      owned.clear();
      liveLatches.clear();
      lastSendBySession.clear();
      seenSendRequests.clear();
      runnerSendKeys.clear();
      atomicSendBySession.clear();
      sessionMeta.clear();
      healedCreateIntents.clear();
      failedOverSends.clear();
      stopTuiOperations();
      cancelledTuiWatches.clear();
    },
    stopRemote: () => {
      stopTuiOperations();
      for (const [id, r] of runners) {
        if (owned.has(id)) continue; // keep the local shell alive across reconnects
        // Intentional kill on a DEAD socket — a frame couldn't reach the cloud
        // anyway; the cloud's bridge_offline broadcast informs the phones.
        stopRunner(r);
        runners.delete(id);
        // The runner is gone before its onExit can clean up — forget the
        // heal/failover crumbs here or every Cloud reconnect re-leaks them
        // (and a pending heal continuation must observe the session is gone).
        forgetSendBookkeeping(id);
      }
    },
    attachLocal: ({ sessionId, cwd }) => {
      const r = runners.get(sessionId) ?? makeRunner(sessionId, cwd)!;
      owned.add(sessionId);
      return r;
    },
    rekey: (oldId, newId) => rekey(oldId, newId),
    controllableIds: () => [...owned],
    runningIds: () => [...runningTurns],
    claudeTurnWorkspaces: () => claudeTurnWorkspaces,
    hasPendingWork: () =>
      runningTurns.size > 0 ||
      tuiQueues.size > 0 ||
      questionOperations.size > 0 ||
      now() - lastTurnInputAt < TURN_INPUT_SETTLE_MS,
    hasRunner: (sessionId) => runners.has(sessionId),
    canControlGoal: (sessionId) => runners.get(sessionId)?.supportsGoal() === true,
    goalCommand: async (sessionId, action, intent) =>
      await runners.get(sessionId)?.goalCommand(action, intent) ??
        { status: "unavailable", reason: "desktop_owned" },
    observeTurn,
    reemitLive: (sessionId) => {
      replayLiveStatus(sessionId);
      // Goal lifetime is independent of activity/idle. The current runner owns
      // its truth; rewatch never creates a runner or repeats a goal action.
      runners.get(sessionId)?.reemitGoal();
      cancelledTuiWatches.delete(sessionId);
      // Opening the paper must scrape the live official window — not only
      // after a phone send. Elapsed/tokens live on that screen, not jsonl.
      const live = liveClaudeHarness(sessionId);
      if (live) {
        watchOfficialTuiStatus(sessionId, deps.send, undefined, live.pid);
      }
    },
    stopOfficialTuiWatch: (sessionId) => {
      cancelledTuiWatches.add(sessionId);
      stopOfficialTuiWatch(sessionId);
    },
    stopTuiOperations,
  };
}
