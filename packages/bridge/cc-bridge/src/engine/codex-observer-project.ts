import { withoutComputerUsePixels } from "./codex-computer-use-privacy.js";
import {
  payloadDigest,
  type CodexDelta,
  type CodexEntity,
  type CodexNativePlacement,
  type CodexPlacement,
  type CodexRequest,
  type CodexResourceRef,
  type CodexRuntime,
  type CodexScope,
  type CodexSnapshot,
} from "./codex-observer-contract.js";
import { observationProjection, subagentActivities } from "./codex-observation.js";
import { codexConversationTurns, codexWindowTurns } from "./codex-conversation-turns.js";
import {
  CODEX_CONTROL_METHODS,
  codexDesktopControlRequestId,
  normalizeCodexControlRequest,
  type CodexControlMethod,
  type CodexRequestId,
  type CodexServerRequest,
} from "./codex-control.js";
import { officialReasoningSummaries } from "./codex-reasoning-summary.js";

const WAITING_FLAGS = new Set(["waitingOnApproval", "waitingOnUserInput"]);
const CONTROL_METHODS = new Set<string>(CODEX_CONTROL_METHODS);

type Projected = {
  entity: CodexEntity;
  orderKey: string;
  resources: CodexResourceRef[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.values(value).every(isJsonValue);
}

function cloneJson<T>(value: T): T | undefined {
  if (!isJsonValue(value)) return undefined;
  return JSON.parse(JSON.stringify(value)) as T;
}

function typeKey(type: string): string {
  return type.replace(/[_-]/g, "").toLowerCase();
}

function turnIdOf(turn: Record<string, unknown>): string | undefined {
  if (typeof turn.turnId === "string" && turn.turnId.length > 0) return turn.turnId;
  if (typeof turn.id === "string" && turn.id.length > 0) return turn.id;
  return undefined;
}

function itemIdOf(
  item: Record<string, unknown>,
  turnId: string | undefined,
  itemIndex: number,
): string {
  if (typeof item.id === "string" && item.id.trim()) return item.id;
  return `t:${turnId ?? "turn"}:i:${String(itemIndex)}`;
}

function orderKeyOf(turnIndex: number, itemIndex: number): string {
  return `${String(turnIndex).padStart(6, "0")}:${String(itemIndex).padStart(6, "0")}`;
}

function isLiveStatus(status: unknown): boolean {
  return status === "inProgress" || status === "in_progress";
}

function itemText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text;
  const content = item.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (!isRecord(block)) return "";
      return typeof block.text === "string" ? block.text : "";
    })
    .join("");
}

function todoItems(item: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = Array.isArray(item.items)
    ? item.items
    : Array.isArray(item.todos)
      ? item.todos
      : [];
  const items: Array<Record<string, unknown>> = [];
  for (const row of raw) {
    if (!isRecord(row)) continue;
    const text =
      typeof row.text === "string"
        ? row.text
        : typeof row.title === "string"
          ? row.title
          : "";
    if (!text.trim()) continue;
    items.push({
      text: text.trim(),
      completed: row.completed === true || row.status === "completed",
      ...(typeof row.status === "string" ? { status: row.status } : {}),
    });
  }
  return items;
}

function searchQuery(item: Record<string, unknown>): string {
  if (typeof item.query === "string") return item.query;
  if (typeof item.q === "string") return item.q;
  return "";
}

function mcpServer(item: Record<string, unknown>): string {
  return typeof item.server === "string"
    ? item.server
    : typeof item.serverName === "string"
      ? item.serverName
      : "";
}

function mcpTool(item: Record<string, unknown>): string {
  return typeof item.tool === "string"
    ? item.tool
    : typeof item.toolName === "string"
      ? item.toolName
      : "";
}

function mcpArguments(item: Record<string, unknown>): Record<string, unknown> {
  const args = isRecord(item.arguments)
    ? item.arguments
    : isRecord(item.args)
      ? item.args
      : {};
  return cloneJson(args) ?? {};
}

function publicActions(item: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = Array.isArray(item.commandActions) ? item.commandActions : [];
  const out: Array<Record<string, unknown>> = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const action: Record<string, unknown> = {};
    for (const key of ["type", "name", "path", "query", "command"] as const) {
      if (value[key] !== undefined && isJsonValue(value[key])) action[key] = value[key];
    }
    if (Object.keys(action).length > 0) out.push(action);
  }
  return out;
}

function publicChanges(item: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = item.changes;
  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : isRecord(raw)
      ? Object.entries(raw).map(([path, value]) =>
          isRecord(value) ? { path, ...value } : { path, kind: value },
        )
      : [];
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.path !== "string" || !row.path) continue;
    const change: Record<string, unknown> = { path: row.path };
    if (row.kind !== undefined && isJsonValue(row.kind)) change.kind = row.kind;
    if (typeof row.diff === "string") change.diff = row.diff;
    out.push(change);
  }
  return out;
}

/** Observer transport budget only. Phones render a one-line tool preview from
 * this lane; complete output stays available through transcript history. */
export const CODEX_OBSERVER_OUTPUT_TAIL_BYTES = 8 * 1024;

/** Keep the newest output (a running command's useful part). The original
 * byte length is part of the entity version, so growth still produces a delta. */
function aggregatedOutputFields(output: string): Record<string, unknown> {
  const bytes = Buffer.byteLength(output);
  if (bytes <= CODEX_OBSERVER_OUTPUT_TAIL_BYTES) return { aggregatedOutput: output };
  let tail = output.slice(-CODEX_OBSERVER_OUTPUT_TAIL_BYTES);
  while (Buffer.byteLength(tail) > CODEX_OBSERVER_OUTPUT_TAIL_BYTES) {
    tail = tail.slice(Math.max(1, Math.ceil((Buffer.byteLength(tail) - CODEX_OBSERVER_OUTPUT_TAIL_BYTES) / 4)));
  }
  // Never start on the low half of a surrogate pair.
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return { aggregatedOutput: tail, aggregatedOutputTruncated: true, aggregatedOutputBytes: bytes };
}

function entityVersion(entity: Omit<CodexEntity, "version">): string {
  return payloadDigest({
    kind: entity.kind,
    placement: entity.placement,
    publicFields: entity.publicFields,
    ...(entity.turnId !== undefined ? { turnId: entity.turnId } : {}),
    ...(entity.parentId !== undefined ? { parentId: entity.parentId } : {}),
    ...(entity.childId !== undefined ? { childId: entity.childId } : {}),
  });
}

function finishEntity(partial: Omit<CodexEntity, "version">): CodexEntity {
  return { ...partial, version: entityVersion(partial) };
}

function fileResources(
  itemId: string,
  turnId: string | undefined,
  changes: Array<Record<string, unknown>>,
  status: string,
  scope: CodexScope,
  version: string,
): CodexResourceRef[] {
  return changes.map((change) => ({
    resourceId: `file:${itemId}:${String(change.path)}`,
    sourceScope: { ...scope },
    kind: "file",
    version,
    status,
    capabilities: { read: true, observe: true, action: false },
    relatedItemId: itemId,
    ...(turnId ? { relatedTurnId: turnId } : {}),
  }));
}

function projectKnownFields(
  key: string,
  item: Record<string, unknown>,
  turnLive: boolean,
): { placement: CodexNativePlacement; publicFields: Record<string, unknown> } | "hidden" | null {
  switch (key) {
    case "steered":
    case "externalevent":
      return "hidden";
    case "agentmessage":
      return {
        placement: "transcript",
        publicFields: {
          text: itemText(item),
          streamMode: "replace",
          ...(typeof item.phase === "string" ? { phase: item.phase } : {}),
          ...(typeof item.delivery === "string" ? { delivery: item.delivery } : {}),
        },
      };
    case "reasoning": {
      const summaries = officialReasoningSummaries(item).map((part) => ({
        summaryIndex: part.summaryIndex,
        text: part.text,
      }));
      const last = summaries.at(-1);
      return {
        placement: turnLive || isLiveStatus(item.status) ? "workingSummary" : "transcript",
        publicFields: {
          ...(last ? { text: last.text } : {}),
          ...(summaries.length > 0 ? { summaries } : {}),
          ...(typeof item.status === "string" ? { status: item.status } : {}),
        },
      };
    }
    case "error":
      return { placement: "transcript", publicFields: {
        ...(typeof item.message === "string" ? { text: item.message } : {}),
        ...(typeof item.willRetry === "boolean" ? { willRetry: item.willRetry } : {}),
      } };
    case "subagentactivity":
      return {
        placement: "transcript",
        publicFields: {
          ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
          ...(typeof item.agentThreadId === "string"
            ? { agentThreadId: item.agentThreadId }
            : {}),
          ...(typeof item.agentPath === "string" ? { agentPath: item.agentPath } : {}),
        },
      };
    case "commandexecution":
      return {
        placement: "transcript",
        publicFields: {
          ...(typeof item.command === "string" ? { command: item.command } : {}),
          ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
          ...(typeof item.status === "string" ? { status: item.status } : {}),
          ...(typeof item.processId === "string" || typeof item.processId === "number"
            ? { processId: item.processId }
            : {}),
          ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
          ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
          ...(typeof item.aggregatedOutput === "string"
            ? aggregatedOutputFields(item.aggregatedOutput)
            : {}),
          ...(publicActions(item).length > 0 ? { commandActions: publicActions(item) } : {}),
        },
      };
    case "filechange":
      return {
        placement: "diff",
        publicFields: {
          ...(typeof item.status === "string" ? { status: item.status } : {}),
          changes: publicChanges(item),
        },
      };
    case "plan":
    case "todolist":
      return {
        placement: "plan",
        publicFields: {
          ...(typeof item.text === "string" ? { text: item.text } : {}),
          ...(typeof item.explanation === "string" ? { explanation: item.explanation } : {}),
          ...(todoItems(item).length > 0 ? { items: todoItems(item) } : {}),
          ...(typeof item.completed === "boolean" ? { completed: item.completed } : {}),
        },
      };
    case "websearch":
      return {
        placement: "transcript",
        publicFields: {
          ...(searchQuery(item) ? { query: searchQuery(item) } : {}),
          ...(typeof item.action === "string" ? { action: item.action } : {}),
        },
      };
    case "mcptoolcall": {
      const server = mcpServer(item);
      const tool = mcpTool(item);
      const result = item.result !== undefined ? cloneJson(withoutComputerUsePixels(item).result) : undefined;
      return {
        placement: "transcript",
        publicFields: {
          ...(server ? { server } : {}),
          ...(tool ? { tool } : {}),
          arguments: mcpArguments(item),
          ...(typeof item.status === "string" ? { status: item.status } : {}),
          ...(result !== undefined ? { result } : {}),
          ...(typeof item.error === "string" ? { error: item.error } : {}),
        },
      };
    }
    default:
      return null;
  }
}

function projectItem(args: {
  item: Record<string, unknown>;
  turnId: string | undefined;
  turnIndex: number;
  itemIndex: number;
  turnLive: boolean;
  scope: CodexScope;
  parentThreadId: string;
}): Projected {
  const { item, turnId, turnIndex, itemIndex, turnLive, scope, parentThreadId } = args;
  const id = itemIdOf(item, turnId, itemIndex);
  const kind = typeof item.type === "string" && item.type.length > 0 ? item.type : "unknown";
  const key = typeKey(kind);
  const mapped = projectKnownFields(key, item, turnLive);
  const orderKey = orderKeyOf(turnIndex, itemIndex);
  if (mapped === "hidden") {
    return {
      entity: finishEntity({
        id,
        kind,
        placement: "hidden",
        publicFields: {},
        ...(turnId ? { turnId } : {}),
      }),
      orderKey,
      resources: [],
    };
  }
  if (mapped === null) {
    return {
      entity: finishEntity({
        id,
        kind,
        placement: "unknownPlaceholder",
        publicFields: {},
        ...(turnId ? { turnId } : {}),
      }),
      orderKey,
      resources: [],
    };
  }
  const publicFields = mapped.publicFields;
  const childId =
    key === "subagentactivity" && typeof item.agentThreadId === "string"
      ? item.agentThreadId
      : undefined;
  const entity = finishEntity({
    id,
    kind,
    placement: mapped.placement,
    publicFields,
    ...(turnId ? { turnId } : {}),
    ...(childId ? { childId, parentId: parentThreadId } : {}),
  });
  const resources =
    key === "filechange"
      ? fileResources(
          id,
          turnId,
          Array.isArray(publicFields.changes)
            ? publicFields.changes.filter(isRecord)
            : [],
          typeof item.status === "string" ? item.status : "ready",
          scope,
          entity.version,
        )
      : [];
  return { entity, orderKey, resources };
}

function enrichSubagents(
  entities: CodexEntity[],
  state: Record<string, unknown> | null,
  parentThreadId: string,
  maxItems = Infinity,
): void {
  const byId = new Map(subagentActivities(state, parentThreadId, maxItems).map((activity) => [activity.id, activity]));
  for (const entity of entities) {
    const activity = byId.get(entity.id);
    if (!activity) continue;
    entity.publicFields = {
      ...entity.publicFields,
      kind: activity.kind,
      agentThreadId: activity.agentThreadId,
      ...(activity.agentPath ? { agentPath: activity.agentPath } : {}),
      ...(activity.itemIndex !== undefined ? { itemIndex: activity.itemIndex } : {}),
      ...(activity.afterMessageId ? { afterMessageId: activity.afterMessageId } : {}),
      ...(activity.beforeMessageId ? { beforeMessageId: activity.beforeMessageId } : {}),
    };
    entity.childId = activity.agentThreadId;
    entity.parentId = activity.parentThreadId;
    entity.turnId = activity.parentTurnId;
    entity.version = entityVersion(entity);
  }
}

export function projectUnresolvedRequests(state: Record<string, unknown> | null): CodexRequest[] {
  if (!state || !Array.isArray(state.requests)) return [];
  const out: CodexRequest[] = [];
  for (const value of state.requests) {
    if (!isRecord(value)) continue;
    const method = value.method;
    const id = value.id;
    if (typeof method !== "string" || !CONTROL_METHODS.has(method)) continue;
    if (typeof id !== "string" && typeof id !== "number") continue;
    const params = isRecord(value.params) ? value.params : {};
    try {
      normalizeCodexControlRequest(
        { id: id as CodexRequestId, method, params } as CodexServerRequest,
        codexDesktopControlRequestId(method as CodexControlMethod, id as CodexRequestId),
      );
    } catch {
      continue;
    }
    const blocking =
      method === "item/tool/requestUserInput" ? params.isBlocking === true : true;
    const questions = Array.isArray(params.questions) ? cloneJson(params.questions) : undefined;
    const availableDecisions = Array.isArray(params.availableDecisions)
      ? cloneJson(params.availableDecisions)
      : undefined;
    const request: CodexRequest = {
      requestId: String(id),
      namespace: method,
      blocking,
    };
    if (typeof params.itemId === "string") request.ownerEntityId = params.itemId;
    if (questions !== undefined) request.questions = questions;
    if (availableDecisions !== undefined) request.availableDecisions = availableDecisions;
    out.push(request);
  }
  return out;
}

function projectRuntime(
  state: Record<string, unknown> | null,
  scope: CodexScope,
  identity: { ownerId?: string; ownerGeneration: string },
  nowMs: number,
  leaseTtlMs: number,
): CodexRuntime {
  const observation = observationProjection(state, {
    generationId: identity.ownerGeneration,
    connectionEpoch: 0,
    ...(identity.ownerId ? { ownerId: identity.ownerId } : {}),
  });
  const flags = Array.isArray(observation.activeFlags) ? observation.activeFlags : [];
  const waiting = flags.some((flag) => WAITING_FLAGS.has(flag));
  const status: CodexRuntime["status"] =
    waiting && observation.status === "running" ? "waiting" : observation.status;
  return {
    threadId: scope.threadId,
    ownerGeneration: identity.ownerGeneration,
    status,
    evidence: "native-snapshot",
    leaseExpiresAtMs: nowMs + leaseTtlMs,
    ...(identity.ownerId ? { ownerId: identity.ownerId } : {}),
    ...(observation.turnId ? { turnId: observation.turnId } : {}),
  };
}

function placementsEqual(left: CodexPlacement[], right: CodexPlacement[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (placement, index) =>
      placement.entityId === right[index]?.entityId &&
      placement.orderKey === right[index]?.orderKey &&
      placement.placement === right[index]?.placement,
  );
}

export function projectSnapshot(args: {
  state: Record<string, unknown> | null;
  scope: CodexScope;
  windowId: string;
  projectionEpoch: string;
  revision: number;
  identity: { ownerId?: string; ownerGeneration: string };
  nowMs: number;
  leaseTtlMs: number;
  maxItems?: number;
}): CodexSnapshot {
  const entities: CodexEntity[] = [];
  const placements: CodexPlacement[] = [];
  const resourceRefs: CodexResourceRef[] = [];
  for (const {turn, turnIndex, startIndex} of codexWindowTurns(args.state, args.maxItems)) {
    if (!isRecord(turn)) continue;
    const turnId = turnIdOf(turn);
    const turnLive = isLiveStatus(turn.status);
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const [itemIndex, raw] of items.entries()) {
      if (itemIndex < startIndex || !isRecord(raw)) continue;
      const projected = projectItem({
        item: raw,
        turnId,
        turnIndex,
        itemIndex,
        turnLive,
        scope: args.scope,
        parentThreadId: args.scope.threadId,
      });
      entities.push(projected.entity);
      if (projected.entity.placement !== "hidden") {
        placements.push({
          entityId: projected.entity.id,
          orderKey: projected.orderKey,
          placement: projected.entity.placement,
        });
      }
      resourceRefs.push(...projected.resources);
    }
  }
  enrichSubagents(entities, args.state, args.scope.threadId, args.maxItems);
  const unresolvedRequests = projectUnresolvedRequests(args.state);
  const coveredStart = placements[0]?.orderKey ?? "0";
  const coveredEnd = placements.at(-1)?.orderKey ?? coveredStart;
  return {
    scope: { ...args.scope },
    windowId: args.windowId,
    projectionEpoch: args.projectionEpoch,
    revision: args.revision,
    coveredWindow: { start: coveredStart, end: coveredEnd },
    entities,
    placements,
    runtime: projectRuntime(
      args.state,
      args.scope,
      args.identity,
      args.nowMs,
      args.leaseTtlMs,
    ),
    unresolvedRequests,
    resourceRefs,
  };
}

export function projectDelta(prev: CodexSnapshot, next: CodexSnapshot): CodexDelta | null {
  const prevById = new Map(prev.entities.map((entity) => [entity.id, entity]));
  const nextIds = new Set(next.entities.map((entity) => entity.id));
  const upserts: CodexEntity[] = [];
  const removes: Array<{ id: string; version: string }> = [];
  for (const entity of next.entities) {
    const before = prevById.get(entity.id);
    if (!before || before.version !== entity.version) upserts.push({ ...entity, publicFields: { ...entity.publicFields } });
  }
  for (const entity of prev.entities) {
    if (!nextIds.has(entity.id)) removes.push({ id: entity.id, version: entity.version });
  }
  if (upserts.length === 0 && removes.length === 0 && placementsEqual(prev.placements, next.placements)) {
    return null;
  }
  return {
    scope: { ...next.scope },
    windowId: next.windowId,
    projectionEpoch: next.projectionEpoch,
    baseRevision: prev.revision,
    revision: next.revision,
    upserts,
    removes,
    placements: next.placements.map((placement) => ({ ...placement })),
  };
}
