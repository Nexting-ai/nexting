import type { CursorCapabilitySnapshot } from "./acp-capabilities.js";

export type CursorDeliveryState =
  | "queued"
  | "handedOff"
  | "acceptedByACP"
  | "completed"
  | "failedBeforeHandoff"
  | "unknown";

export type CursorProtectedEvent = (
  | {
      v: 1;
      kind: "session_ready";
      sessionId: string;
      capabilities: CursorCapabilitySnapshot;
    }
  | { v: 1; kind: "content"; sessionId: string; block: unknown }
  | {
      v: 1;
      kind: "activity";
      sessionId: string;
      state: "working" | "needs_input" | "idle" | "completed" | "failed";
    }
  | {
      v: 1;
      kind: "permission" | "question" | "plan";
      sessionId: string;
      requestId: string;
      payload: unknown;
    }
  | {
      v: 1;
      kind: "todos" | "task" | "artifact" | "session_info";
      sessionId: string;
      payload: unknown;
    }
  | {
      v: 1;
      kind: "delivery";
      sessionId: string;
      intentId: string;
      state: CursorDeliveryState;
      stopReason?: string;
      code?: string;
    }) & { intentId?: string };

export type CursorAcpDiagnostic = {
  method: string;
  category: "unsupported_extension" | "unsupported_update" | "invalid_payload";
};

export type CursorEventMapResult = {
  event?: CursorProtectedEvent;
  diagnostic?: CursorAcpDiagnostic;
};

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const CONTENT_UPDATES = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);

const SESSION_INFO_UPDATES = new Set([
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
]);

const EXTENSION_KINDS = {
  "cursor/ask_question": "question",
  "cursor/create_plan": "plan",
  "cursor/update_todos": "todos",
  "cursor/task": "task",
  "cursor/generate_image": "artifact",
} as const;

const SAFE_EXTENSION_FIELDS = new Set([
  "title",
  "description",
  "question",
  "questions",
  "plan",
  "items",
  "todos",
  "status",
  "content",
  "mimeType",
  "artifactId",
  "toolCallId",
  "pathToken",
  "width",
  "height",
  "imageDataChars",
]);

const SAFE_EXTENSION_NESTED_FIELDS = new Set([
  ...SAFE_EXTENSION_FIELDS,
  "id",
  "text",
  "name",
  "label",
  "value",
  "selected",
  "priority",
  "children",
  "completed",
  "prompt",
  "options",
  "questionId",
  "optionId",
  "selectedOptionIds",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 512 ? trimmed : undefined;
}

function safeJson(value: unknown, depth = 0): JsonValue | undefined {
  if (depth > 8) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return typeof value === "string" && value.length > 100_000
      ? value.slice(0, 100_000)
      : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 1_000).flatMap((entry) => {
      const normalized = safeJson(entry, depth + 1);
      return normalized === undefined ? [] : [normalized];
    });
  }
  if (!isRecord(value)) return undefined;
  const result: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).sort().slice(0, 200)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const normalized = safeJson(value[key], depth + 1);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

function pickSafeExtensionPayload(params: Record<string, unknown>): Record<string, JsonValue> {
  const payload: Record<string, JsonValue> = {};
  for (const field of SAFE_EXTENSION_FIELDS) {
    const normalized = safeExtensionJson(params[field]);
    if (normalized !== undefined) payload[field] = normalized;
  }
  return payload;
}

function safeExtensionJson(value: unknown, depth = 0): JsonValue | undefined {
  if (depth > 8) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return typeof value === "string" && value.length > 100_000
      ? value.slice(0, 100_000)
      : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 1_000).flatMap((entry) => {
      const normalized = safeExtensionJson(entry, depth + 1);
      return normalized === undefined ? [] : [normalized];
    });
  }
  if (!isRecord(value)) return undefined;
  const result: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).sort().slice(0, 200)) {
    if (!SAFE_EXTENSION_NESTED_FIELDS.has(key)) continue;
    const normalized = safeExtensionJson(value[key], depth + 1);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

function invalid(method: string): CursorEventMapResult {
  return { diagnostic: { method, category: "invalid_payload" } };
}

function mapStandardUpdate(
  method: string,
  sessionId: string,
  update: Record<string, unknown>,
): CursorEventMapResult {
  const updateKind = requiredString(update.sessionUpdate);
  if (!updateKind) return invalid(method);
  const block = safeJson(update);
  if (!block) return invalid(method);

  if (CONTENT_UPDATES.has(updateKind)) {
    return { event: { v: 1, kind: "content", sessionId, block } };
  }
  if (updateKind === "plan" || updateKind === "plan_update" || updateKind === "plan_removed") {
    const requestId =
      requiredString(update.requestId) ?? requiredString(update.planId) ?? `plan:${sessionId}`;
    return { event: { v: 1, kind: "plan", sessionId, requestId, payload: block } };
  }
  if (SESSION_INFO_UPDATES.has(updateKind)) {
    return { event: { v: 1, kind: "session_info", sessionId, payload: block } };
  }
  return { diagnostic: { method, category: "unsupported_update" } };
}

export function mapCursorAcpMessage(message: unknown): CursorEventMapResult {
  if (!isRecord(message)) return invalid("unknown");
  const method = requiredString(message.method) ?? "unknown";
  const params = isRecord(message.params) ? message.params : undefined;
  if (!params) return invalid(method);

  const sessionId = requiredString(params.sessionId);
  if (!sessionId) return invalid(method);

  if (method === "session/update") {
    return isRecord(params.update)
      ? mapStandardUpdate(method, sessionId, params.update)
      : invalid(method);
  }

  if (method === "session/request_permission") {
    const requestId = requiredString(params.requestId);
    if (!requestId) return invalid(method);
    const payload = safeJson({ toolCall: params.toolCall, options: params.options });
    if (!payload) return invalid(method);
    return { event: { v: 1, kind: "permission", sessionId, requestId, payload } };
  }

  const extensionKind = EXTENSION_KINDS[method as keyof typeof EXTENSION_KINDS];
  if (extensionKind) {
    const payload = pickSafeExtensionPayload(params);
    if (extensionKind === "artifact") {
      const imageData =
        typeof params.imageData === "string"
          ? params.imageData
          : typeof params.image_data === "string"
            ? params.image_data
            : typeof params.data === "string"
              ? params.data
              : undefined;
      if (
        imageData &&
        imageData.length <= 3_000_000 &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(imageData)
      ) {
        payload.imageData = imageData;
        payload.imageDataChars = imageData.length;
      } else if (imageData) {
        payload.imageDataChars = imageData.length;
      }
    }
    if (extensionKind === "question" || extensionKind === "plan") {
      const requestId =
        requiredString(params.requestId) ?? requiredString(params.toolCallId);
      if (!requestId) return invalid(method);
      return { event: { v: 1, kind: extensionKind, sessionId, requestId, payload } };
    }
    return { event: { v: 1, kind: extensionKind, sessionId, payload } };
  }

  return { diagnostic: { method, category: "unsupported_extension" } };
}
