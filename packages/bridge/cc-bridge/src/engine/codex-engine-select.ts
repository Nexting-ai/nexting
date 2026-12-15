// Codex engine selection. If Codex App already hosts this thread, phone send
// uses Desktop IPC (`thread-follower-start-turn`) so the turn stays on that
// client — same jsonl, same 完全访问, no second app-server. Otherwise send
// falls back to spawned `codex app-server --stdio`. Never `open -g` to make
// the App catch a turn.
//
// The desktop path is fully isolated from the battle-tested `codex-adapter.ts`
// fallback (duplicated rather than shared): a tiny PASSTHROUGH adapter
// pairs with a driver-backed `ChildLike`. The child owns the driver interaction
// (submitTurn / openThread / createThread) and emits already-final bridge frames
// on its stdout; the passthrough adapter's translate() returns them verbatim, so
// the common session runner remains unchanged. Codex-only — never import from
// any cc-* module.

import { CodexAccountRefusal, type CodexAccountFollower } from "./codex-account-follow.js";
import { selfHostedProfileEnabled } from "../bridge-profile.js";
import { spawn } from "node:child_process";
import { findCodexSessionFile } from "../codex-transcript.js";
import { createRolloutTurnReader } from "./codex-rollout-turn.js";
import { answerDesktopControl } from "./codex-desktop-observed-controls.js";
import fs from "node:fs";
import { isNetworkExecutionCurrent } from "../network-execution-fence.js";
import type {
  EngineAdapter,
  EngineAdapterFactory,
  AdapterIO,
} from "./adapter.js";
import type { ChildLike, SpawnFn } from "../session-runner.js";
import type { TranslatedFrame } from "../stream-translate.js";
import {
  CODEX_RUNNING_MARKERS,
  codexContentMediaFailure,
  codexInputFromContent,
  isCanonicalUuid,
  prefetchCodexTurnMedia,
  type CodexMediaFailureCode,
  type CodexUserInput,
} from "./codex-adapter.js";
import {
  CODEX_DESKTOP_IMAGE_INPUT_VERIFIED_VERSION,
  codexDesktopImageInputSupport,
  readCodexDesktopVersion,
} from "./codex-desktop-version.js";
import { expandCodexPrompt } from "../codex-prompts.js";
import type { MediaResignClient } from "../media-resign-client.js";
import {
  createDesktopDriver,
  isDesktopAvailable,
  DesktopDispatchUnconfirmedError,
  DesktopThreadNotOpenError,
  assertCodexDesktopControlEnabled,
  type DesktopControlResponse,
  type DesktopSidebarStateChange,
  type ThreadUpdate,
} from "./codex-desktop-driver.js";
import {
  DesktopIpcClient,
  desktopIpcSocketPath,
  type IpcDuplex,
} from "./codex-desktop-ipc.js";
import type { TriggerRun } from "./codex-send-trigger.js";
import type { DesktopSidebarState } from "./codex-stream-map.js";
import {
  CodexRuntimeOrchestrator,
  type RouteDecision,
  type RuntimeKind,
} from "./codex-runtime-orchestrator.js";
import {
  codexControlDescriptorFromInput,
  normalizeCodexControlAnswer,
  normalizeCodexControlDeny,
  type CodexControlDescriptor,
} from "./codex-control.js";

/** The narrow slice of the desktop driver the child needs (kept minimal so tests
 * inject a lightweight fake). `createDesktopDriver(...)` satisfies it. */
export type EngineDriver = {
  submitTurn(
    conversationId: string,
    text: string,
    clientUserMessageId?: string,
    input?: CodexUserInput[],
  ): Promise<unknown>;
  submitTurnGuarded?(id: string, text: string, requestId: string | undefined,
    input: CodexUserInput[] | undefined, guard: () => boolean): Promise<unknown>;
  openThread(conversationId: string): Promise<void>;
  createThread(cwd: string): Promise<string>;
  respondToControl(request: DesktopControlResponse): Promise<unknown>;
  onThreadUpdate(cb: (u: ThreadUpdate) => void): () => void;
  isThreadHosted?(conversationId: string): boolean;
  followThread?(conversationId: string): Promise<void>;
  interruptTurn?(conversationId: string): Promise<unknown>;
};

// The private line protocol the passthrough adapter speaks to the driver-backed
// child over the runner's stdin/stdout. Both ends are new + codex-desktop-only,
// so this is a clean internal contract (NOT the app-server JSON-RPC wire).
type ChildInMsg =
  | { op: "start"; resumeId?: string }
  | {
      op: "turn";
      content: string;
      requestId?: string;
      /** Structured input (text + downloaded images) — the same shape the
       * Desktop composer itself sends. Absent for plain text. */
      input?: CodexUserInput[];
      /** Receipt code for the first phone image that could not be handed
       * over (download failed / too large). Nothing is dispatched. */
      mediaFailure?: CodexMediaFailureCode;
    }
  | { op: "interrupt" }
  | {
      op: "control_response";
      controlRequestId: string;
      method: CodexControlDescriptor["method"];
      requestId: CodexControlDescriptor["requestId"];
      response: Record<string, unknown>;
      responseId?: string;
    };

/** Pseudo-bin returned by the desktop adapter's command(); the desktop child is
 * a connection, not a process, so the value is never actually spawned. */
export const CODEX_DESKTOP_PSEUDO_BIN = "__codex_desktop_drive__";

// The red card paired with a desktop_thread_not_open receipt. failTurn
// WITHHOLDS it (the attach-manager's managed-resume failover owns the
// outcome); the manager re-emits this exact copy when the failover cannot
// run. Exported so both sides share one source.
export const CODEX_DESKTOP_MISS_RED_CARD = "电脑没接住这条消息，请重试。";

// A referenced phone image could not be downloaded to this Mac before the
// turn was injected (expired upload, network). Nothing reached Codex. Bridge
// log wording only: the phone explains the receipt code on the red card, so
// no result_error repeats it.
export const CODEX_IMAGE_UNAVAILABLE_RED_CARD = "图片没能传到电脑，这条消息没有发给 Codex，请重新发送。";
export const CODEX_IMAGE_TOO_LARGE_RED_CARD = "图片超过 5 MB，电脑无法交给 Codex，这条消息没有发送。";

// ---------------------------------------------------------------------------
// Passthrough adapter (desktop path)
// ---------------------------------------------------------------------------

/** A minimal EngineAdapter for the desktop-drive path. It does NOT speak the
 * codex app-server protocol: `start`/`encodeUserTurn` write the private
 * `ChildInMsg` protocol to the child, and `translate` passes the child's
 * already-final `TranslatedFrame`s straight through. Reusing the fallback
 * adapter here is impossible — the desktop new-session flow needs the prompt at
 * thread-CREATION time (deeplink + send-trigger), which the app-server
 * thread/start→thread/started→turn/start sequencing cannot express. */
export function createCodexDesktopAdapter(
  opts: {
    /** Bridge-owned Cloud attachment HTTP (same as the managed adapter). */
    mediaFetch?: typeof fetch;
    /** Re-signs an expired phone media URL (same as the managed adapter). */
    mediaRenew?: MediaResignClient["sign"];
    /** Test seam: folder of bridge-decrypted Advanced Privacy phone media. */
    e2eMediaDir?: string;
  } = {},
): EngineAdapter {
  const controls = new Map<string, CodexControlDescriptor>();
  // Private per-adapter cache: images are downloaded before encode (the
  // runner awaits prefetchTurnMedia) so the turn carries real image inputs,
  // never a private URL as text.
  const mediaCache = new Map<string, string>();
  const responded = new Set<string>();
  let ioRef: AdapterIO | null = null;

  function writeMsg(io: AdapterIO, msg: ChildInMsg): void {
    io.write(JSON.stringify(msg) + "\n");
  }
  function responseLine(
    controlRequestId: string,
    response: Record<string, unknown> | null,
    responseId?: string,
  ): string {
    const descriptor = controls.get(controlRequestId);
    if (!descriptor || responded.has(controlRequestId) || !response) return "";
    responded.add(controlRequestId);
    return (
      JSON.stringify({
        op: "control_response",
        controlRequestId,
        method: descriptor.method,
        requestId: descriptor.requestId,
        response,
        ...(responseId ? { responseId } : {}),
      } satisfies ChildInMsg) + "\n"
    );
  }
  return {
    // Same markers as the fallback so the pty turn-probe (bridge init reads
    // adapterFactory().runningMarkers) is unaffected by which adapter the
    // factory happens to return at startup.
    runningMarkers: CODEX_RUNNING_MARKERS,
    command() {
      // The child is a connection, not a process; the returned bin is ignored by
      // the desktop-aware spawn selector.
      return { bin: CODEX_DESKTOP_PSEUDO_BIN, args: [] };
    },
    start(io: AdapterIO, resumeSessionId?: string) {
      ioRef = io;
      writeMsg(io, { op: "start", resumeId: resumeSessionId });
    },
    prefetchTurnMedia(content: string): Promise<void> {
      if (!opts.mediaFetch) return Promise.resolve();
      return prefetchCodexTurnMedia(expandCodexPrompt(content), opts.mediaFetch, mediaCache, {
        renew: opts.mediaRenew,
      });
    },
    encodeUserTurn(content: string, requestId?: string): string {
      // Expand "/name args" custom prompts exactly like the app-server path so
      // phone sends behave like the Codex terminal.
      const expanded = expandCodexPrompt(content);
      const msg: ChildInMsg = { op: "turn", content: expanded, requestId };
      if (opts.mediaFetch) {
        const failure = codexContentMediaFailure(expanded, mediaCache, opts.e2eMediaDir);
        if (failure) {
          msg.mediaFailure = failure;
        } else {
          const input = codexInputFromContent(expanded, mediaCache, opts.e2eMediaDir);
          // `image` (downloaded) and `localImage` (decrypted E2E copy) both
          // ride as structured input; never as a URL / path in the text.
          if (input.some((item) => item.type !== "text")) msg.input = input;
        }
      }
      return JSON.stringify(msg) + "\n";
    },
    cancel() {
      if (ioRef) writeMsg(ioRef, { op: "interrupt" });
    },
    encodeAnswer(controlRequestId, updatedInput, responseId) {
      const descriptor = controls.get(controlRequestId);
      return responseLine(
        controlRequestId,
        descriptor
          ? normalizeCodexControlAnswer(descriptor, updatedInput)
          : null,
        responseId,
      );
    },
    encodeDeny(controlRequestId, _message, responseId) {
      const descriptor = controls.get(controlRequestId);
      return responseLine(
        controlRequestId,
        descriptor ? normalizeCodexControlDeny(descriptor) : null,
        responseId,
      );
    },
    translate(parsed: unknown): TranslatedFrame[] {
      // The child emits already-final TranslatedFrame objects; return them as-is.
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { type?: unknown }).type === "string"
      ) {
        const frame = parsed as TranslatedFrame;
        if (frame.type === "control_request") {
          const descriptor = codexControlDescriptorFromInput(frame.input);
          if (!descriptor) return [];
          controls.set(frame.controlRequestId, descriptor);
        } else if (frame.type === "control_cancel") {
          controls.delete(frame.controlRequestId);
          responded.delete(frame.controlRequestId);
        } else if (frame.type === "event" && frame.kind === "control_receipt" &&
          frame.payload.status === "rejected" && typeof frame.payload.controlRequestId === "string") {
          responded.delete(frame.payload.controlRequestId);
        }
        return [frame];
      }
      return [];
    },
  };
}

// ---------------------------------------------------------------------------
// Driver-backed child (desktop path)
// ---------------------------------------------------------------------------

export type DesktopChildDeps = {
  driver: EngineDriver;
  /** Safe cwd (already resolved by session-runner) — used to group a NEW thread
   * under the right project in the desktop sidebar. */
  cwd: string;
  log?: (m: string) => void;
  /** Installed Codex Desktop version, or null when not detectable. Image
   * sends to a Desktop older than the verified build fail visibly. */
  desktopVersion?: () => string | null;
};

/** A `ChildLike` backed by the desktop driver (mirrors
 * `createCodexManagedSocketChild`: a child backed by a connection, not a
 * process). It parses the passthrough adapter's `ChildInMsg` lines on stdin and
 * maps them to driver ops; it forwards the desktop's streamed frames (and its
 * own system_init / send_receipt / result_error) as JSON `TranslatedFrame`s on
 * stdout. Never crashes the bridge — every driver op is awaited with a catch
 * that surfaces a clear error frame instead of a silent hang. */
export function createCodexDesktopChild(deps: DesktopChildDeps): ChildLike {
  const listeners = { data: [] as Array<(chunk: string) => void> };
  const lifecycle: Record<string, Array<(...a: unknown[]) => void>> = {};
  let closed = false;

  // The desktop conversationId for this session, once known: the resume id up
  // front, or the id createThread returns for a brand-new session.
  let conversationId: string | null = null;
  let started = false;
  // A NEW session mints an empty Desktop thread on the first turn, then
  // injects the user text. Turns arriving mid-create are queued.
  let creating = false;
  const pendingTurns: Array<{ content: string; requestId?: string; input?: CodexUserInput[] }> = [];
  const openControls = new Map<
    string,
    CodexControlDescriptor & { ownerId: string; responded: boolean }
  >();

  function emitFrame(frame: TranslatedFrame): void {
    if (closed) return;
    const line = JSON.stringify(frame) + "\n";
    for (const cb of listeners.data) cb(line);
  }
  function emitEvent(kind: string, payload: Record<string, unknown>): void {
    emitFrame({ type: "event", kind, payload });
  }
  function emitReceipt(
    requestId: string | undefined,
    ok: boolean,
    error?: string,
    safeToRetry?: boolean,
  ): void {
    if (!requestId) return;
    emitEvent("send_receipt", {
      requestId,
      ok,
      ...(error ? { error } : {}),
      ...(!ok && safeToRetry === true ? { safeToRetry: true } : {}),
    });
  }
  /** Proven unsent before anything reached Desktop (no thread created, no
   * turn submitted). The receipt code is the phone's reason on the red card;
   * no result_error row repeats the same failure. */
  function failMediaTurn(
    requestId: string | undefined,
    code: CodexMediaFailureCode | "media_not_accepted",
  ): void {
    const reason =
      code === "media_too_large"
        ? CODEX_IMAGE_TOO_LARGE_RED_CARD
        : code === "media_not_accepted"
          ? `Codex Desktop ${deps.desktopVersion?.() ?? "?"} < ${CODEX_DESKTOP_IMAGE_INPUT_VERIFIED_VERSION}: image input not verified`
          : CODEX_IMAGE_UNAVAILABLE_RED_CARD;
    deps.log?.(`[codex-desktop] turn refused (${code}): ${reason}`);
    emitReceipt(requestId, false, code, true);
  }
  function failTurn(requestId: string | undefined, err: unknown): void {
    if (err instanceof CodexAccountRefusal) {
      emitReceipt(requestId, false, err.code, true);
      emitEvent("account_status", { state: "blocked", reason: err.code, requestId, delivery: "not_dispatched", safeToRetry: true, automaticRetry: false });
      return;
    }
    const unconfirmed = err instanceof DesktopDispatchUnconfirmedError;
    const notOpen = err instanceof DesktopThreadNotOpenError;
    const msg = unconfirmed
      ? "Codex 可能已经收到这条消息，正在等待记录确认。为避免重复执行，请不要立即重发。"
      : notOpen
        ? CODEX_DESKTOP_MISS_RED_CARD
        : err instanceof Error && err.message
          ? err.message
          : "Codex 桌面未能处理这条消息，请重试。";
    deps.log?.(`[codex-desktop] turn failed: ${msg}`);
    emitReceipt(
      requestId,
      false,
      unconfirmed
        ? "desktop_dispatch_unconfirmed"
        : notOpen
          ? "desktop_thread_not_open"
          : "desktop_submit_failed",
    );
    // A not-open miss is a definitive ROUTING verdict, not a delivery failure:
    // the attach-manager intercepts the receipt and moves the same send to a
    // managed resume. Withhold the red card here or the phone would show
    // 「电脑没接住」 AND then watch the message succeed. If the failover cannot
    // run (already spent, no in-flight context, respawn threw), the manager
    // re-emits this exact copy itself.
    if (!notOpen) {
      emitEvent("result_error", { errors: [msg] });
    }
  }

  // Forward the desktop's streamed frames — but only for OUR conversation.
  const unsubscribeThreadUpdates = deps.driver.onThreadUpdate(
    (u: ThreadUpdate) => {
      if (closed || !conversationId || u.conversationId !== conversationId)
        return;
      for (const f of u.frames) {
        if (f.type === "event" && ["codex_observation", "codex_subagent_activity", "codex_goal"].includes(f.kind)) continue;
        if (f.type === "control_request") {
          const descriptor = codexControlDescriptorFromInput(f.input);
          if (!descriptor || !u.ownerId) continue;
          openControls.set(f.controlRequestId, {
            ...descriptor,
            ownerId: u.ownerId,
            responded: false,
          });
        } else if (f.type === "control_cancel") {
          openControls.delete(f.controlRequestId);
        }
        emitFrame(f);
      }
    },
  );

  /** Submit into an already-open Desktop thread. Do not `open -g` / deeplink
   * to steal the App — unhosted sends belong on the managed writer. */
  async function submitInto(
    id: string,
    content: string,
    requestId?: string,
    input?: CodexUserInput[],
    guard?: () => boolean,
  ): Promise<void> {
    try {
      if (guard && deps.driver.submitTurnGuarded)
        await deps.driver.submitTurnGuarded(id, content, requestId, input, guard);
      else if (guard) return;
      else await deps.driver.submitTurn(id, content, requestId, input);
      emitReceipt(requestId, true);
    } catch (err) {
      if (!(err instanceof Error && err.message === "admission_revoked")) failTurn(requestId, err);
    }
  }

  async function handleTurn(
    content: string,
    requestId?: string,
    input?: CodexUserInput[],
    guard?: () => boolean,
  ): Promise<void> {
    if (conversationId) {
      await submitInto(conversationId, content, requestId, input, guard);
      return;
    }
    if (creating) {
      if (guard) return;
      pendingTurns.push({ content, requestId, input });
      return;
    }
    // Brand-new session: mint the Desktop thread first, then inject the
    // user turn the same way an existing thread does.
    creating = true;
    let createdId: string | null = null;
    try {
      createdId = await deps.driver.createThread(deps.cwd);
      conversationId = createdId;
      emitEvent("system_init", { session_id: createdId, cwd: deps.cwd });
      await submitInto(createdId, content, requestId, input, guard);
    } catch (err) {
      failTurn(requestId, err);
    } finally {
      creating = false;
    }
    // Drain turns that arrived mid-create.
    const drain = pendingTurns.splice(0);
    if (createdId) {
      for (const t of drain)
        await submitInto(createdId, t.content, t.requestId, t.input);
    } else {
      for (const t of drain)
        failTurn(t.requestId, new Error("Codex 桌面会话未能创建，请重试。"));
    }
  }

  function handleStart(resumeId?: string): void {
    if (started) return;
    started = true;
    if (resumeId && isCanonicalUuid(resumeId)) {
      // Resume: adopt the id now so onThreadUpdate forwards live desktop activity
      // immediately. Do NOT auto-open (that would pop the desktop GUI on mere
      // attach); ownership is ensured lazily on the first turn (submitInto).
      conversationId = resumeId;
      void deps.driver.followThread?.(resumeId);
    }
    // new / non-canonical: mint + inject on the first turn.
  }

  async function handleControlResponse(
    msg: Extract<ChildInMsg, { op: "control_response" }>,
  ): Promise<void> {
    if (!conversationId) return;
    const open = openControls.get(msg.controlRequestId);
    if (
      !open ||
      open.responded ||
      open.method !== msg.method ||
      open.requestId !== msg.requestId
    ) {
      emitEvent("control_receipt", {
        controlRequestId: msg.controlRequestId,
        ...(msg.responseId ? { responseId: msg.responseId } : {}),
        ok: false,
        status: "stale",
      });
      return;
    }
    await answerDesktopControl(open, {
      conversationId, controlRequestId: msg.controlRequestId, response: msg.response, cwd: deps.cwd,
    }, {
      respondToControl: (request) => deps.driver.respondToControl(request),
      receipt: (ok, status, error) => emitEvent("control_receipt", {
        controlRequestId: msg.controlRequestId,
        ...(msg.responseId ? { responseId: msg.responseId } : {}),
        ok,
        status,
        ...(error ? { error } : {}),
      }),
      onStaleOwner: () => {
        openControls.delete(msg.controlRequestId);
        emitFrame({ type: "control_cancel", controlRequestId: msg.controlRequestId });
      },
    });
  }

  function handleLine(line: string, guard?: () => boolean): void | Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const m = msg as ChildInMsg;
    if (m.op === "start") {
      handleStart(typeof m.resumeId === "string" ? m.resumeId : undefined);
    } else if (m.op === "turn") {
      const requestId = typeof m.requestId === "string" ? m.requestId : undefined;
      if (m.mediaFailure) {
        // Nothing was dispatched: a safe, explicit failure the user can retry.
        // Never fall back to sending the private image URL as text.
        failMediaTurn(
          requestId,
          m.mediaFailure === "media_too_large" ? "media_too_large" : "attachment_unavailable",
        );
        return;
      }
      const input = Array.isArray(m.input) ? m.input : undefined;
      if (
        input?.some((item) => item.type !== "text") &&
        codexDesktopImageInputSupport(deps.desktopVersion?.()) === "unsupported"
      ) {
        // Desktop acknowledges thread-follower-start-turn without echoing the
        // accepted input, so an older build that drops image items would turn
        // this into a silent text-only send. Refuse before submitting.
        failMediaTurn(requestId, "media_not_accepted");
        return;
      }
      return handleTurn(
        typeof m.content === "string" ? m.content : "",
        requestId,
        input,
        guard,
      );
    } else if (m.op === "interrupt") {
      if (conversationId && deps.driver.interruptTurn) {
        void deps.driver.interruptTurn(conversationId).catch((err) => {
          failTurn(undefined, err);
        });
      }
    } else if (m.op === "control_response") {
      void handleControlResponse(m);
    }
  }

  return {
    stdin: {
      canWriteGuarded: () => !closed && !creating && typeof deps.driver.submitTurnGuarded === "function",
      writeGuarded: async (line, guard) => {
        if (closed || creating || !deps.driver.submitTurnGuarded) return false;
        let admitted = false;
        await handleLine(line, () => admitted = !closed && guard());
        return admitted;
      },
      write: (s: string) => {
        for (const raw of s.split("\n")) {
          const line = raw.trim();
          if (line) handleLine(line);
        }
      },
    },
    stdout: {
      on: (_ev: "data", cb: (chunk: Buffer | string) => void) => {
        listeners.data.push(cb as (chunk: string) => void);
      },
    },
    stderr: { on: () => {} },
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      (lifecycle[ev] ??= []).push(cb);
    },
    kill: () => {
      if (closed) return;
      closed = true;
      unsubscribeThreadUpdates();
      for (const cb of lifecycle.exit ?? []) cb(0, null);
    },
  };
}

// ---------------------------------------------------------------------------
// Selection (desktop-available → drive path, else → fallback)
// ---------------------------------------------------------------------------

/** Who created this Codex thread. `bridge` is a phone-created managed
 * `thread/start`. Live IPC owner is not origin — idle Desktop threads still
 * inject. */
export type CodexThreadOrigin = "desktop" | "cli" | "bridge" | "vscode" | null;

/** Drive the official Codex App only when it already hosts this thread.
 * That is the 2.8 production gate: same client, same jsonl, IPC data port.
 * Do not `open -g` an unhosted thread. New drafts stay on managed
 * `thread/start` so `/codex/attach {new}` can emit `system_init`.
 * `origin` does not veto — if the App window is already this thread,
 * do not spawn a second client. */
export function shouldDriveDesktop(
  available: boolean,
  resumeSessionId?: string,
  origin: CodexThreadOrigin = null,
  threadHosted = false,
): boolean {
  void origin;
  return Boolean(
    available && threadHosted && isCanonicalUuid(resumeSessionId),
  );
}

/** Send and new-session ready must not `open -g` the Codex App. Sidebar
 * registration used to steal the writer from the managed runner. */
export function shouldRegisterManagedThreadInDesktopSidebar(
  origin: CodexThreadOrigin = null,
): boolean {
  void origin;
  return false;
}

export type CodexEngineSelectDeps = {
  /** Synchronous desktop-availability probe (socket exists AND client ready). */
  isAvailable: () => boolean;
  /** Admit the selected managed account for normal work, independently from
   * moving a Desktop-owned request to it. `sourceRoute` is "desktop" only
   * for a cross-runtime retry/rescue; allowing "managed" does not prove that
   * the two runtimes have the same account. */
  canUseManagedAccount: (sourceRoute: RuntimeKind) => boolean;
  /** Opt-in App-owned JSON-RPC connection. Never an independent process.
   * Its transport authenticates the owner and account before any RPC write. */
  appOwnedProtocol?: { isAvailable: () => boolean; spawn: SpawnFn; adapter?: EngineAdapterFactory };
  /** Current Desktop IPC connection generation. */
  connectionEpoch?: () => number;
  /** Stable identity for this Desktop runtime instance. */
  desktopRuntimeId?: () => string;
  /** Durable creator of this thread. Diagnostic only — hosting decides send. */
  threadOrigin?: (threadId: string) => CodexThreadOrigin;
  /** True when Codex App currently owns this thread (live IPC owner). */
  isThreadHosted?: (threadId: string) => boolean;
  /** The desktop driver (mockable in tests). */
  driver?: EngineDriver;
  makeDesktopAdapter?: () => EngineAdapter;
  makeDesktopChild?: (cwd: string) => ChildLike;
  orchestrator?: CodexRuntimeOrchestrator;
  /** Managed spawn, admitted only after canUseManagedAccount succeeds. */
  fallbackSpawn: SpawnFn;
  /** The existing per-session codex adapter factory (createCodexAdapter). */
  fallbackAdapter: EngineAdapterFactory;
  onRouteDecision?: (threadId: string, decision: RouteDecision) => void;
  log?: (m: string) => void;
};

export const CODEX_ACCOUNT_UNVERIFIED = "codex_account_unverified";
export const CODEX_ACCOUNT_UNVERIFIED_MESSAGE =
  "Nexting 暂时无法确认会使用当前 Codex 账号。本次消息未执行，原文已保留。";
export const CODEX_ACCOUNT_UNVERIFIED_MESSAGE_EN =
  "Nexting cannot confirm that this request will use your current Codex account. The message was not executed and has been kept.";

export class CodexAccountUnverifiedError extends Error {
  readonly code: string = CODEX_ACCOUNT_UNVERIFIED;
  constructor() {
    super(CODEX_ACCOUNT_UNVERIFIED);
    this.name = "CodexAccountUnverifiedError";
  }
}

export const CODEX_APP_LINK_UNAVAILABLE = "codex_app_link_unavailable";
export const CODEX_APP_LINK_UNAVAILABLE_MESSAGE =
  "这台电脑上的 Codex App 尚未接入。本次消息未执行，原文已保留。请在电脑端恢复 Codex 接入后重试。";
export const CODEX_APP_LINK_UNAVAILABLE_MESSAGE_EN =
  "Codex App on this computer is not connected. Your message was not executed and has been kept. Restore the Codex connection on the computer, then retry.";
export class CodexAppLinkUnavailableError extends CodexAccountUnverifiedError {
  override readonly code = CODEX_APP_LINK_UNAVAILABLE;
  constructor() {
    super();
    this.name = "CodexAppLinkUnavailableError";
    this.message = CODEX_APP_LINK_UNAVAILABLE;
  }
}

export type CodexEngineSelect = {
  /** Desktop passthrough adapter when available, else the fallback codex adapter. */
  adapterFactory: EngineAdapterFactory;
  /** Driver-backed child when available, else the fallback spawn's child. */
  spawn: SpawnFn;
  orchestrator: CodexRuntimeOrchestrator;
  routeFor(threadId: string): RouteDecision;
  rekey(fromThreadId: string, toThreadId: string): boolean;
  noteDispatchStarted(threadId: string): void;
  assertAccountAdmission(threadId: string): void;
  noteFrame(threadId: string, frame: TranslatedFrame): void;
  handoffToDesktop(
    threadId: string,
    register: () => boolean,
  ): {
    handedOff: boolean;
    decision: RouteDecision;
  };
  /** Drop a stale Desktop lease so the next runner is managed resume. */
  forceManaged(threadId: string): RouteDecision;
  /** An idle Desktop lease whose thread the App no longer hosts. */
  desktopOwnerLost(threadId: string): boolean;
};

/** Resolve availability at the moment the runner is built (adapterFactory and
 * spawn are both invoked in the SAME synchronous tick by createSessionRunner, so
 * they always agree). If the desktop dies mid-session, the child's driver ops
 * fail gracefully (error frame, no crash) and the NEXT attach re-resolves. */
export function createCodexEngineSelect(
  deps: CodexEngineSelectDeps,
): CodexEngineSelect {
  const orchestrator = deps.orchestrator ?? new CodexRuntimeOrchestrator();
  type Reserved = {
    threadId: string;
    route: RuntimeKind;
    executionLeaseId: string;
    decision: RouteDecision;
    appOwnedProtocol: boolean;
    adapter?: EngineAdapter;
  };
  const pending = new Map<string, Reserved[]>();
  const appOwnedLeases = new Set<string>();
  const openControlIds = new Map<string, Set<string>>();

  function requireManagedAccount(sourceRoute: RuntimeKind): void {
    let admitted = false;
    try {
      // Keep the runtime guard fail-closed even for untyped/older callers.
      admitted = deps.canUseManagedAccount?.(sourceRoute) === true;
    } catch {
      // An unavailable account observer cannot authorize a different runtime.
    }
    if (!admitted) throw new CodexAccountUnverifiedError();
  }

  function appOwnedReady(): boolean {
    return !selfHostedProfileEnabled() && deps.appOwnedProtocol?.isAvailable() === true;
  }

  function assertAccountAdmission(threadId: string): void {
    const lease = orchestrator.getLease(threadId);
    if (lease?.runtimeKind === "desktop" || deps.isThreadHosted?.(threadId) || deps.driver?.isThreadHosted?.(threadId)) {
      assertCodexDesktopControlEnabled();
    }
    if (lease && appOwnedLeases.has(lease.executionLeaseId) && appOwnedReady()) {
      requireAppOwnedProtocol();
    } else if (lease?.runtimeKind !== "desktop") {
      requireManagedAccount("managed");
    }
  }

  function requireAppOwnedProtocol(): void {
    if (!appOwnedReady()) throw new CodexAppLinkUnavailableError();
  }

  function desktopAdapter(): EngineAdapter {
    if (deps.makeDesktopAdapter) return deps.makeDesktopAdapter();
    if (deps.driver) return createCodexDesktopAdapter();
    throw new Error("desktop route selected without a Desktop adapter");
  }

  function desktopChild(cwd: string): ChildLike {
    if (deps.makeDesktopChild) return deps.makeDesktopChild(cwd);
    if (deps.driver)
      return createCodexDesktopChild({
        driver: deps.driver,
        cwd,
        log: deps.log,
      });
    throw new Error("desktop route selected without a Desktop child");
  }

  function refreshDesktop(): {
    available: boolean;
    runtimeId: string;
    connectionEpoch: number;
  } {
    const snapshot = {
      available: deps.isAvailable(),
      runtimeId: deps.desktopRuntimeId?.() ?? "desktop-ipc",
      connectionEpoch: deps.connectionEpoch?.() ?? 1,
    };
    orchestrator.updateDesktop(snapshot);
    return snapshot;
  }

  function reserve(
    resumeSessionId?: string,
    routeSessionId?: string,
    preferDesktopForNew = false,
  ): Reserved {
    const desktop = refreshDesktop();
    const threadId = routeSessionId ?? resumeSessionId ?? "new";
    const current = orchestrator.getLease(threadId);
    const origin =
      typeof resumeSessionId === "string"
        ? (deps.threadOrigin?.(resumeSessionId) ?? null)
        : null;
    const hosted =
      typeof resumeSessionId === "string" && isCanonicalUuid(resumeSessionId)
        ? Boolean(
            deps.isThreadHosted?.(resumeSessionId) ??
              deps.driver?.isThreadHosted?.(resumeSessionId),
          )
        : false;
    if (hosted || current?.runtimeKind === "desktop") assertCodexDesktopControlEnabled();
    // Hosted existing threads use the App's client over IPC. New drafts and
    // unhosted threads use the managed working-account policy. Never open
    // `codex://new` from send (`preferDesktopForNew` is ignored).
    // App-owned create is optional: if the handshake is not ready, Nexting
    // still starts a managed session with full access. Do not refuse the
    // product new-session path because an unfinished App link is configured.
    void preferDesktopForNew;
    const preferred: RuntimeKind = current
      ? current.runtimeKind
      : shouldDriveDesktop(desktop.available, resumeSessionId, origin, hosted)
        ? "desktop"
        : "managed";
    const appOwnedProtocol =
      preferred === "managed" &&
      appOwnedReady() &&
      // The opt-in mux can resume only threads it already bound to this
      // account. A readable Desktop/CLI history is not such a binding. Select
      // the normal managed-admission route before dispatch, never retry a
      // possibly executed turn on another runtime after an App-link error.
      (current ? appOwnedLeases.has(current.executionLeaseId) : !resumeSessionId);
    if (preferred === "managed" && !appOwnedProtocol) requireManagedAccount("managed");
    const decision = orchestrator.acquire(threadId, preferred, {
      ...(preferred === "desktop"
        ? {
            runtimeId: desktop.runtimeId,
            connectionEpoch: desktop.connectionEpoch,
          }
        : {}),
    });
    if (
      (decision.route !== "desktop" && decision.route !== "managed") ||
      !decision.executionLeaseId
    ) {
      throw new Error(`Codex route rejected: ${decision.reasonCode}`);
    }
    const reserved: Reserved = {
      threadId,
      route: decision.route,
      executionLeaseId: decision.executionLeaseId,
      decision,
      appOwnedProtocol,
    };
    if (appOwnedProtocol) appOwnedLeases.add(reserved.executionLeaseId);
    const queue = pending.get(threadId);
    if (queue) queue.push(reserved);
    else pending.set(threadId, [reserved]);
    deps.onRouteDecision?.(threadId, decision);
    return reserved;
  }

  function consume(
    resumeSessionId?: string,
    routeSessionId?: string,
    preferDesktopForNew = false,
  ): Reserved {
    const threadId = routeSessionId ?? resumeSessionId ?? "new";
    const queue = pending.get(threadId);
    const reserved = queue?.shift();
    if (queue?.length === 0) pending.delete(threadId);
    if (reserved) return reserved;
    // Defensive direct-spawn support. SessionRunner normally calls the adapter
    // factory and spawn synchronously as one pair.
    const created = reserve(
      resumeSessionId,
      routeSessionId,
      preferDesktopForNew,
    );
    pending.get(threadId)?.shift();
    if (pending.get(threadId)?.length === 0) pending.delete(threadId);
    return created;
  }

  function releaseWithChild(child: ChildLike, reserved: Reserved): ChildLike {
    let released = false;
    let childAvailable = true;
    reserved.adapter?.setOwnedStopFence?.((threadId) => {
      const lease = orchestrator.getLease(threadId);
      return !released && childAvailable && !reserved.appOwnedProtocol &&
        isNetworkExecutionCurrent(child) && lease?.state === "active" &&
        lease.runtimeKind === "managed" && lease.executionLeaseId === reserved.executionLeaseId;
    });
    const release = () => {
      if (released) return;
      released = true;
      for (const threadId of [...openControlIds.keys()]) {
        if (
          orchestrator.getLease(threadId)?.executionLeaseId ===
          reserved.executionLeaseId
        ) {
          openControlIds.delete(threadId);
        }
      }
      openControlIds.delete(reserved.threadId);
      orchestrator.setOpenControlRequests(reserved.executionLeaseId, 0);
      orchestrator.releaseByToken(reserved.executionLeaseId);
      appOwnedLeases.delete(reserved.executionLeaseId);
    };
    child.on("exit", release);
    child.on("error", () => { childAvailable = false; });
    const kill = child.kill.bind(child);
    child.kill = () => {
      try {
        kill();
      } finally {
        release();
      }
    };
    return child;
  }

  return {
    adapterFactory: (
      approvalMode,
      effort,
      model,
      resumeSessionId,
      routeSessionId,
      preferDesktopForNew,
      serviceTier,
    ) => {
      const reserved = reserve(
        resumeSessionId,
        routeSessionId,
        preferDesktopForNew,
      );
      const adapter = reserved.route === "desktop"
        ? desktopAdapter()
        : (reserved.appOwnedProtocol ? deps.appOwnedProtocol?.adapter ?? deps.fallbackAdapter : deps.fallbackAdapter)(
            approvalMode,
            effort,
            model,
            resumeSessionId,
            undefined,
            undefined,
            serviceTier,
          );
      reserved.adapter = adapter;
      return adapter;
    },
    spawn: (command, args, opts) => {
      const reserved = consume(
        opts.resumeSessionId,
        opts.routeSessionId,
        opts.preferDesktopForNew,
      );
      try {
        if (reserved.route === "desktop") assertCodexDesktopControlEnabled();
        // Also cover proof loss between reserve and spawn, and stdio rescue
        // overriding an otherwise official Desktop reservation.
        const useAppOwned = reserved.appOwnedProtocol && !opts.preferStdio && appOwnedReady();
        // Its adapter was selected for App-owned auth. Never reuse it on an
        // independent process after readiness loss or a stdio override.
        if (reserved.appOwnedProtocol && !useAppOwned) {
          throw new CodexAccountRefusal("codex_account_unverified");
        }
        if (!useAppOwned && (reserved.route !== "desktop" || opts.preferStdio)) {
          requireManagedAccount(reserved.route);
        }
        const child =
          useAppOwned
            ? deps.appOwnedProtocol!.spawn(command, args, opts)
            : reserved.route === "desktop" && !opts.preferStdio
            ? desktopChild(opts.cwd)
            : deps.fallbackSpawn(command, args, opts);
        return releaseWithChild(child, reserved);
      } catch (error) {
        orchestrator.release(reserved.threadId, reserved.executionLeaseId);
        appOwnedLeases.delete(reserved.executionLeaseId);
        throw error;
      }
    },
    orchestrator,
    routeFor: (threadId) => orchestrator.decide(threadId),
    rekey: (fromThreadId, toThreadId) => {
      const moved = orchestrator.rekeyLease(fromThreadId, toThreadId);
      if (!moved) return false;
      const controls = openControlIds.get(fromThreadId);
      if (controls) {
        openControlIds.delete(fromThreadId);
        openControlIds.set(toThreadId, controls);
      }
      return true;
    },
    noteDispatchStarted: (threadId) => {
      assertAccountAdmission(threadId);
      const lease = orchestrator.getLease(threadId);
      if (lease)
        orchestrator.setDispatchState(lease.executionLeaseId, "dispatching");
    },
    assertAccountAdmission,
    noteFrame: (threadId, frame) => {
      const lease = orchestrator.getLease(threadId);
      if (!lease) return;
      if (frame.type === "event" && frame.kind === "term_turn") {
        const running = Boolean(
          (frame.payload as { running?: unknown } | undefined)?.running,
        );
        orchestrator.setActiveTurn(lease.executionLeaseId, running);
      } else if (frame.type === "event" && frame.kind === "send_receipt") {
        const payload = frame.payload as { error?: unknown } | undefined;
        const error = typeof payload?.error === "string" ? payload.error : "";
        orchestrator.setDispatchState(
          lease.executionLeaseId,
          error.includes("unconfirmed") ? "unconfirmed" : "idle",
        );
      } else if (frame.type === "control_request") {
        const controls = openControlIds.get(threadId) ?? new Set<string>();
        controls.add(frame.controlRequestId);
        openControlIds.set(threadId, controls);
        orchestrator.setOpenControlRequests(
          lease.executionLeaseId,
          controls.size,
        );
      } else if (frame.type === "control_cancel") {
        const controls = openControlIds.get(threadId);
        controls?.delete(frame.controlRequestId);
        if (controls?.size === 0) openControlIds.delete(threadId);
        orchestrator.setOpenControlRequests(
          lease.executionLeaseId,
          controls?.size ?? 0,
        );
      }
    },
    handoffToDesktop: (threadId, register) => {
      if (selfHostedProfileEnabled()) {
        return { handedOff: false, decision: { route: "reject", reasonCode: "handoff_blocked", safeToRetry: false } };
      }
      const desktop = refreshDesktop();
      if (!desktop.available) {
        return {
          handedOff: false,
          decision: {
            route: "reject",
            reasonCode: "desktop_unavailable",
            safeToRetry: true,
          },
        };
      }
      const preview = orchestrator.canTransfer(threadId);
      if (preview.route === "reject") {
        return { handedOff: false, decision: preview };
      }
      let registered = false;
      try {
        registered = register();
      } catch {
        registered = false;
      }
      if (!registered) {
        return {
          handedOff: false,
          decision: {
            route: "reject",
            reasonCode: "handoff_blocked",
            blockers: [],
            safeToRetry: true,
          },
        };
      }
      const decision = orchestrator.transfer(threadId, {
        runtimeKind: "desktop",
        runtimeId: desktop.runtimeId,
        connectionEpoch: desktop.connectionEpoch,
      });
      return {
        handedOff: decision.route === "desktop",
        decision,
      };
    },
    forceManaged: (threadId) => {
      // Refusal must preserve the current owner's lease and running child.
      const lease = orchestrator.getLease(threadId);
      if (lease?.runtimeKind === "desktop" || deps.isThreadHosted?.(threadId) || deps.driver?.isThreadHosted?.(threadId)) {
        assertCodexDesktopControlEnabled();
      }
      // No lease is not evidence that a failed official dispatch was managed.
      requireManagedAccount(lease?.runtimeKind ?? "desktop");
      if (lease) orchestrator.release(threadId, lease.executionLeaseId);
      return orchestrator.acquire(threadId, "managed");
    },
    desktopOwnerLost: (threadId) => {
      const lease = orchestrator.getLease(threadId);
      if (
        lease?.runtimeKind !== "desktop" ||
        lease.activeTurn ||
        lease.openControlRequests > 0
      ) {
        return false;
      }
      const hosted =
        deps.isThreadHosted?.(threadId) ??
        deps.driver?.isThreadHosted?.(threadId);
      return hosted === false;
    },
  };
}

// ---------------------------------------------------------------------------
// Runtime (real socket + driver, used by bridge.ts)
// ---------------------------------------------------------------------------

export type CodexDesktopRuntime = {
  sessionSettingsRequest(request: import("./codex-session-settings.js").CodexSettingsRequest): Promise<import("./codex-session-settings.js").CodexSettingsResult>;
  /** True iff the desktop IPC socket exists AND the client finished its
   * handshake. Kicks a lazy (re)connect when the socket is present but the
   * client is not yet ready. */
  isAvailable(): boolean;
  /** Cheap in-memory readiness: the IPC handshake with the desktop app-server
   * is complete RIGHT NOW (maintained by the 5s reconnect poll + the client's
   * own close handling). No syscalls, no connect kick — safe on hot paths
   * like the 5s bridge heartbeat, where `isAvailable()` would re-stat the
   * socket and double-kick the reconnect timer every call. A desktop quit
   * closes the socket → flips false at once. */
  isReady(): boolean;
  /** Route-policy evidence. `runtimeId` is stable for this bridge runtime;
   * `connectionEpoch` changes on every IPC reconnect. */
  routeSnapshot(): {
    available: boolean;
    runtimeId: string;
    connectionEpoch: number;
  };
  /** True only when Desktop currently owns this exact thread. */
  isThreadHosted(conversationId: string): boolean;
  /** Last live Desktop activity observed for this thread. */
  activityFor(conversationId: string): "running" | "idle" | undefined;
  /** Subscribe to Desktop running/idle/unknown transitions. */
  onActivityChange(
    cb: (change: {
      conversationId: string;
      running: boolean | undefined;
    }) => void,
  ): () => void;
  /** Follow rollout-proven active threads so Desktop emits authoritative
   * sidebar state snapshots. */
  syncSidebarFollows(conversationIds: string[]): Promise<void>;
  /** Follow a phone-open thread so Codex App streams conversationState. */
  onThreadUpdate(cb: (u: ThreadUpdate) => void): () => void;
  /** Answer a Desktop control observed without a runner. */
  respondToControl(request: DesktopControlResponse): Promise<unknown>;
  subagentActivitiesFor(conversationId: string): import("./codex-observation.js").CodexSubagentActivity[];
  currentObservation(conversationId: string): import("./codex-observation.js").CodexObservation;
  interruptTurn(conversationId: string, expectedTurnId?: string): Promise<unknown>;
  reemitObservation(conversationId: string): void;
  observeBriefly(conversationId: string): Promise<void>;
  followThread(conversationId: string): Promise<void>;
  unfollowThread(conversationId: string): Promise<void>;
  sidebarStateFor(conversationId: string): DesktopSidebarState | undefined;
  onSidebarStateChange(
    cb: (change: DesktopSidebarStateChange) => void,
  ): () => void;
  makeAdapter(): EngineAdapter;
  makeChild(cwd: string): ChildLike;
  /** Best-effort: after a phone session is created via the spawned app-server,
   * initiate its desktop handoff. Returns true only when the desktop is ready
   * and the sidebar deeplink was fired; false keeps the fallback runner alive.
   * Never launches a closed desktop. Non-blocking, never throws. */
  registerInSidebar(conversationId: string): boolean;
};

/** Default command runner for the driver's deeplink `open`: detached, output
 * ignored, non-fatal on error. Apple Events (the send-trigger) never use this
 * runner — they go through signed Nexting `--ghostty-ctl`. */
function defaultRun(env?: Record<string, string | undefined>): TriggerRun {
  return (cmd, args) => {
    try {
      const child = spawn(cmd, args, {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, ...(env ?? {}) },
      });
      child.unref();
    } catch {
      /* non-fatal — a failed deeplink/trigger surfaces as a new-thread timeout */
    }
  };
}

/** Build the real desktop-drive runtime: an IPC client + driver, started lazily
 * (only when the socket exists). bridge.ts consumes `isAvailable`/`makeAdapter`/
 * `makeChild` to route Codex turns. Test seams (`existsSync`, `connect`, `run`,
 * `socketPath`) keep it fully mockable without real sockets/processes. */
export function createCodexDesktopRuntime(
  opts: {
    accountFollower?: CodexAccountFollower;
    env?: Record<string, string | undefined>;
    log?: (m: string) => void;
    socketPath?: string;
    existsSync?: (p: string) => boolean;
    connect?: () => IpcDuplex;
    run?: TriggerRun;
    /** Normalized language shared with every activity_status producer. */
    sourceLocale?: string;
    /** Bridge-owned Cloud attachment HTTP for phone images. */
    mediaFetch?: typeof fetch;
    mediaRenew?: MediaResignClient["sign"];
    /** Test seam for the driver's ownership wait. */
    ownershipTimeoutMs?: number;
    ownerResolveGapsMs?: readonly number[];
    ownerResolveWait?: (
      ms: number,
      conversationId: string,
    ) => Promise<"timeout" | "ready">;
    /** Poll cadence for reattaching after the desktop app-server restarts. */
    reconnectIntervalMs?: number;
    /** Test seam: installed Desktop version (default reads the app bundle). */
    desktopVersion?: () => string | null;
  } = {},
): CodexDesktopRuntime {
  const existsSync = opts.existsSync ?? fs.existsSync;
  // Resolve again after wake/restart: Desktop may move between the current
  // ~/.codex socket and the legacy per-user socket across app upgrades.
  const currentSocketPath = () =>
    opts.socketPath ?? desktopIpcSocketPath({ existsSync });
  const client = new DesktopIpcClient(
    opts.connect ? { connect: opts.connect } : {},
  );
  const run = opts.run ?? defaultRun(opts.env);

  // A connection attempt belongs to the runtime, not to a particular child.
  // Sharing it prevents multiple already-attached children from replacing one
  // another's socket while the machine is waking up.
  let startPromise: Promise<void> | null = null;
  async function ensureReady(): Promise<void> {
    if (client.isReady()) return;
    if (!existsSync(currentSocketPath())) {
      throw new Error("Codex desktop IPC socket is unavailable");
    }
    if (!startPromise) {
      const tracked = client.start().finally(() => {
        if (startPromise === tracked) startPromise = null;
      });
      startPromise = tracked;
    }
    await startPromise;
  }

  const readRolloutTurn = createRolloutTurnReader();
  const driver = createDesktopDriver({
    accountFollower: opts.accountFollower,
    client,
    run,
    env: opts.env,
    existsSync,
    socketPath: currentSocketPath(),
    ownershipTimeoutMs: opts.ownershipTimeoutMs,
    ownerResolveGapsMs: opts.ownerResolveGapsMs,
    ownerResolveWait: opts.ownerResolveWait,
    ensureReady,
    sourceLocale: opts.sourceLocale,
    log: opts.log,
    rolloutTurn: async (conversationId) => {
      const file = await findCodexSessionFile(conversationId);
      return file ? readRolloutTurn(file) : undefined;
    },
  });

  let loggedIpcReady = false;
  // The 5s reconnect poll is intentional (reattach after a desktop restart),
  // but logging EVERY failure floods the worker log while the desktop is
  // simply closed (observed: 720 identical lines/hour on a stale socket).
  // Log on transitions only: first failure of a kind, an error change, and
  // the recovery — the `exists=` diagnostic that diagnosed a silent-sync
  // bug stays on that first line.
  let lastLoggedIpcError: string | null = null;
  function kickConnect(): void {
    driver.refreshObservations();
    const sock = currentSocketPath();
    void ensureReady()
      .then(() => {
        if (client.isReady()) {
          lastLoggedIpcError = null;
          if (!loggedIpcReady) {
            loggedIpcReady = true;
            opts.log?.(`[codex-desktop] ipc ready ${sock}`);
          }
        }
      })
      .catch((err) => {
        loggedIpcReady = false;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === lastLoggedIpcError) return;
        lastLoggedIpcError = msg;
        opts.log?.(
          `[codex-desktop] ipc handshake failed (${sock} exists=${existsSync(sock)}): ${msg}`,
        );
      });
  }
  // Eagerly connect if the desktop is already open at bridge start.
  kickConnect();
  // The Bridge and desktop app-server have independent lifetimes. Keep the
  // follower attached after a desktop restart without requiring a phone route
  // or availability probe to happen first. `unref` keeps short-lived tests and
  // CLI commands from being held open by this background check.
  const reconnectTimer = setInterval(
    kickConnect,
    opts.reconnectIntervalMs ?? 5_000,
  );
  reconnectTimer.unref?.();

  function routeSnapshot() {
    kickConnect();
    return {
      available: isDesktopAvailable({
        existsSync,
        client,
        socketPath: currentSocketPath(),
      }),
      runtimeId: "desktop-ipc",
      connectionEpoch: client.connectionEpoch(),
    };
  }

  return {
    isAvailable: () => routeSnapshot().available,
    isReady: () => client.isReady(),
    routeSnapshot,
    isThreadHosted: (conversationId: string) =>
      driver.isThreadHosted(conversationId),
    activityFor: (conversationId: string) => driver.activityFor(conversationId),
    onActivityChange: (cb) => driver.onActivityChange(cb),
    onThreadUpdate: (cb) => driver.onThreadUpdate(cb),
    respondToControl: (request) => driver.respondToControl(request),
    subagentActivitiesFor: (id) => driver.subagentActivitiesFor(id),
    sessionSettingsRequest: (request) => driver.sessionSettingsRequest(request),
    currentObservation: (id) => driver.currentObservation(id),
    interruptTurn: (id, turnId) => driver.interruptTurn(id, turnId),
    reemitObservation: (id) => driver.reemitObservation(id),
    syncSidebarFollows: (conversationIds: string[]) =>
      driver.syncSidebarFollows(conversationIds),
    observeBriefly: (id) => driver.observeBriefly(id),
    followThread: (conversationId: string) =>
      driver.followThread(conversationId),
    unfollowThread: (conversationId: string) =>
      driver.unfollowThread(conversationId),
    sidebarStateFor: (conversationId: string) =>
      driver.sidebarStateFor(conversationId),
    onSidebarStateChange: (cb) => driver.onSidebarStateChange(cb),
    makeAdapter: () => createCodexDesktopAdapter({ mediaFetch: opts.mediaFetch, mediaRenew: opts.mediaRenew }),
    makeChild: (cwd: string) =>
      createCodexDesktopChild({
        driver,
        cwd,
        log: opts.log,
        desktopVersion:
          opts.desktopVersion ??
          (() => readCodexDesktopVersion({ socketPath: currentSocketPath() })),
      }),
    registerInSidebar: (conversationId: string) => {
      if (selfHostedProfileEnabled() || selfHostedProfileEnabled(opts.env)) return false;
      kickConnect();
      // Gate on availability so a closed desktop is never launched by the open
      // deeplink (registration only makes sense when the GUI is already up).
      if (
        !isDesktopAvailable({
          existsSync,
          client,
          socketPath: currentSocketPath(),
        })
      )
        return false;
      driver.registerInSidebar(conversationId);
      return true;
    },
  };
}
