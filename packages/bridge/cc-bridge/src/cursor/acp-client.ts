import { resolveCliForLaunch } from "../cli-paths.js";
import {
  PROTOCOL_VERSION,
  RequestError,
  client as createAcpSdkClient,
  methods,
  type ClientConnection,
  type ClientContext,
  type ContentBlock,
  type ListSessionsResponse,
  type McpServer,
  type RequestPermissionResponse,
  type SessionInfo,
  type StopReason,
} from "@agentclientprotocol/sdk";
import type { ChildProcess } from "node:child_process";
import { createBoundedNdjsonStream } from "../acp/bounded-stream.js";
import { randomUUID } from "node:crypto";
import { classifyCursorPromptError } from "./cursor-prompt-refusal.js";
import { resolveCursorContinuationModel, type CursorContinuationSettings } from "./cursor-continuation-settings.js";
import { spawnEngine } from "../engine-spawn.js";
import {
  normalizeCursorCapabilities,
  type CursorCapabilitySnapshot,
} from "./acp-capabilities.js";
import {
  mapCursorAcpMessage,
  type CursorProtectedEvent,
} from "./acp-events.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_NESTING_DEPTH = 64;
const DEFAULT_MAX_PENDING_REQUESTS = 128;
const MAX_STDERR_BYTES = 64 * 1024;

type CursorAcpOptions = {
  parameterizedModelPicker?: boolean;
  /** Test fixture only. Production clients resolve the current machine-local selection. */
  commandForTesting?: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  /** Native session setup can include remote initialization and history load.
   * Keep it separate from short control RPCs; expiry remains ambiguous. */
  sessionSetupTimeoutMs?: number;
  /** A turn may wait for user permission indefinitely. Zero (default) has no
   * wall-clock deadline; explicit cancellation/process closure still resolves it. */
  promptTimeoutMs?: number;
  maxLineBytes?: number;
  maxNestingDepth?: number;
  maxPendingRequests?: number;
  onDiagnostic?: (message: string) => void;
  spawn?: typeof spawnEngine;
};

export type CursorNewSessionInput = {
  cwd: string;
  additionalDirectories?: string[];
  mcpServers?: McpServer[];
};

export type CursorResumeInput = CursorNewSessionInput & { sessionId: string };
export type CursorLoadInput = CursorNewSessionInput & { sessionId: string };
export type CursorSessionInfo = SessionInfo;
export type CursorPromptResult = { stopReason: StopReason };

export type CursorAcpClient = {
  isAvailable?(): boolean;
  initialize(): Promise<CursorCapabilitySnapshot>;
  authenticate(
    methodId: string,
  ): Promise<"authenticated" | "unsupported" | "failed">;
  listSessions(cursor?: string): Promise<{
    sessions: CursorSessionInfo[];
    nextCursor?: string;
  }>;
  newSession(input: CursorNewSessionInput): Promise<{ sessionId: string }>;
  resumeSession(input: CursorResumeInput): Promise<void>;
  loadSession(input: CursorLoadInput): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  setConfigOption?(
    sessionId: string,
    configId: string,
    value: unknown,
  ): Promise<CursorCapabilitySnapshot>;
  setModelSettings?(sessionId: string, settings: CursorContinuationSettings,
    options?: { allowAbsentFastOff?: boolean }): Promise<CursorCapabilitySnapshot>;
  prompt(
    sessionId: string,
    blocks: unknown[],
    intentId: string,
  ): Promise<CursorPromptResult>;
  cancel(sessionId: string): void;
  respond(requestId: string, result: unknown): boolean;
  onEvent(listener: (event: CursorProtectedEvent) => void): () => void;
  stop(reason: string): Promise<void>;
};

export class CursorAcpProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CursorAcpProtocolError";
  }
}

export class CursorAcpTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(
      `Cursor ACP connection closed after ${operation} timed out at ${timeoutMs}ms`,
    );
    this.name = "CursorAcpTimeoutError";
  }
}

export class CursorAcpUnsupportedError extends Error {
  constructor(operation: string) {
    super(`Cursor ACP agent did not advertise ${operation}`);
    this.name = "CursorAcpUnsupportedError";
  }
}

/**
 * Safe failure class for operator diagnostics: the error kind and, for a
 * JSON-RPC answer, its numeric code and refusal class. Never the CLI's message
 * text, which can echo prompts, paths or account details.
 */
export function cursorAcpFailureKind(error: unknown): string {
  if (error instanceof RequestError) {
    const code = Number.isInteger(error.code) ? error.code : "unknown";
    const verdict = classifyCursorPromptError(error);
    return `rpc ${code}${verdict?.kind === "refused" ? ` ${verdict.code}` : verdict?.kind === "cancelled" ? " cancelled" : ""}`;
  }
  if (error instanceof CursorAcpTimeoutError) return "timeout";
  if (error instanceof CursorAcpClosedError) return "closed";
  if (error instanceof CursorAcpProtocolError) return "protocol";
  if (error instanceof CursorAcpUnsupportedError) return "unsupported";
  return "error";
}

class CursorAcpClosedError extends Error {
  constructor(message = "Cursor ACP connection closed") {
    super(message);
    this.name = "CursorAcpClosedError";
  }
}

type PendingInboundResponse = {
  method: string;
  responded: boolean;
  respond(result: unknown): boolean;
};

type ActivePrompt = {
  sessionId: string;
  intentId: string;
  handedOff: boolean;
  writeAttempted: boolean;
  accepted: boolean;
  handoff: Promise<void>;
  resolveHandoff: () => void;
  terminalStateEmitted: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPositiveInt(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value! : fallback;
}

function safeRequestId(value: string | number | null): string {
  const label =
    typeof value === "string"
      ? value.slice(0, 128)
      : typeof value === "number" && Number.isSafeInteger(value)
        ? `#number:${value}`
        : "#null";
  // Native RPC ids may restart at 1 after process replacement. Phone controls
  // must never be able to approve a new request with an old response id.
  return `cursor-control:${randomUUID()}:${label}`;
}

function normalizePromptBlocks(
  blocks: unknown[],
  supportsImages: boolean,
): ContentBlock[] {
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > 128) {
    throw new CursorAcpProtocolError(
      "Cursor prompt must contain 1 to 128 content blocks",
    );
  }
  const normalized: ContentBlock[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || typeof block.type !== "string") {
      throw new CursorAcpProtocolError(
        "Cursor prompt contains an invalid content block",
      );
    }
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length <= 1_000_000
    ) {
      normalized.push({ type: "text", text: block.text });
      continue;
    }
    if (
      block.type === "image" &&
      supportsImages &&
      typeof block.data === "string" &&
      block.data.length <= 16_000_000 &&
      typeof block.mimeType === "string" &&
      /^image\/[a-z0-9.+-]+$/i.test(block.mimeType)
    ) {
      normalized.push({
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
        ...(typeof block.uri === "string" ? { uri: block.uri } : {}),
      });
      continue;
    }
    if (
      block.type === "resource_link" &&
      typeof block.uri === "string" &&
      block.uri.length <= 8_192 &&
      typeof block.name === "string" &&
      block.name.length <= 1_024
    ) {
      normalized.push({
        type: "resource_link",
        uri: block.uri,
        name: block.name,
      });
      continue;
    }
    throw new CursorAcpProtocolError(
      `Cursor prompt content type ${block.type} is invalid or was not advertised`,
    );
  }
  return normalized;
}

function normalizePermissionResult(
  value: unknown,
  allowedOptionIds: Set<string>,
): RequestPermissionResponse | undefined {
  if (!isRecord(value) || !isRecord(value.outcome)) return undefined;
  if (value.outcome.outcome === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }
  if (
    value.outcome.outcome === "selected" &&
    typeof value.outcome.optionId === "string" &&
    allowedOptionIds.has(value.outcome.optionId)
  ) {
    return {
      outcome: { outcome: "selected", optionId: value.outcome.optionId },
    };
  }
  return undefined;
}

function normalizeExtensionResult(
  kind: "question" | "plan",
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value) || !isRecord(value.outcome)) return undefined;
  const outcome = value.outcome.outcome;
  if (outcome === "cancelled") return { outcome: { outcome: "cancelled" } };
  if (kind === "plan") {
    return outcome === "accepted" || outcome === "rejected"
      ? { outcome: { outcome } }
      : undefined;
  }
  if (
    outcome !== "answered" ||
    !Array.isArray(value.outcome.answers) ||
    value.outcome.answers.length > 100
  ) {
    return undefined;
  }
  const answers: Array<{ questionId: string; selectedOptionIds: string[] }> =
    [];
  for (const answer of value.outcome.answers) {
    if (
      !isRecord(answer) ||
      typeof answer.questionId !== "string" ||
      !answer.questionId.trim() ||
      answer.questionId.length > 512 ||
      !Array.isArray(answer.selectedOptionIds) ||
      answer.selectedOptionIds.length > 100
    ) {
      return undefined;
    }
    const selectedOptionIds: string[] = [];
    for (const optionId of answer.selectedOptionIds) {
      if (
        typeof optionId !== "string" ||
        !optionId.trim() ||
        optionId.length > 512
      ) {
        return undefined;
      }
      selectedOptionIds.push(optionId);
    }
    answers.push({ questionId: answer.questionId, selectedOptionIds });
  }
  return { outcome: { outcome: "answered", answers } };
}

export function createCursorAcpClient(
  options: CursorAcpOptions,
): CursorAcpClient {
  const timeoutMs = asPositiveInt(
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const maxLineBytes = asPositiveInt(
    options.maxLineBytes,
    DEFAULT_MAX_LINE_BYTES,
  );
  const maxNestingDepth = asPositiveInt(
    options.maxNestingDepth,
    DEFAULT_MAX_NESTING_DEPTH,
  );
  const maxPendingRequests = asPositiveInt(
    options.maxPendingRequests,
    DEFAULT_MAX_PENDING_REQUESTS,
  );
  const listeners = new Set<(event: CursorProtectedEvent) => void>();
  const readySessions = new Set<string>();
  const pendingInbound = new Map<string, PendingInboundResponse>();
  const waiters = new Map<string, Set<() => void>>();
  const activePrompts = new Map<string, ActivePrompt>();
  let child: ChildProcess | undefined;
  let connection: ClientConnection | undefined;
  let context: ClientContext | undefined;
  let capabilities: CursorCapabilitySnapshot | undefined;
  let configOptions: unknown;
  let configSessionId: string | undefined;
  let configurationQueue: Promise<unknown> = Promise.resolve();
  function configure<T>(action: () => Promise<T>): Promise<T> {
    const next = configurationQueue.then(action);
    configurationQueue = next.catch(() => {});
    return next;
  }
  let initializePromise: Promise<CursorCapabilitySnapshot> | undefined;
  let startPromise: Promise<void> | undefined;
  let stopping = false;
  let closedError: Error | undefined;
  let pendingOutboundRequests = 0;

  function emit(event: CursorProtectedEvent): void {
    // Session metadata (usage, model/mode, title, commands) can arrive from
    // background bookkeeping. It neither proves this prompt executed nor
    // belongs to its turn. Content and actionable requests are engine evidence.
    const turnEvidence = ["content", "permission", "question", "plan", "todos", "task", "artifact"].includes(event.kind);
    const active =
      turnEvidence
        ? Array.from(activePrompts.values()).find(
            (prompt) =>
              prompt.sessionId === event.sessionId && prompt.writeAttempted,
          )
        : undefined;
    if (active) {
      if (!active.accepted) {
        active.accepted = true;
        emit({
          v: 1,
          kind: "delivery",
          sessionId: active.sessionId,
          intentId: active.intentId,
          state: "acceptedByACP",
        });
      }
      event = { ...event, intentId: active.intentId };
    }
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        options.onDiagnostic?.(
          `Cursor ACP event listener failed: ${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    }
  }

  function markSessionReady(sessionId: string): void {
    readySessions.add(sessionId);
    const sessionWaiters = waiters.get(sessionId);
    if (!sessionWaiters) return;
    waiters.delete(sessionId);
    for (const resolve of sessionWaiters) resolve();
  }

  function waitForSession(sessionId: string): Promise<void> {
    if (readySessions.has(sessionId)) return Promise.resolve();
    if (closedError) return Promise.reject(closedError);
    return new Promise((resolve) => {
      const sessionWaiters = waiters.get(sessionId) ?? new Set<() => void>();
      sessionWaiters.add(resolve);
      waiters.set(sessionId, sessionWaiters);
    });
  }

  function closeWith(error: Error): void {
    if (closedError) return;
    closedError = error;
    for (const prompt of activePrompts.values()) {
      if (prompt.writeAttempted && !prompt.terminalStateEmitted) {
        prompt.terminalStateEmitted = true;
        emit({
          v: 1,
          kind: "delivery",
          sessionId: prompt.sessionId,
          intentId: prompt.intentId,
          state: "unknown",
        });
      }
    }
    pendingInbound.clear();
    for (const sessionWaiters of waiters.values()) {
      for (const resolve of sessionWaiters) resolve();
    }
    waiters.clear();
    connection?.close(error);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
  }

  async function start(): Promise<void> {
    if (context && connection && !closedError) return;
    if (closedError) throw closedError;
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const spawn = options.spawn ?? spawnEngine;
      // `agent` is shared with other installed products. The dedicated Cursor
      // executable (or the installer-verified absolute path) owns this lane.
      const command = options.commandForTesting ?? resolveCliForLaunch("cursor");
      const args = options.args ?? ["acp"];
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (!child.stdin || !child.stdout || !child.stderr) {
        throw new CursorAcpClosedError(
          "Cursor ACP process did not expose stdio pipes",
        );
      }

      let stderrBytes = 0;
      let reportedStderr = false;
      child.stderr.on("data", (chunk: Buffer | string) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const bytes = Buffer.byteLength(chunk);
        const accepted = Math.min(bytes, MAX_STDERR_BYTES - stderrBytes);
        stderrBytes += accepted;
        if (!reportedStderr) {
          reportedStderr = true;
          options.onDiagnostic?.(`Cursor ACP stderr: ${accepted} bytes`);
        }
      });
      child.once("error", (error) =>
        closeWith(new CursorAcpClosedError(error.message)),
      );
      child.once("exit", (code, signal) => {
        if (stopping) return;
        const suffix = signal
          ? ` (${signal})`
          : code === null
            ? ""
            : ` (${code})`;
        closeWith(
          new CursorAcpClosedError(`Cursor ACP process closed${suffix}`),
        );
      });

      const app = createAcpSdkClient({ name: "Nexting Cursor Bridge" });
      app.onNotification(methods.client.session.update, ({ params }) => {
        const mapped = mapCursorAcpMessage({
          method: "session/update",
          params,
        });
        if (mapped.event) emit(mapped.event);
        else if (mapped.diagnostic) {
          options.onDiagnostic?.(
            `Cursor ACP ignored ${mapped.diagnostic.category}: ${mapped.diagnostic.method}`,
          );
        }
      });
      app.onRequest(
        methods.client.session.requestPermission,
        ({ params, requestId, signal }) => {
          if (pendingInbound.size >= maxPendingRequests) {
            return { outcome: { outcome: "cancelled" } };
          }
          const externalRequestId = safeRequestId(requestId);
          if (pendingInbound.has(externalRequestId)) {
            return { outcome: { outcome: "cancelled" } };
          }
          const mapped = mapCursorAcpMessage({
            method: "session/request_permission",
            params: { ...params, requestId: externalRequestId },
          });
          if (!mapped.event) return { outcome: { outcome: "cancelled" } };
          return new Promise<RequestPermissionResponse>((resolve) => {
            const allowedOptionIds = new Set(
              params.options.map((option) => option.optionId),
            );
            pendingInbound.set(externalRequestId, {
              method: "session/request_permission",
              responded: false,
              respond(result) {
                const normalized = normalizePermissionResult(
                  result,
                  allowedOptionIds,
                );
                if (!normalized || this.responded) return false;
                this.responded = true;
                resolve(normalized);
                return true;
              },
            });
            signal.addEventListener(
              "abort",
              () => {
                if (pendingInbound.delete(externalRequestId)) {
                  resolve({ outcome: { outcome: "cancelled" } });
                }
              },
              { once: true },
            );
            emit(mapped.event!);
          });
        },
      );
      const cursorExtensionMethods = [
        "cursor/ask_question",
        "cursor/create_plan",
        "cursor/update_todos",
        "cursor/task",
        "cursor/generate_image",
      ] as const;
      for (const method of cursorExtensionMethods) {
        app.onRequest<unknown, unknown>(
          method,
          (params) => params,
          ({ params, requestId, signal }) => {
            const record = isRecord(params) ? params : {};
            const externalRequestId = safeRequestId(
              typeof record.toolCallId === "string" && record.toolCallId.trim()
                ? record.toolCallId
                : requestId,
            );
            const mapped = mapCursorAcpMessage({
              method,
              params: { ...record, requestId: externalRequestId },
            });
            if (!mapped.event) return {};

            const blockingKind =
              method === "cursor/ask_question"
                ? "question"
                : method === "cursor/create_plan"
                  ? "plan"
                  : undefined;
            if (!blockingKind) {
              emit(mapped.event);
              return {};
            }
            if (
              pendingInbound.size >= maxPendingRequests ||
              pendingInbound.has(externalRequestId)
            ) {
              return { outcome: { outcome: "cancelled" } };
            }
            return new Promise<unknown>((resolve) => {
              pendingInbound.set(externalRequestId, {
                method,
                responded: false,
                respond(result) {
                  const normalized = normalizeExtensionResult(
                    blockingKind,
                    result,
                  );
                  if (!normalized || this.responded) return false;
                  this.responded = true;
                  resolve(normalized);
                  return true;
                },
              });
              signal.addEventListener(
                "abort",
                () => {
                  if (pendingInbound.delete(externalRequestId)) {
                    resolve({ outcome: { outcome: "cancelled" } });
                  }
                },
                { once: true },
              );
              emit(mapped.event!);
            });
          },
        );
      }

      const stream = createBoundedNdjsonStream(child.stdout, child.stdin, {
        protocolError: CursorAcpProtocolError,
        maxLineBytes,
        maxNestingDepth,
        onWriteAttempt(message) {
          if (!isRecord(message) || message.method !== "session/prompt") return;
          const params = isRecord(message.params) ? message.params : undefined;
          const meta =
            params && isRecord(params._meta) ? params._meta : undefined;
          const active =
            typeof meta?.nextingIntentId === "string"
              ? activePrompts.get(meta.nextingIntentId)
              : undefined;
          if (active) active.writeAttempted = true;
        },
        onWrite(message) {
          if (!isRecord(message) || message.method !== "session/prompt") return;
          const params = isRecord(message.params) ? message.params : undefined;
          const meta =
            params && isRecord(params._meta) ? params._meta : undefined;
          const intentId = meta?.nextingIntentId;
          if (typeof intentId !== "string") return;
          const active = activePrompts.get(intentId);
          if (!active || active.handedOff) return;
          active.handedOff = true;
          active.resolveHandoff();
          emit({
            v: 1,
            kind: "delivery",
            sessionId: active.sessionId,
            intentId,
            state: "handedOff",
          });
        },
      });
      connection = app.connect(stream);
      context = connection.agent;
      void connection.closed.then(() => {
        if (!stopping) closeWith(new CursorAcpClosedError());
      });
    })().catch((error) => {
      const normalized =
        error instanceof Error
          ? error
          : new CursorAcpClosedError("Cursor ACP failed to start");
      closeWith(normalized);
      throw normalized;
    });
    return startPromise;
  }

  async function request<T>(
    operation: string,
    perform: () => Promise<T>,
  ): Promise<T> {
    await start();
    if (closedError) throw closedError;
    if (pendingOutboundRequests >= maxPendingRequests) {
      throw new CursorAcpProtocolError(
        "Cursor ACP pending request limit reached",
      );
    }
    pendingOutboundRequests += 1;
    const startedAt = performance.now();
    let outcome = "failed";
    let failureKind = "";
    const measure = [
      "initialize", "session/new", "session/resume", "session/load",
      "session/set_config_option", "session/prompt",
    ].includes(operation);
    if (measure) options.onDiagnostic?.(`Cursor ACP ${operation} started`);
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline =
        operation === "session/prompt"
          ? (options.promptTimeoutMs ?? 0)
          : ["session/new", "session/resume", "session/load"].includes(
                operation,
              )
            ? asPositiveInt(options.sessionSetupTimeoutMs, 120_000)
            : timeoutMs;
      const result = deadline === 0 ? await perform() : await Promise.race([
        perform(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new CursorAcpTimeoutError(operation, deadline);
            closeWith(error);
            reject(error);
          }, deadline);
          timer.unref?.();
        }),
      ]);
      outcome = "completed";
      return result;
    } catch (error) {
      failureKind = ` (${cursorAcpFailureKind(error)})`;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      pendingOutboundRequests -= 1;
      if (measure) options.onDiagnostic?.(
        `Cursor ACP ${operation} ${outcome} in ${Math.round(performance.now() - startedAt)}ms${failureKind}`,
      );
    }
  }

  async function initialize(): Promise<CursorCapabilitySnapshot> {
    if (closedError) throw closedError;
    if (capabilities) return capabilities;
    if (initializePromise) return initializePromise;
    initializePromise = request("initialize", async () => {
      const result = await context!.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          ...(options.parameterizedModelPicker ? { _meta: { parameterizedModelPicker: true } } : {}),
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { configOptions: { boolean: {} } },
          plan: {},
        },
        clientInfo: { name: "nexting-cursor-bridge", version: "1" },
      });
      capabilities = normalizeCursorCapabilities(result);
      return capabilities;
    });
    try {
      return await initializePromise;
    } catch (error) {
      initializePromise = undefined;
      throw error;
    }
  }

  async function sessionRequest<T>(
    operation: string,
    perform: () => Promise<T>,
  ): Promise<T> {
    await initialize();
    return request(operation, perform);
  }

  function updateSessionCapabilities(result: {
    modes?: unknown;
    configOptions?: unknown;
  }, sessionId: string): CursorCapabilitySnapshot {
    configOptions = result.configOptions;
    configSessionId = sessionId;
    capabilities = normalizeCursorCapabilities({
      ...capabilities,
      protocolVersion: capabilities?.protocolVersion,
      agentInfo: {
        name: capabilities?.agentName,
        version: capabilities?.agentVersion,
      },
      authMethods: capabilities?.authMethodIds.map((id) => ({ id })),
      modes: result.modes ?? {
        availableModes: capabilities?.modeIds.map((id) => ({ id })),
      },
      configOptions: result.configOptions,
      agentCapabilities: {
        loadSession: capabilities?.supports.load,
        promptCapabilities: { image: capabilities?.supports.images },
        sessionCapabilities: {
          list: capabilities?.supports.list ? {} : undefined,
          resume: capabilities?.supports.resume ? {} : undefined,
          close: capabilities?.supports.close ? {} : undefined,
          sessionInfoUpdate: capabilities?.supports.sessionInfoUpdate,
        },
        worktree: capabilities?.supports.worktree,
      },
    });
    return capabilities;
  }

  async function setConfigOption(sessionId: string, configId: string, value: unknown): Promise<CursorCapabilitySnapshot> {
    if (!sessionId.trim() || !configId.trim() || configId.length > 512)
      throw new CursorAcpProtocolError("Cursor config session and option ids are required");
    const result = await sessionRequest("session/set_config_option", () =>
      context!.request(methods.agent.session.setConfigOption, { sessionId, configId, value } as never));
    return updateSessionCapabilities(result, sessionId);
  }

  function currentOptions(): Record<string, unknown>[] {
    return Array.isArray(configOptions) ? configOptions.filter(isRecord) : [];
  }

  const api: CursorAcpClient = {
    isAvailable: () => Boolean(capabilities && connection && !closedError && !stopping),
    initialize,
    async authenticate(methodId) {
      const snapshot = await initialize();
      if (!snapshot.authMethodIds.includes(methodId)) return "unsupported";
      try {
        await request("authenticate", () =>
          context!.request(methods.agent.authenticate, { methodId }),
        );
        return "authenticated";
      } catch (error) {
        if (
          error instanceof CursorAcpTimeoutError ||
          error instanceof CursorAcpClosedError
        ) {
          throw error;
        }
        return "failed";
      }
    },
    async listSessions(cursor) {
      const snapshot = await initialize();
      if (!snapshot.supports.list)
        throw new CursorAcpUnsupportedError("session/list");
      const result = await sessionRequest<ListSessionsResponse>(
        "session/list",
        () =>
          context!.request(
            methods.agent.session.list,
            cursor ? { cursor } : {},
          ),
      );
      return {
        sessions: result.sessions,
        nextCursor: result.nextCursor ?? undefined,
      };
    },
    async newSession(input) {
      const result = await sessionRequest("session/new", () =>
        context!.request(methods.agent.session.new, {
          cwd: input.cwd,
          additionalDirectories: input.additionalDirectories,
          mcpServers: input.mcpServers ?? [],
        }),
      );
      markSessionReady(result.sessionId);
      const negotiated = updateSessionCapabilities(result, result.sessionId);
      emit({
        v: 1,
        kind: "session_ready",
        sessionId: result.sessionId,
        capabilities: negotiated,
      });
      return { sessionId: result.sessionId };
    },
    async resumeSession(input) {
      const snapshot = await initialize();
      if (!snapshot.supports.resume) {
        throw new CursorAcpUnsupportedError("session/resume");
      }
      const result = await sessionRequest("session/resume", () =>
        context!.request(methods.agent.session.resume, {
          sessionId: input.sessionId,
          cwd: input.cwd,
          additionalDirectories: input.additionalDirectories,
          mcpServers: input.mcpServers ?? [],
        }),
      );
      updateSessionCapabilities(result, input.sessionId);
      markSessionReady(input.sessionId);
    },
    async loadSession(input) {
      const snapshot = await initialize();
      if (!snapshot.supports.load)
        throw new CursorAcpUnsupportedError("session/load");
      const result = await sessionRequest("session/load", () =>
        context!.request(methods.agent.session.load, {
          sessionId: input.sessionId,
          cwd: input.cwd,
          additionalDirectories: input.additionalDirectories,
          mcpServers: input.mcpServers ?? [],
        }),
      ).catch((error: unknown) => {
        if (isRecord(error) && isRecord(error.data) && error.data.message === `Session "${input.sessionId}" not found`)
          throw new Error("cursor_acp_session_not_found");
        throw error;
      });
      updateSessionCapabilities(result, input.sessionId);
      markSessionReady(input.sessionId);
    },
    async closeSession(sessionId) {
      const snapshot = await initialize();
      if (!snapshot.supports.close)
        throw new CursorAcpUnsupportedError("session/close");
      await sessionRequest("session/close", () =>
        context!.request(methods.agent.session.close, { sessionId }),
      );
      readySessions.delete(sessionId);
    },
    setConfigOption(sessionId, configId, value) {
      return configure(() => setConfigOption(sessionId, configId, value));
    },
    setModelSettings(sessionId, settings, selectionOptions) {
      return configure(async () => {
        const snapshot = await initialize();
        const model = settings.model === "auto" ? "default" : settings.model;
        // Older agents may ignore the extension and still advertise variants.
        if (!options.parameterizedModelPicker || !snapshot.modelIds.includes(model))
          return setConfigOption(sessionId, "model", resolveCursorContinuationModel(settings, snapshot.modelIds));
        if (configSessionId !== sessionId || !currentOptions().some(option => option.id === "model" && option.currentValue === model))
          await setConfigOption(sessionId, "model", model);
        const canonical = (id: string) => ["effort", "reasoning", "reasoning_effort"].includes(id) ? "effort" : id;
        const updates = Object.entries(settings.parameters).flatMap(([id, value]) => {
          const matches = currentOptions().filter(option => typeof option.id === "string" && canonical(option.id) === canonical(id));
          const option = matches.length === 1 ? matches[0] : undefined;
          // Ordinary CLI aliases omit the Fast-off suffix even for models
          // without Fast. Captured Desktop settings never enable this exception.
          if (matches.length === 0 && id === "fast" && value === "false" && selectionOptions?.allowAbsentFastOff)
            return [];
          if (!option || !Array.isArray(option.options) ||
              !option.options.some(choice => isRecord(choice) && choice.value === value))
            throw new Error("cursor_source_settings_unsupported");
          return [{ id: String(option.id), value }];
        });
        for (const update of updates) {
          if (!currentOptions().some(option => option.id === update.id && option.currentValue === update.value))
            await setConfigOption(sessionId, update.id, update.value);
        }
        // Acknowledgement alone is insufficient: check the resulting selection.
        for (const update of [{ id: "model", value: model }, ...updates]) {
          if (!currentOptions().some(option => option.id === update.id && option.currentValue === update.value))
            throw new Error("cursor_source_settings_not_applied");
        }
        return capabilities!;
      });
    },
    async prompt(sessionId, blocks, intentId) {
      if (
        !sessionId.trim() ||
        sessionId.length > 512 ||
        !intentId.trim() ||
        intentId.length > 512
      ) {
        throw new CursorAcpProtocolError(
          "Cursor prompt session and intent ids are required",
        );
      }
      const snapshot = await initialize();
      const promptBlocks = normalizePromptBlocks(
        blocks,
        snapshot.supports.images,
      );
      await waitForSession(sessionId);
      if (closedError) throw closedError;
      if (activePrompts.has(intentId)) {
        throw new CursorAcpProtocolError(
          "Cursor prompt intent id is already active",
        );
      }
      let resolveHandoff!: () => void;
      const active: ActivePrompt = {
        sessionId,
        intentId,
        handedOff: false,
        writeAttempted: false,
        accepted: false,
        handoff: new Promise<void>((resolve) => {
          resolveHandoff = resolve;
        }),
        resolveHandoff: () => resolveHandoff(),
        terminalStateEmitted: false,
      };
      activePrompts.set(intentId, active);
      try {
        const responsePromise = sessionRequest("session/prompt", () =>
          context!.request(methods.agent.session.prompt, {
            sessionId,
            prompt: promptBlocks,
            _meta: { nextingIntentId: intentId },
          }),
        );
        const result = await responsePromise;
        await active.handoff;
        active.terminalStateEmitted = true;
        emit({
          v: 1,
          kind: "delivery",
          sessionId,
          intentId,
          state: "completed",
          stopReason: result.stopReason,
        });
        return { stopReason: result.stopReason };
      } catch (error) {
        if (!active.terminalStateEmitted) {
          active.terminalStateEmitted = true;
          // The CLI's own error answer ends the turn with a reason; only an
          // ambiguous loss (closed pipe, timeout) stays unknown.
          const verdict = active.writeAttempted && !closedError
            ? classifyCursorPromptError(error)
            : null;
          if (verdict) {
            emit({
              v: 1,
              kind: "delivery",
              sessionId,
              intentId,
              state: "completed",
              stopReason: verdict.kind === "cancelled" ? "cancelled" : "error",
              ...(verdict.kind === "refused" ? { code: verdict.code } : {}),
            });
          } else {
            emit({
              v: 1,
              kind: "delivery",
              sessionId,
              intentId,
              state: active.writeAttempted ? "unknown" : "failedBeforeHandoff",
            });
          }
        }
        throw error;
      } finally {
        activePrompts.delete(intentId);
      }
    },
    cancel(sessionId) {
      if (!context || closedError) return;
      void context
        .notify(methods.agent.session.cancel, { sessionId })
        .catch(() => undefined);
    },
    respond(requestId, result) {
      const pending = pendingInbound.get(requestId);
      if (!pending || pending.responded || !pending.respond(result))
        return false;
      pendingInbound.delete(requestId);
      return true;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async stop(reason) {
      if (stopping) return;
      stopping = true;
      const error = new CursorAcpClosedError(`Cursor ACP stopped: ${reason}`);
      closedError ??= error;
      connection?.close(error);
      if (child?.stdin && !child.stdin.destroyed) child.stdin.end();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child && child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            resolve();
          }, 500);
          timer.unref?.();
          child!.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };

  return api;
}
