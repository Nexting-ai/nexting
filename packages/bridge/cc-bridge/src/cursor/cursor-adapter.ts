import type { TranslatedFrame } from "../stream-translate.js";
import { translateCursorEvent } from "../stream-translate.js";
import type { CursorAcpClient, CursorNewSessionInput } from "./acp-client.js";
import type { CursorCapabilitySnapshot } from "./acp-capabilities.js";
import type { CursorProtectedEvent } from "./acp-events.js";

const MAX_LOCAL_PROMPTS = 128;
const MAX_PENDING_REQUESTS = 256;
const MAX_RESPONSE_ITEMS = 100;
const MAX_SEEN_IDS = 4_096;

type CursorRequestKind = "permission" | "question" | "plan";

type CursorPromptImage = { data: string; mimeType: string };

type QueuedPrompt = {
  content: string;
  images?: CursorPromptImage[];
  contextImages?: CursorPromptImage[];
  intentId: string;
  capabilityRevision: string;
  context?: string;
};

export type CursorAdapterReady = {
  sessionId: string;
  capabilities: CursorCapabilitySnapshot;
};

export type CursorAdapter = {
  ready(): Promise<CursorAdapterReady>;
  send(
    content: string,
    intentId: string,
    capabilityRevision: string,
    images?: CursorPromptImage[],
    context?: string,
    contextImages?: CursorPromptImage[],
  ): boolean;
  removeQueuedPrompt(intentId: string): boolean;
  cancel(): boolean;
  respondRequest(
    requestId: string,
    result: unknown,
    responseId: string,
    capabilityRevision?: string,
  ): boolean;
  setEventSink(sink: (frame: TranslatedFrame) => void): void;
  /** Current-process requests only; never a replay of persisted history. */
  pendingControls(): CursorProtectedEvent[];
  stop(reason: string): Promise<void>;
};

export type CursorAdapterOptions = {
  client: CursorAcpClient;
  cwd: string;
  sessionId?: string;
  preferLoad?: boolean;
  mcpServers?: CursorNewSessionInput["mcpServers"];
  /** The standalone adapter owns its client by default. The Cursor bridge
   * shares one official `agent acp` process across session adapters because
   * Cursor permits only one managed ACP process per local runtime. */
  ownsClient?: boolean;
  beforePrompt?: (intentId: string) => void | Promise<void>;
  preserveQueuedOnStop?: boolean;
  /** Self-hosted recovery opt-in. Suppresses controls replayed during load/resume. */
  retainPendingControls?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function selectedOptionIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_RESPONSE_ITEMS) return undefined;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item.length > 512) return undefined;
    result.push(item);
  }
  return result;
}

function normalizeAnswers(value: unknown): Array<{
  questionId: string;
  selectedOptionIds: string[];
}> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_RESPONSE_ITEMS) return undefined;
  const result: Array<{ questionId: string; selectedOptionIds: string[] }> = [];
  for (const [questionId, rawOptions] of entries) {
    if (!questionId.trim() || questionId.length > 512) return undefined;
    const options = selectedOptionIds(rawOptions);
    if (!options) return undefined;
    result.push({ questionId, selectedOptionIds: options });
  }
  return result;
}

function normalizeResponse(kind: CursorRequestKind, result: unknown): unknown | undefined {
  if (!isRecord(result)) return undefined;
  if (kind === "permission") {
    if (result.cancelled === true || result.outcome === "cancelled") {
      return { outcome: { outcome: "cancelled" } };
    }
    return typeof result.optionId === "string" &&
      result.optionId.trim() &&
      result.optionId.length <= 512
      ? { outcome: { outcome: "selected", optionId: result.optionId } }
      : undefined;
  }

  const decision = typeof result.decision === "string" ? result.decision : "";
  if (kind === "question") {
    if (decision === "denied" || decision === "abort") {
      return { outcome: { outcome: "cancelled" } };
    }
    if (decision !== "approved" && decision !== "approved_for_session") return undefined;
    const answers = normalizeAnswers(result.answers);
    return answers
      ? { outcome: { outcome: "answered", answers } }
      : undefined;
  }

  if (decision === "abort") return { outcome: { outcome: "cancelled" } };
  if (decision === "denied") return { outcome: { outcome: "rejected" } };
  if (decision === "approved" || decision === "approved_for_session") {
    return { outcome: { outcome: "accepted" } };
  }
  return undefined;
}

export function createCursorAdapter(options: CursorAdapterOptions): CursorAdapter {
  const queue: QueuedPrompt[] = [];
  const seenIntentIds = new Set<string>();
  const seenResponseIds = new Set<string>();
  const pendingRequests = new Map<string, CursorRequestKind>();
  const retainedControls = new Map<string, CursorProtectedEvent>();
  let eventSink: ((frame: TranslatedFrame) => void) | undefined;
  let readyPromise: Promise<CursorAdapterReady> | undefined;
  let readyState: CursorAdapterReady | undefined;
  let activeIntentId: string | undefined;
  let draining = false;
  let stopped = false;
  let blockedByUnknown = false;
  let activeSawDelivery = false;
  let sawSessionReady = false;
  let targetSessionId = options.sessionId;
  let setupCompleted = false;

  function clearControls(intentId?: string): void {
    for (const [id, event] of retainedControls) {
      if (intentId && event.intentId && event.intentId !== intentId) continue;
      retainedControls.delete(id); pendingRequests.delete(id);
    }
  }

  function emit(event: CursorProtectedEvent): void {
    eventSink?.(translateCursorEvent(event));
  }

  function remember(set: Set<string>, value: string): void {
    set.add(value);
    if (set.size <= MAX_SEEN_IDS) return;
    const oldest = set.values().next().value as string | undefined;
    if (oldest !== undefined) set.delete(oldest);
  }

  const unsubscribe = options.client.onEvent((event) => {
    // A shared ACP client multiplexes multiple Cursor sessions. A new-session
    // adapter has no authoritative id until session/new returns, so it ignores
    // every event during that short window and emits a synthetic session_ready
    // afterward. This prevents another concurrent session from hijacking its
    // ready state or leaking content/control requests across sessions.
    if (!targetSessionId || event.sessionId !== targetSessionId) return;
    if (options.retainPendingControls && (stopped || options.client.isAvailable?.() === false)) { clearControls(); return; }
    if (options.retainPendingControls && (
      (event.kind === "delivery" && ["completed", "failedBeforeHandoff", "unknown"].includes(event.state)) ||
      (event.kind === "activity" && ["idle", "completed", "failed"].includes(event.state))
    )) clearControls(event.intentId);
    if (event.kind === "delivery" && event.intentId === activeIntentId) {
      activeSawDelivery = true;
      if (event.state === "unknown") blockedByUnknown = true;
    }
    if (event.kind === "session_ready") {
      sawSessionReady = true;
      readyState = {
        sessionId: event.sessionId,
        capabilities: event.capabilities,
      };
    } else if (
      event.kind === "permission" ||
      event.kind === "question" ||
      event.kind === "plan"
    ) {
      // session_ready can arrive before load/resume finishes. Only the fully
      // ready adapter may retain and publish a newly pending live request.
      if (options.retainPendingControls && !setupCompleted) return;
      if (!pendingRequests.has(event.requestId)) {
        if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
          options.client.respond(event.requestId, {
            outcome: { outcome: "cancelled" },
          });
          return;
        }
        pendingRequests.set(event.requestId, event.kind);
      }
      if (options.retainPendingControls) retainedControls.set(event.requestId, structuredClone(event));
    } else if (event.kind === "delivery" && event.state === "failedBeforeHandoff") {
      seenIntentIds.delete(event.intentId);
    }
    emit(event);
  });

  function rejectQueuedBeforeHandoff(item: QueuedPrompt, code?: string): void {
    seenIntentIds.delete(item.intentId);
    emit({
      v: 1,
      kind: "delivery",
      sessionId: readyState?.sessionId ?? options.sessionId ?? "unassigned",
      intentId: item.intentId,
      state: "failedBeforeHandoff",
      ...(code ? { code } : {}),
    });
  }

  async function startReady(): Promise<CursorAdapterReady> {
    const initial = await options.client.initialize();
    let sessionId = options.sessionId;
    const mcpServers = options.mcpServers;
    if (sessionId) {
      if (options.preferLoad && initial.supports.load) {
        await options.client.loadSession({ sessionId, cwd: options.cwd, mcpServers });
      } else if (initial.supports.resume) {
        await options.client.resumeSession({ sessionId, cwd: options.cwd, mcpServers });
      } else if (initial.supports.load) {
        await options.client.loadSession({ sessionId, cwd: options.cwd, mcpServers });
      } else {
        throw new Error("Cursor ACP cannot resume or load this session");
      }
    } else {
      sessionId = (await options.client.newSession({ cwd: options.cwd, mcpServers })).sessionId;
      targetSessionId = sessionId;
    }

    const negotiated = await options.client.initialize();
    const state = { sessionId, capabilities: negotiated };
    readyState = state;
    setupCompleted = true;
    if (!sawSessionReady) {
      emit({
        v: 1,
        kind: "session_ready",
        sessionId,
        capabilities: negotiated,
      });
      sawSessionReady = true;
    }
    return state;
  }

  function ready(): Promise<CursorAdapterReady> {
    if (readyState && (!options.retainPendingControls || setupCompleted)) return Promise.resolve(readyState);
    if (!readyPromise) {
      readyPromise = startReady().catch((error) => {
        if (options.retainPendingControls) clearControls();
        for (const item of queue.splice(0)) rejectQueuedBeforeHandoff(item);
        throw error;
      });
    }
    return readyPromise;
  }

  async function drain(): Promise<void> {
    if (draining || stopped) return;
    draining = true;
    try {
      const state = await ready();
      while (!stopped && !blockedByUnknown && queue.length > 0) {
        const item = queue.shift()!;
        if (item.capabilityRevision !== state.capabilities.revision) {
          rejectQueuedBeforeHandoff(item);
          continue;
        }
        activeIntentId = item.intentId;
        activeSawDelivery = false;
        try {
          const blocks: Array<Record<string, string>> = [];
          if (item.context) blocks.push({ type: "text", text: item.context });
          for (const image of item.contextImages ?? []) {
            blocks.push({
              type: "image",
              data: image.data,
              mimeType: image.mimeType,
            });
          }
          if (item.content.trim()) {
            blocks.push({ type: "text", text: item.content });
          }
          for (const image of item.images ?? []) {
            blocks.push({
              type: "image",
              data: image.data,
              mimeType: image.mimeType,
            });
          }
          await options.beforePrompt?.(item.intentId);
          await options.client.prompt(
            state.sessionId,
            blocks.length ? blocks : [{ type: "text", text: item.content }],
            item.intentId,
          );
        } catch (error) {
          // Initialization/validation may fail before the client's active turn
          // exists. Once handoff was observed only the client classifies it.
          if (!activeSawDelivery) rejectQueuedBeforeHandoff(item,
            error instanceof Error && /^cursor_[a-z_]+$/.test(error.message) ? error.message : "cursor_prompt_preparation_failed");
        } finally {
          activeIntentId = undefined;
        }
      }
    } finally {
      draining = false;
      if (!stopped && !blockedByUnknown && queue.length > 0) void drain();
    }
  }

  return {
    ready,
    send(content, intentId, capabilityRevision, images, context, contextImages) {
      if (
        stopped ||
        (!content.trim() &&
          !(images && images.length) &&
          !(contextImages && contextImages.length)) ||
        content.length > 1_000_000 ||
        !intentId.trim() ||
        intentId.length > 512 ||
        !capabilityRevision.trim() ||
        seenIntentIds.has(intentId) ||
        queue.length >= MAX_LOCAL_PROMPTS
      ) {
        return false;
      }
      if (readyState && capabilityRevision !== readyState.capabilities.revision) {
        return false;
      }
      remember(seenIntentIds, intentId);
      queue.push({
        content,
        intentId,
        capabilityRevision,
        ...(context ? { context } : {}),
        ...(images?.length ? { images } : {}),
        ...(contextImages?.length ? { contextImages } : {}),
      });
      void drain();
      return true;
    },
    removeQueuedPrompt(intentId) {
      if (activeIntentId === intentId) return false;
      const index = queue.findIndex((item) => item.intentId === intentId);
      if (index < 0) return false;
      queue.splice(index, 1);
      seenIntentIds.delete(intentId);
      return true;
    },
    cancel() {
      if (!readyState || stopped) return false;
      options.client.cancel(readyState.sessionId);
      return true;
    },
    respondRequest(requestId, result, responseId, capabilityRevision) {
      if (options.retainPendingControls && options.client.isAvailable?.() === false) { clearControls(); return false; }
      if (
        stopped ||
        !responseId.trim() ||
        responseId.length > 512 ||
        seenResponseIds.has(responseId) ||
        (capabilityRevision !== undefined &&
          capabilityRevision !== readyState?.capabilities.revision)
      ) {
        return false;
      }
      const kind = pendingRequests.get(requestId);
      if (!kind) return false;
      const normalized = normalizeResponse(kind, result);
      if (normalized === undefined) {
        return false;
      }
      let accepted: boolean;
      try { accepted = options.client.respond(requestId, normalized); }
      catch (error) {
        if (!options.retainPendingControls) throw error;
        pendingRequests.delete(requestId); retainedControls.delete(requestId); return false;
      }
      if (!accepted) {
        pendingRequests.delete(requestId);
        retainedControls.delete(requestId);
        return false;
      }
      pendingRequests.delete(requestId);
      retainedControls.delete(requestId);
      remember(seenResponseIds, responseId);
      return true;
    },
    setEventSink(sink) {
      eventSink = sink;
    },
    pendingControls() {
      if (!options.retainPendingControls) return [];
      if (stopped || !setupCompleted || options.client.isAvailable?.() === false) { clearControls(); return []; }
      return Array.from(retainedControls.values(), event => structuredClone(event));
    },
    async stop(reason) {
      if (stopped) return;
      stopped = true;
      if (options.retainPendingControls) clearControls();
      for (const item of queue.splice(0)) {
        if (!options.preserveQueuedOnStop) rejectQueuedBeforeHandoff(item);
      }
      unsubscribe();
      if (readyState) options.client.cancel(readyState.sessionId);
      if (options.ownsClient !== false) await options.client.stop(reason);
    },
  };
}
