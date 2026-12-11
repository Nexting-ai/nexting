import { createCCSubagentFailureEvidence } from "./cc-subagent-failure-sanitizer.js";
import type { CCSubagentFailureEvidence } from "./cc-subagent-types.js";

type JsonRecord = Record<string, unknown>;

type ObservedTaskStatus = "running" | "completed" | "failed" | "killed";
type TerminalTaskStatus = Exclude<ObservedTaskStatus, "running">;

export type ClaudeCodeSubagentEvidence =
  | {
      kind: "agent_tool_use";
      toolUseId: string;
      agentType?: string;
    }
  | {
      kind: "agent_launch";
      toolUseId: string;
      agentId: string;
    }
  | {
      kind: "agent_result";
      toolUseId: string;
      status: "completed" | "failed";
      failure?: CCSubagentFailureEvidence;
    }
  | {
      kind: "task_notification";
      source: "terminal" | "queue";
      taskId: string;
      toolUseId: string;
      status: TerminalTaskStatus;
      failure?: CCSubagentFailureEvidence;
    }
  | {
      kind: "task_output";
      taskId: string;
      status: ObservedTaskStatus;
      failure?: CCSubagentFailureEvidence;
    }
  | {
      kind: "task_stop";
      taskId: string;
    };

const EXACT_TASK_STATUSES = new Set<ObservedTaskStatus>([
  "running",
  "completed",
  "failed",
  "killed",
]);
const TERMINAL_TASK_STATUSES = new Set<TerminalTaskStatus>([
  "completed",
  "failed",
  "killed",
]);
const NOTIFICATION_TAGS = new Set([
  "task-id",
  "tool-use-id",
  "status",
  "summary",
  "error",
  "message",
  "reason",
  "detail",
]);
const FAILURE_FIELDS = ["error", "message", "reason", "detail"] as const;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/u;
const SUBAGENT_TYPE_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
const SENSITIVE_SUBAGENT_TYPE_PATTERN =
  /^(?:gh[pousr]_[A-Za-z0-9]{12,96}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,96}|sk-[A-Za-z0-9_-]{12,96})$/u;
const MAX_RAW_LINE_CODE_UNITS = 8 * 1024 * 1024;
const MAX_NOTIFICATION_LENGTH = 8 * 1024;
const MAX_FAILURE_COLLECTION_CODE_UNITS = 4 * 1024;
const MAX_FAILURE_COLLECTION_BYTES = 4 * 1024;
const MAX_FAILURE_COLLECTION_NODES = 128;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function parseRawLine(line: string): JsonRecord | undefined {
  if (line.length > MAX_RAW_LINE_CODE_UNITS) return undefined;
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return asRecord(JSON.parse(trimmed) as unknown);
  } catch {
    return undefined;
  }
}

function stringField(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function parseAgentType(value: unknown): string | undefined {
  return typeof value === "string" &&
    SUBAGENT_TYPE_PATTERN.test(value) &&
    !SENSITIVE_SUBAGENT_TYPE_PATTERN.test(value)
    ? value
    : undefined;
}

function contentBlocks(record: JsonRecord): JsonRecord[] {
  const message = asRecord(record.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.map(asRecord).filter((block): block is JsonRecord => !!block);
}

type FailureCollection = {
  text: string;
  codeUnits: number;
  bytes: number;
};

function appendBoundedFailureText(
  collection: FailureCollection,
  value: string,
): boolean {
  if (value.length === 0) return false;
  if (collection.text.length > 0) {
    if (
      collection.codeUnits >= MAX_FAILURE_COLLECTION_CODE_UNITS ||
      collection.bytes >= MAX_FAILURE_COLLECTION_BYTES
    ) {
      return true;
    }
    collection.text += " ";
    collection.codeUnits += 1;
    collection.bytes += 1;
  }

  for (const character of value) {
    const codeUnits = character.length;
    const bytes = Buffer.byteLength(character, "utf8");
    if (
      collection.codeUnits + codeUnits > MAX_FAILURE_COLLECTION_CODE_UNITS ||
      collection.bytes + bytes > MAX_FAILURE_COLLECTION_BYTES
    ) {
      return true;
    }
    collection.text += character;
    collection.codeUnits += codeUnits;
    collection.bytes += bytes;
  }
  return (
    collection.codeUnits >= MAX_FAILURE_COLLECTION_CODE_UNITS ||
    collection.bytes >= MAX_FAILURE_COLLECTION_BYTES
  );
}

function failureText(value: unknown): string | undefined {
  const collection: FailureCollection = { text: "", codeUnits: 0, bytes: 0 };
  if (typeof value === "string") {
    appendBoundedFailureText(collection, value);
    return collection.text || undefined;
  }
  if (!Array.isArray(value)) return undefined;

  let nodes = 0;
  const length = value.length;
  for (let index = 0; index < length; index += 1) {
    if (
      nodes >= MAX_FAILURE_COLLECTION_NODES ||
      collection.codeUnits >= MAX_FAILURE_COLLECTION_CODE_UNITS ||
      collection.bytes >= MAX_FAILURE_COLLECTION_BYTES
    ) {
      break;
    }
    const item: unknown = value[index];
    nodes += 1;
    const text =
      typeof item === "string"
        ? item
        : stringField(asRecord(item), "text");
    if (text && appendBoundedFailureText(collection, text)) break;
  }
  return collection.text || undefined;
}

function foregroundFailureText(record: JsonRecord | undefined): string | undefined {
  const collection: FailureCollection = { text: "", codeUnits: 0, bytes: 0 };
  for (const field of FAILURE_FIELDS) {
    const text = stringField(record, field);
    if (text && appendBoundedFailureText(collection, text)) break;
  }
  return collection.text || undefined;
}

function parseObservedStatus(value: unknown): ObservedTaskStatus | undefined {
  return typeof value === "string" &&
    EXACT_TASK_STATUSES.has(value as ObservedTaskStatus)
    ? (value as ObservedTaskStatus)
    : undefined;
}

function parseTerminalStatus(value: unknown): TerminalTaskStatus | undefined {
  return typeof value === "string" &&
    TERMINAL_TASK_STATUSES.has(value as TerminalTaskStatus)
    ? (value as TerminalTaskStatus)
    : undefined;
}

function createFailure(
  status: "failed" | "killed",
  rawPayload: string | undefined,
): CCSubagentFailureEvidence {
  return status === "failed"
    ? createCCSubagentFailureEvidence(rawPayload ?? "", "agent_failed", "retry")
    : createCCSubagentFailureEvidence(
        rawPayload ?? "",
        "agent_killed",
        "return_to_parent",
      );
}

type ParsedNotification = {
  taskId: string;
  toolUseId: string;
  status: TerminalTaskStatus;
  failureText?: string;
};

function parseTaskNotificationXml(value: unknown): ParsedNotification | undefined {
  if (typeof value !== "string" || value.length > MAX_NOTIFICATION_LENGTH)
    return undefined;
  const trimmed = value.trim();
  const opening = "<task-notification>";
  const closing = "</task-notification>";
  if (!trimmed.startsWith(opening) || !trimmed.endsWith(closing)) return undefined;

  const inner = trimmed.slice(opening.length, -closing.length);
  const fields = new Map<string, string>();
  const tagPattern = /<([a-z-]+)>([^<>]*)<\/\1>/gu;
  let cursor = 0;
  for (const match of inner.matchAll(tagPattern)) {
    const index = match.index ?? 0;
    if (inner.slice(cursor, index).trim()) return undefined;
    const tag = match[1];
    const content = match[2];
    if (!tag || content === undefined || !NOTIFICATION_TAGS.has(tag))
      return undefined;
    if (fields.has(tag)) return undefined;
    fields.set(tag, content.trim());
    cursor = index + match[0].length;
  }
  if (inner.slice(cursor).trim()) return undefined;

  const taskId = fields.get("task-id");
  const toolUseId = fields.get("tool-use-id");
  const status = parseTerminalStatus(fields.get("status"));
  if (
    !taskId ||
    !toolUseId ||
    !ID_PATTERN.test(taskId) ||
    !ID_PATTERN.test(toolUseId) ||
    !status
  ) {
    return undefined;
  }
  const failureText =
    FAILURE_FIELDS.map((tag) => fields.get(tag)).find(
      (candidate): candidate is string => !!candidate,
    ) ?? fields.get("summary");
  return {
    taskId,
    toolUseId,
    status,
    ...(failureText ? { failureText } : {}),
  };
}

export class ClaudeCodeSubagentCompatV1 {
  readonly #agentToolUseIds = new Set<string>();
  readonly #taskOutputRequests = new Map<string, string>();
  readonly #taskStopRequests = new Map<string, string>();

  readLine(line: string): ClaudeCodeSubagentEvidence[] {
    const record = parseRawLine(line);
    if (!record) return [];

    if (record.type === "queue-operation") {
      return this.readQueueOperation(record);
    }
    if (record.type === "assistant") {
      return this.readAssistant(record);
    }
    if (record.type === "user") {
      return this.readUser(record);
    }
    return [];
  }

  #readNotification(
    value: unknown,
    source: "terminal" | "queue",
  ): ClaudeCodeSubagentEvidence[] {
    const notification = parseTaskNotificationXml(value);
    if (!notification) return [];
    const { failureText, ...verified } = notification;
    const failure =
      verified.status === "failed" || verified.status === "killed"
        ? createFailure(verified.status, failureText)
        : undefined;
    return [
      {
        kind: "task_notification",
        source,
        ...verified,
        ...(failure ? { failure } : {}),
      },
    ];
  }

  readQueueOperation(record: JsonRecord): ClaudeCodeSubagentEvidence[] {
    if (record.operation !== "enqueue") return [];
    return this.#readNotification(record.content, "queue");
  }

  readAssistant(record: JsonRecord): ClaudeCodeSubagentEvidence[] {
    const message = asRecord(record.message);
    if (record.type !== "assistant" || message?.role !== "assistant") return [];

    const evidence: ClaudeCodeSubagentEvidence[] = [];
    for (const block of contentBlocks(record)) {
      if (block.type !== "tool_use") continue;
      const id = stringField(block, "id");
      const name = stringField(block, "name");
      const input = asRecord(block.input);
      if (!id || !ID_PATTERN.test(id) || !name) continue;

      if (name === "Agent") {
        const agentType = parseAgentType(input?.subagent_type);
        this.#agentToolUseIds.add(id);
        evidence.push({
          kind: "agent_tool_use",
          toolUseId: id,
          ...(agentType ? { agentType } : {}),
        });
        continue;
      }
      const taskId = stringField(input, "task_id");
      if (!taskId || !ID_PATTERN.test(taskId)) continue;
      if (name === "TaskOutput") this.#taskOutputRequests.set(id, taskId);
      if (name === "TaskStop") {
        this.#taskStopRequests.set(id, taskId);
        evidence.push({ kind: "task_stop", taskId });
      }
    }
    return evidence;
  }

  readUser(record: JsonRecord): ClaudeCodeSubagentEvidence[] {
    const message = asRecord(record.message);
    if (record.type !== "user" || message?.role !== "user") return [];

    const origin = asRecord(record.origin);
    if (
      origin?.kind === "task-notification" &&
      typeof message.content === "string" &&
      !("toolUseResult" in record)
    ) {
      return this.#readNotification(message.content, "terminal");
    }

    const evidence: ClaudeCodeSubagentEvidence[] = [];
    const toolUseResult = asRecord(record.toolUseResult);
    for (const block of contentBlocks(record)) {
      if (block.type !== "tool_result") continue;
      const toolUseId = stringField(block, "tool_use_id");
      if (!toolUseId) continue;

      const outputTaskId = this.#taskOutputRequests.get(toolUseId);
      if (outputTaskId) {
        const task = asRecord(toolUseResult?.task);
        const resultTaskId = stringField(task, "id");
        const status = parseObservedStatus(task?.status);
        if (resultTaskId === outputTaskId && status) {
          const failureText =
            stringField(task, "reason") ??
            stringField(task, "error") ??
            stringField(task, "message") ??
            stringField(task, "detail");
          const failure =
            status === "failed" || status === "killed"
              ? createFailure(status, failureText)
              : undefined;
          evidence.push({
            kind: "task_output",
            taskId: outputTaskId,
            status,
            ...(failure ? { failure } : {}),
          });
        }
        continue;
      }
      if (this.#taskStopRequests.has(toolUseId)) continue;

      const agentId = stringField(toolUseResult, "agentId");
      const isExactLaunch =
        toolUseResult?.status === "async_launched" &&
        toolUseResult.isAsync === true &&
        this.#agentToolUseIds.has(toolUseId) &&
        agentId !== undefined &&
        ID_PATTERN.test(agentId);
      if (isExactLaunch) {
        evidence.push({ kind: "agent_launch", toolUseId, agentId });
        continue;
      }

      if (!this.#agentToolUseIds.has(toolUseId)) continue;
      const explicitStatus = toolUseResult?.status;
      const isError = block.is_error === true;
      const status =
        isError || explicitStatus === "failed"
          ? "failed"
          : explicitStatus === undefined || explicitStatus === "completed"
            ? "completed"
            : undefined;
      if (!status) continue;
      const rawFailure =
        status === "failed"
          ? failureText(block.content) ?? foregroundFailureText(toolUseResult)
          : undefined;
      const failure =
        status === "failed" ? createFailure(status, rawFailure) : undefined;
      evidence.push({
        kind: "agent_result",
        toolUseId,
        status,
        ...(failure ? { failure } : {}),
      });
    }
    return evidence;
  }
}
