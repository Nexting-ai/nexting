import { randomUUID } from "node:crypto";
import { grokSessionMeta } from "./permission.js";
import {
  grokSessionAction,
  type GrokProjectedSession,
} from "./occupancy.js";
import {
  grokAcpIsSessionUpdate,
  grokAcpProjectUpdate,
} from "./acp-update.js";
import {
  GB_CONTROL_REQUEST,
  GB_EVENT,
  type GbControlRequest,
  type GbEvent,
} from "./protocol.js";

export type AcpTransport = {
  send: (msg: unknown) => void;
  onMessage: (handler: (msg: unknown) => void) => void;
  onClose?: (handler: (error: Error) => void) => void;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

/** A live ACP `session/request_permission` waiting for the phone. */
type PermissionRequest = {
  /** JSON-RPC id of Grok's request; the response must echo it. */
  rpcId: string | number | null;
  sessionId: string;
  options: unknown;
};

export type GrokPermissionAnswer =
  | "ok"
  | "already_answered"
  | "unknown"
  | "no_option";

function isRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

/** Map a phone decision onto an option Grok actually offered. */
function selectPermissionOption(
  options: unknown,
  allow: boolean,
  payload: unknown,
): string | undefined {
  const offered = (Array.isArray(options) ? options : []).flatMap(raw => {
    const o = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    return typeof o.optionId === "string" && o.optionId
      ? [{ optionId: o.optionId, kind: String(o.kind ?? "") }]
      : [];
  });
  // An explicit ACP outcome (Next / account control path) wins when Grok
  // offered that option and it agrees with the allow/deny decision.
  const p = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const outcome = p.outcome && typeof p.outcome === "object" ? p.outcome as Record<string, unknown> : {};
  const explicit = typeof outcome.optionId === "string" ? outcome.optionId
    : typeof p.optionId === "string" ? p.optionId : undefined;
  const chosen = offered.find(o => o.optionId === explicit);
  if (chosen && chosen.kind.startsWith(allow ? "allow_" : "reject_")) return chosen.optionId;
  const kinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const match = offered.find(o => o.kind === kind);
    if (match) return match.optionId;
  }
  return undefined;
}

export function createGrokAcpClient(transport: AcpTransport, options: {
  /** Advertise ACP client file delegation. Only a shared-leader connection
   * may: the leader performs file I/O itself. A private no-leader agent
   * honors the capability and would wait forever on `fs/*` requests this
   * client does not serve, instead of writing and asking for permission. */
  delegateFileSystem?: boolean;
} = {}) {
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const inflightPrompts = new Map<string, { id: number; promise: Promise<unknown> }>();
  const notificationRequests = new Map<string, string>();
  const answered = new Set<string>();
  const permissions = new Map<string, PermissionRequest>();
  // Grok numbers its requests per connection; a fresh client restarts at the
  // same ids, so the epoch keeps a reconnected prompt from colliding with an
  // earlier one that Cloud already saw resolved.
  const permissionEpoch = randomUUID().slice(0, 8);
  const listeners = new Set<(frame: GbEvent | GbControlRequest) => void>();
  let closed: Error | undefined;
  transport.onClose?.(error => {
    closed = error;
    for (const wait of pending.values()) wait.reject(error);
    pending.clear();
    // Grok's requests died with the connection; nothing is waiting on them.
    permissions.clear();
  });

  transport.onMessage((raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    // Grok's own requests carry ids too; only a message without a method is
    // a response to one of ours.
    if (msg.method === undefined && typeof msg.id === "number" && pending.has(msg.id)) {
      const wait = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        wait.reject(new Error(JSON.stringify(msg.error)));
      } else {
        wait.resolve(msg.result);
      }
      return;
    }
    if (grokAcpIsSessionUpdate(String(msg.method ?? ""))) {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const update = (params.update ?? params) as Record<string, unknown>;
      const projected = grokAcpProjectUpdate(update);
      emit({
        type: GB_EVENT,
        sessionId: String(params.sessionId ?? ""),
        kind: projected.kind,
        payload: {
          ...update,
          ...(notificationRequests.get(String(params.sessionId ?? "")) ? { requestId: notificationRequests.get(String(params.sessionId ?? "")) } : {}),
          text: projected.text,
          ...(projected.kind === "error" ? { error: projected.text } : {}),
          content:
            update.content && typeof update.content === "object"
              ? update.content
              : { text: projected.text },
        },
      });
      return;
    }
    if (msg.method === "session/request_permission") {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const sessionId = String(params.sessionId ?? "");
      // Standard ACP identifies the request only by its JSON-RPC id.
      const rpcId = isRpcId(msg.id) ? msg.id : null;
      const named = params.promptId ?? params.requestId;
      const promptId = named !== undefined && named !== null && String(named)
        ? String(named)
        : rpcId !== null ? `acp-${permissionEpoch}-${String(rpcId)}` : "";
      if (!promptId) return;
      permissions.set(promptId, { rpcId, sessionId, options: params.options });
      emit({
        type: GB_CONTROL_REQUEST,
        turnRequestId: notificationRequests.get(sessionId),
        sessionId,
        promptId,
        payload: params,
      });
      return;
    }
    // Any other agent request this client does not serve gets an immediate
    // JSON-RPC error, so the agent can continue instead of waiting forever.
    if (typeof msg.method === "string" && isRpcId(msg.id)) {
      try {
        transport.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not supported: ${msg.method}` } });
      } catch { /* connection already closing */ }
    }
  });

  function emit(frame: GbEvent | GbControlRequest) {
    for (const listener of listeners) listener(frame);
  }

  function request(method: string, params: unknown): Promise<unknown> {
    if (closed) return Promise.reject(closed);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { transport.send({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }

  function notify(method: string, params: unknown): void {
    transport.send({ jsonrpc: "2.0", method, params });
  }

  function requestPrompt(
    sessionId: string,
    params: unknown,
  ): Promise<unknown> {
    if (closed) return Promise.reject(closed);
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { transport.send({ jsonrpc: "2.0", id, method: "session/prompt", params }); }
      catch (error) { pending.delete(id); reject(error); }
    });
    inflightPrompts.set(sessionId, { id, promise });
    return promise.finally(() => {
      const current = inflightPrompts.get(sessionId);
      if (current?.id === id) inflightPrompts.delete(sessionId);
    });
  }

  return {
    onFrame(listener: (frame: GbEvent | GbControlRequest) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize() {
      return request("initialize", {
        protocolVersion: 1,
        clientCapabilities: options.delegateFileSystem === false
          ? { fs: { readTextFile: false, writeTextFile: false } }
          : { fs: { readTextFile: true, writeTextFile: true } },
      });
    },
    async sessionNew(input: {
      cwd: string;
      permissionMode: string;
      mcpServers?: unknown[];
      model?: string;
      effort?: string;
    }) {
      return request("session/new", {
        cwd: input.cwd,
        mcpServers: input.mcpServers ?? [],
        _meta: {
          ...grokSessionMeta(input.permissionMode),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
        },
      });
    },
    sessionLoad(
      sessionId: string,
      cwd: string,
      rows: GrokProjectedSession[],
      mcpServers: unknown[] = [],
    ) {
      const action = grokSessionAction(sessionId, rows);
      if (!action.load) {
        return Promise.reject(new Error(action.reason));
      }
      return request("session/load", {
        sessionId,
        cwd,
        mcpServers,
      });
    },
    sessionRename(sessionId: string, title: string) {
      return request("x.ai/session/rename", { sessionId, title });
    },
    sessionPrompt(
      sessionId: string,
      text: string,
      requestId?: string,
      images: Array<{ data: string; mimeType: string }> = [],
    ) {
      const prompt: Array<Record<string, string>> = [];
      if (text.trim()) prompt.push({ type: "text", text });
      for (const image of images.slice(0, 8)) {
        if (!image.data || !image.mimeType.startsWith("image/")) continue;
        prompt.push({
          type: "image",
          data: image.data,
          mimeType: image.mimeType,
        });
      }
      if (prompt.length === 0) {
        prompt.push({ type: "text", text: text || " " });
      }
      if (requestId) notificationRequests.set(sessionId, requestId);
      return requestPrompt(sessionId, {
        sessionId,
        prompt,
        ...(requestId ? { _meta: { requestId } } : {}),
      }).then(result => {
        const value = result && typeof result === "object" ? result as Record<string, unknown> : {};
        const reason = String(value.stopReason ?? value.stop_reason ?? "").toLowerCase();
        const outcome = ["end_turn", "completed"].includes(reason) ? "completed"
          : ["error", "failed"].includes(reason) ? "failed"
          : ["cancelled", "canceled", "aborted"].includes(reason) ? "cancelled" : undefined;
        if (requestId && outcome) emit({ type: GB_EVENT, sessionId, kind: "activity_status", payload: { active: false, requestId, outcome } });
        return result;
      }).finally(() => {
        if (notificationRequests.get(sessionId) === requestId) notificationRequests.delete(sessionId);
      });
    },
    sessionCancel(sessionId: string) {
      // ACP session/cancel is a notification. Sending it as a request makes
      // Grok answer -32601 Method not found and the phone stop coin dies.
      notify("session/cancel", { sessionId });
      // ACP: the client answers its open permission requests as cancelled.
      for (const [promptId, request] of permissions) {
        if (request.sessionId !== sessionId) continue;
        permissions.delete(promptId);
        answered.add(promptId);
        if (request.rpcId !== null) {
          transport.send({ jsonrpc: "2.0", id: request.rpcId, result: { outcome: { outcome: "cancelled" } } });
        }
      }
      const flight = inflightPrompts.get(sessionId);
      if (!flight) return Promise.resolve();
      notify("$/cancel_request", { requestId: flight.id });
      return flight.promise.then(
        () => undefined,
        () => undefined,
      );
    },
    answerPermission(input: {
      sessionId: string;
      promptId: string;
      allow: boolean;
      payload?: unknown;
    }): GrokPermissionAnswer {
      if (answered.has(input.promptId)) return "already_answered";
      const request = permissions.get(input.promptId);
      if (!request || request.sessionId !== input.sessionId) return "unknown";
      if (request.rpcId === null) {
        // Legacy Grok notification carrying its own promptId (no JSON-RPC id).
        permissions.delete(input.promptId);
        answered.add(input.promptId);
        transport.send({
          jsonrpc: "2.0",
          method: "session/request_permission/response",
          params: {
            sessionId: input.sessionId,
            promptId: input.promptId,
            allow: input.allow,
            payload: input.payload,
          },
        });
        return "ok";
      }
      const optionId = selectPermissionOption(request.options, input.allow, input.payload);
      if (!optionId && input.allow) return "no_option";
      // A deny with no reject option offered still must not run the tool.
      const outcome = optionId
        ? { outcome: "selected", optionId }
        : { outcome: "cancelled" };
      transport.send({ jsonrpc: "2.0", id: request.rpcId, result: { outcome } });
      permissions.delete(input.promptId);
      answered.add(input.promptId);
      return "ok";
    },
  };
}
