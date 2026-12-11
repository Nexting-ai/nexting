import type { TranslatedFrame } from "../stream-translate.js";

export const CODEX_CONTROL_VERSION = 1 as const;

export const CODEX_CONTROL_METHODS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
] as const;

export type CodexControlMethod = (typeof CODEX_CONTROL_METHODS)[number];
export type CodexRequestId = string | number;

export type CodexServerRequest = {
  id: CodexRequestId;
  method: string;
  params: Record<string, unknown>;
};

export type CodexServerRequestResolved = {
  threadId: string;
  requestId: CodexRequestId;
};

export type CodexControlKind =
  | "command_execution"
  | "file_change"
  | "user_input"
  | "permissions"
  | "mcp_elicitation";

type JsonRpcResponse = {
  id: CodexRequestId;
  result: Record<string, unknown>;
};

export type CodexControlDescriptor = {
  method: CodexControlMethod;
  requestId: CodexRequestId;
  params: Record<string, unknown>;
};

type OpenControl = {
  controlRequestId: string;
  rpcId: CodexRequestId;
  rpcKey: string;
  method: CodexControlMethod;
  params: Record<string, unknown>;
  responded: boolean;
};

const METHOD_META: Record<
  CodexControlMethod,
  { kind: CodexControlKind; toolName: string }
> = {
  "item/commandExecution/requestApproval": {
    kind: "command_execution",
    toolName: "CodexCommandApproval",
  },
  "item/fileChange/requestApproval": {
    kind: "file_change",
    toolName: "CodexFileChangeApproval",
  },
  "item/tool/requestUserInput": {
    kind: "user_input",
    toolName: "CodexUserInput",
  },
  "item/permissions/requestApproval": {
    kind: "permissions",
    toolName: "CodexPermissionsApproval",
  },
  "mcpServer/elicitation/request": {
    kind: "mcp_elicitation",
    toolName: "CodexMcpElicitation",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isControlMethod(method: string): method is CodexControlMethod {
  return Object.prototype.hasOwnProperty.call(METHOD_META, method);
}

function rpcKey(id: CodexRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function isJsonValue(value: unknown): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.values(value).every(isJsonValue);
}

function cloneJsonRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  if (!isJsonValue(value)) return {};
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (!isJsonValue(left) || !isJsonValue(right)) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * True when `granted` contains no capability that was absent from `requested`.
 * Missing properties are narrower. Arrays are sets: every granted entry must
 * have appeared verbatim in the request.
 */
function isPermissionSubset(granted: unknown, requested: unknown): boolean {
  if (granted === undefined) return true;
  if (Array.isArray(granted)) {
    if (!Array.isArray(requested)) return false;
    return granted.every((candidate) =>
      requested.some((allowed) => deepEqual(candidate, allowed)),
    );
  }
  if (isRecord(granted)) {
    if (!isRecord(requested)) return false;
    return Object.entries(granted).every(
      ([key, value]) =>
        Object.prototype.hasOwnProperty.call(requested, key) &&
        isPermissionSubset(value, requested[key]),
    );
  }
  return deepEqual(granted, requested);
}

export function normalizeCodexControlRequest(
  request: CodexServerRequest,
  controlRequestId: string,
): Extract<TranslatedFrame, { type: "control_request" }> {
  if (
    !isControlMethod(request.method) ||
    (typeof request.id !== "string" && typeof request.id !== "number") ||
    !isRecord(request.params)
  ) {
    throw new Error("unsupported Codex control request");
  }
  const meta = METHOD_META[request.method];
  const params = cloneJsonRecord(request.params);
  return {
    type: "control_request",
    controlRequestId,
    toolName: meta.toolName,
    input: {
      // Keep the official request fields at the top level for old clients that
      // already know how to render `input.questions`.
      ...params,
      codexControl: {
        version: CODEX_CONTROL_VERSION,
        method: request.method,
        kind: meta.kind,
        requestId: request.id,
        threadId:
          typeof params.threadId === "string" ? params.threadId : undefined,
        turnId:
          typeof params.turnId === "string" || params.turnId === null
            ? params.turnId
            : undefined,
        itemId: typeof params.itemId === "string" ? params.itemId : undefined,
        params,
      },
    },
  };
}

export function codexDesktopControlRequestId(
  method: CodexControlMethod,
  requestId: CodexRequestId,
): string {
  return `codex-desktop:${encodeURIComponent(method)}:${typeof requestId}:${encodeURIComponent(String(requestId))}`;
}

export function codexControlDescriptorFromInput(
  input: unknown,
): CodexControlDescriptor | null {
  if (!isRecord(input) || !isRecord(input.codexControl)) return null;
  const control = input.codexControl;
  if (
    control.version !== CODEX_CONTROL_VERSION ||
    typeof control.method !== "string" ||
    !isControlMethod(control.method) ||
    (typeof control.requestId !== "string" &&
      typeof control.requestId !== "number") ||
    !isRecord(control.params)
  ) {
    return null;
  }
  return {
    method: control.method,
    requestId: control.requestId,
    params: cloneJsonRecord(control.params),
  };
}

function advertisedCommandDecisions(
  params: Record<string, unknown>,
): unknown[] {
  return Array.isArray(params.availableDecisions)
    ? params.availableDecisions
    : ["accept", "acceptForSession", "decline", "cancel"];
}

function normalizeCommandDecision(
  updatedInput: unknown,
  params: Record<string, unknown>,
): unknown | null {
  const input = isRecord(updatedInput) ? updatedInput : {};
  // Compatibility with the old phone's explicit "allow" action. Do not treat
  // an arbitrary echoed request object as approval.
  const decision = input.allow === true ? "accept" : input.decision;
  if (decision === undefined) return null;
  return advertisedCommandDecisions(params).some((v) => deepEqual(v, decision))
    ? decision
    : null;
}

function normalizeFileDecision(updatedInput: unknown): string | null {
  const input = isRecord(updatedInput) ? updatedInput : {};
  const decision = input.allow === true ? "accept" : input.decision;
  return typeof decision === "string" &&
    ["accept", "acceptForSession", "decline", "cancel"].includes(decision)
    ? decision
    : null;
}

function normalizeUserInput(
  updatedInput: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!isRecord(updatedInput) || !isRecord(updatedInput.answers)) return null;
  const questions = Array.isArray(params.questions) ? params.questions : [];
  const questionById = new Map<string, Record<string, unknown>>();
  for (const value of questions) {
    if (!isRecord(value) || typeof value.id !== "string") return null;
    questionById.set(value.id, value);
  }
  const supplied = Object.entries(updatedInput.answers);
  if (
    supplied.length !== questionById.size ||
    supplied.some(([id]) => !questionById.has(id))
  ) {
    return null;
  }

  const answers: Record<string, { answers: string[] }> = {};
  for (const [id, rawAnswer] of supplied) {
    if (!isRecord(rawAnswer) || !Array.isArray(rawAnswer.answers)) return null;
    const values = rawAnswer.answers;
    if (
      values.length === 0 ||
      !values.every((value): value is string => typeof value === "string")
    ) {
      return null;
    }
    const question = questionById.get(id)!;
    const options = Array.isArray(question.options)
      ? question.options.filter(isRecord)
      : [];
    const labels = new Set(
      options
        .map((option) => option.label)
        .filter((label): label is string => typeof label === "string"),
    );
    const permitsOther = question.isOther === true || options.length === 0;
    if (!permitsOther && values.some((value) => !labels.has(value)))
      return null;
    answers[id] = { answers: [...values] };
  }
  return { answers };
}

function normalizePermissions(
  updatedInput: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!isRecord(updatedInput) || !isRecord(updatedInput.permissions))
    return null;
  if (updatedInput.scope !== "turn" && updatedInput.scope !== "session") {
    return null;
  }
  const permissions = updatedInput.permissions;
  const requested = params.permissions;
  if (!isPermissionSubset(permissions, requested)) return null;
  if (
    updatedInput.strictAutoReview !== undefined &&
    typeof updatedInput.strictAutoReview !== "boolean"
  ) {
    return null;
  }
  return {
    permissions: cloneJsonRecord(permissions),
    scope: updatedInput.scope,
    ...(typeof updatedInput.strictAutoReview === "boolean"
      ? { strictAutoReview: updatedInput.strictAutoReview }
      : {}),
  };
}

function validateMcpPrimitive(
  value: unknown,
  schema: Record<string, unknown>,
): boolean {
  const type = schema.type;
  if (type === "string") {
    if (typeof value !== "string") return false;
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      return false;
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      return false;
    }
    const enumValues = Array.isArray(schema.enum)
      ? schema.enum
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
            .filter(isRecord)
            .map((entry) => entry.const)
            .filter((entry): entry is string => typeof entry === "string")
        : null;
    return enumValues === null || enumValues.includes(value);
  }
  if (type === "number" || type === "integer") {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      (type === "integer" && !Number.isInteger(value))
    ) {
      return false;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum)
      return false;
    if (typeof schema.maximum === "number" && value > schema.maximum)
      return false;
    return true;
  }
  if (type === "boolean") return typeof value === "boolean";
  if (type === "array") {
    if (!Array.isArray(value) || !isRecord(schema.items)) return false;
    const itemSchema = schema.items;
    const allowed = Array.isArray(itemSchema.enum)
      ? itemSchema.enum
      : Array.isArray(itemSchema.anyOf)
        ? itemSchema.anyOf.filter(isRecord).map((entry) => entry.const)
        : [];
    return value.every(
      (item) =>
        typeof item === "string" &&
        allowed.some((candidate) => candidate === item),
    );
  }
  return false;
}

function validateMcpContent(
  content: unknown,
  params: Record<string, unknown>,
): boolean {
  // openai/form is intentionally opaque JSON, and URL-mode acceptance carries
  // provider-specific content. The bridge still enforces JSON safety.
  if (params.mode !== "form") return isJsonValue(content);
  const schema = params.requestedSchema;
  if (
    !isRecord(schema) ||
    schema.type !== "object" ||
    !isRecord(schema.properties)
  ) {
    return false;
  }
  const properties = schema.properties;
  if (!isRecord(content)) return false;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (value): value is string => typeof value === "string",
        )
      : [],
  );
  if (
    [...required].some(
      (key) => !Object.prototype.hasOwnProperty.call(content, key),
    )
  ) {
    return false;
  }
  return Object.entries(content).every(([key, value]) => {
    const propertySchema = properties[key];
    return (
      isRecord(propertySchema) && validateMcpPrimitive(value, propertySchema)
    );
  });
}

function normalizeMcp(
  updatedInput: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!isRecord(updatedInput)) return null;
  const action = updatedInput.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    return null;
  }
  const meta = updatedInput._meta ?? null;
  if (!isJsonValue(meta)) return null;
  if (action !== "accept") {
    return { action, content: null, _meta: meta };
  }
  const content = updatedInput.content ?? null;
  if (!validateMcpContent(content, params)) return null;
  return { action, content, _meta: meta };
}

function answerResult(
  entry: OpenControl,
  updatedInput: unknown,
): Record<string, unknown> | null {
  switch (entry.method) {
    case "item/commandExecution/requestApproval": {
      const decision = normalizeCommandDecision(updatedInput, entry.params);
      return decision === null ? null : { decision };
    }
    case "item/fileChange/requestApproval": {
      const decision = normalizeFileDecision(updatedInput);
      return decision === null ? null : { decision };
    }
    case "item/tool/requestUserInput":
      return normalizeUserInput(updatedInput, entry.params);
    case "item/permissions/requestApproval":
      return normalizePermissions(updatedInput, entry.params);
    case "mcpServer/elicitation/request":
      return normalizeMcp(updatedInput, entry.params);
  }
}

function denyResult(entry: OpenControl): Record<string, unknown> {
  switch (entry.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
  }
}

export function normalizeCodexControlAnswer(
  descriptor: CodexControlDescriptor,
  updatedInput: unknown,
): Record<string, unknown> | null {
  return answerResult(
    {
      controlRequestId: "",
      rpcId: descriptor.requestId,
      rpcKey: rpcKey(descriptor.requestId),
      method: descriptor.method,
      params: descriptor.params,
      responded: false,
    },
    updatedInput,
  );
}

export function normalizeCodexControlDeny(
  descriptor: CodexControlDescriptor,
): Record<string, unknown> {
  return denyResult({
    controlRequestId: "",
    rpcId: descriptor.requestId,
    rpcKey: rpcKey(descriptor.requestId),
    method: descriptor.method,
    params: descriptor.params,
    responded: false,
  });
}

export type CodexControlRegistry = {
  invalidate(): Array<Extract<TranslatedFrame, { type: "control_cancel" }>>;
  observe(
    request: CodexServerRequest,
  ): Extract<TranslatedFrame, { type: "control_request" }> | null;
  resolve(
    notification: CodexServerRequestResolved,
  ): Extract<TranslatedFrame, { type: "control_cancel" }> | null;
  answer(
    controlRequestId: string,
    updatedInput: unknown,
  ): JsonRpcResponse | null;
  deny(controlRequestId: string): JsonRpcResponse | null;
};

export function createCodexControlRegistry(): CodexControlRegistry {
  let nextControlId = 0;
  const byControlId = new Map<string, OpenControl>();
  const byRpcId = new Map<string, OpenControl>();

  function claim(
    controlRequestId: string,
    result: Record<string, unknown> | null,
  ): JsonRpcResponse | null {
    const entry = byControlId.get(controlRequestId);
    if (!entry || entry.responded || result === null) return null;
    entry.responded = true;
    return { id: entry.rpcId, result };
  }

  return {
    invalidate() {
      const frames = [...byControlId.keys()].map(controlRequestId => ({type: "control_cancel" as const, controlRequestId}));
      byControlId.clear();
      byRpcId.clear();
      // Keep the counter: a delayed old-account answer must never match a
      // newly issued request after reauthentication.
      return frames;
    },
    observe(request) {
      if (
        (typeof request.id !== "string" && typeof request.id !== "number") ||
        !isControlMethod(request.method) ||
        !isRecord(request.params)
      ) {
        return null;
      }
      const key = rpcKey(request.id);
      if (byRpcId.has(key)) return null;
      nextControlId += 1;
      const entry: OpenControl = {
        controlRequestId: `codex-control-${nextControlId}`,
        rpcId: request.id,
        rpcKey: key,
        method: request.method,
        params: cloneJsonRecord(request.params),
        responded: false,
      };
      byControlId.set(entry.controlRequestId, entry);
      byRpcId.set(key, entry);
      return normalizeCodexControlRequest(request, entry.controlRequestId);
    },

    resolve(notification) {
      const key = rpcKey(notification.requestId);
      const entry = byRpcId.get(key);
      if (
        !entry ||
        (typeof entry.params.threadId === "string" &&
          entry.params.threadId !== notification.threadId)
      ) {
        return null;
      }
      byRpcId.delete(entry.rpcKey);
      byControlId.delete(entry.controlRequestId);
      return {
        type: "control_cancel",
        controlRequestId: entry.controlRequestId,
      };
    },

    answer(controlRequestId, updatedInput) {
      const entry = byControlId.get(controlRequestId);
      return claim(
        controlRequestId,
        entry ? answerResult(entry, updatedInput) : null,
      );
    },

    deny(controlRequestId) {
      const entry = byControlId.get(controlRequestId);
      return claim(controlRequestId, entry ? denyResult(entry) : null);
    },
  };
}
