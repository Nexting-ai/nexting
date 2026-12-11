import type { CodexEntity } from "./codex-observer-contract.js";

export const SUBAGENT_ACTIVITY_TYPE = "subagent-activity";
export const SUBAGENT_AVATAR_BUCKETS = 28;
export const SUBAGENT_AVATAR_HASH_MOD = 2_147_483_647;
export const SUBAGENT_AVATAR_MAX = 4;
export const SUBAGENT_NAME_FULL_MAX = 3;
export const MCP_COMPUTER_USE_SERVER = "computer-use";

export type ToolGrouping = "groupable" | "standalone" | "omit";
export type SubagentGroupStatus = "active" | "updated" | "interrupted" | "completed";

export type CodexMcpIdentity = {
  server: string;
  tool?: string;
  functionName?: string;
  pluginId?: string;
  connectorId?: string;
  linkId?: string;
  resourceUri?: string;
  summaryKey?: string;
  sourceKind?: string;
  hasSource?: boolean;
  hasApproval?: boolean;
  isApp?: boolean;
  failed?: boolean;
};

export type CodexGroupingItem = {
  id: string;
  type: string;
  turnId?: string;
  childId?: string;
  displayName?: string;
  displayStatus?: string;
  grouping?: ToolGrouping;
  completed?: boolean;
  success?: boolean;
  query?: string;
  standalone?: boolean;
  mcp?: CodexMcpIdentity;
};

export type SubagentMember = {
  childId: string;
  displayName: string;
  displayStatus: string;
  eventItemId: string;
  avatarIndex: number;
  selectable: boolean;
};

export type SubagentRunGroup = {
  kind: "subagent-run";
  anchorItemId: string;
  turnId?: string;
  members: SubagentMember[];
  visibleNames: string[];
  remainderCount: number;
  avatarChildIds: string[];
  status: SubagentGroupStatus;
};

export type McpCompressionBatch = {
  key: string | null;
  itemIds: string[];
};

export type ToolGroupUnit = {
  kind: "group";
  key: string;
  items: CodexGroupingItem[];
  mcpBatches: McpCompressionBatch[];
};

export type ToolStandaloneUnit = {
  kind: "standalone";
  key: string;
  item: CodexGroupingItem;
};

export type ToolRenderUnit = ToolGroupUnit | ToolStandaloneUnit;

const OMIT_TYPES: ReadonlySet<string> = new Set([
  "external-event",
  "generated-image",
  "reasoning",
  "automation-update",
  "forked-from-conversation",
  "model-changed",
  "model-rerouted",
  "permission-request",
  "personality-changed",
  "plan-implementation",
  "proposed-plan",
  "remote-task-created",
  "todo-list",
  "turn-diff",
  "userInput",
  "steered",
]);

const GROUPABLE_TYPES: ReadonlySet<string> = new Set([
  "exec",
  "patch",
  "mcp-tool-call",
  "web-search",
  "dynamic-tool-call",
  "read",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function subagentAvatarIndex(childId: string): number {
  let hash = 0;
  for (let i = 0; i < childId.length; i += 1) {
    hash = (hash * 31 + childId.charCodeAt(i)) % SUBAGENT_AVATAR_HASH_MOD;
  }
  return hash % SUBAGENT_AVATAR_BUCKETS;
}

export function groupingItemFromEntity(entity: CodexEntity): CodexGroupingItem {
  const fields = entity.publicFields;
  const invocation = asRecord(fields.invocation);
  const appContext = asRecord(fields.appContext);
  const source = asRecord(fields.source);
  const result = asRecord(fields.result);
  const reviews = fields.automaticApprovalReviews;
  const server =
    readString(invocation?.server) ??
    readString(fields.server) ??
    readString(fields.serverName);
  const item: CodexGroupingItem = {
    id: entity.id,
    type: entity.kind,
  };
  if (entity.turnId !== undefined) item.turnId = entity.turnId;
  const childId =
    entity.childId ??
    readString(fields.childId) ??
    readString(fields.agentThreadId);
  if (childId !== undefined) item.childId = childId;
  const displayName = readString(fields.displayName);
  if (displayName !== undefined) item.displayName = displayName;
  const displayStatus = readString(fields.displayStatus) ?? readString(fields.status);
  if (displayStatus !== undefined) item.displayStatus = displayStatus;
  const completed = readBool(fields.completed);
  if (completed !== undefined) item.completed = completed;
  const success =
    readBool(fields.success) ??
    (readString(result?.type) === "success" ? true : readString(result?.type) === "error" ? false : undefined);
  if (success !== undefined) item.success = success;
  const query = readString(fields.query);
  if (query !== undefined) item.query = query;
  const standalone = readBool(fields.standalone);
  if (standalone !== undefined) item.standalone = standalone;
  const grouping = fields.grouping;
  if (grouping === "groupable" || grouping === "standalone" || grouping === "omit") {
    item.grouping = grouping;
  }
  if (server !== undefined) {
    const mcp: CodexMcpIdentity = { server };
    const tool = readString(invocation?.tool) ?? readString(fields.tool);
    if (tool !== undefined) mcp.tool = tool;
    const functionName = readString(fields.functionName);
    if (functionName !== undefined) mcp.functionName = functionName;
    const pluginId = readString(fields.pluginId);
    if (pluginId !== undefined) mcp.pluginId = pluginId;
    const connectorId = readString(appContext?.connectorId);
    if (connectorId !== undefined) mcp.connectorId = connectorId;
    const linkId = readString(appContext?.linkId);
    if (linkId !== undefined) mcp.linkId = linkId;
    const resourceUri =
      readString(fields.invocationResourceUri) ?? readString(invocation?.resourceUri);
    if (resourceUri !== undefined) mcp.resourceUri = resourceUri;
    const summaryKey = readString(fields.summaryKey);
    if (summaryKey !== undefined) mcp.summaryKey = summaryKey;
    const sourceKind = readString(source?.kind) ?? readString(fields.sourceKind);
    if (sourceKind !== undefined) mcp.sourceKind = sourceKind;
    if (source !== null || fields.source != null) mcp.hasSource = true;
    if (Array.isArray(reviews) && reviews.length > 0) mcp.hasApproval = true;
    if (readBool(fields.isMcpApp) === true) mcp.isApp = true;
    if (readBool(fields.isError) === true || readString(result?.type) === "error") mcp.failed = true;
    item.mcp = mcp;
  }
  return item;
}

function normalizeSubagentStatus(status: string | undefined): string {
  if (status === "started") return "active";
  if (status === "interacted") return "updated";
  if (status === "finished" || status === "done") return "completed";
  return status ?? "active";
}

function chipStatus(statuses: readonly string[]): SubagentGroupStatus {
  if (statuses.some((status) => status === "interrupted")) return "interrupted";
  if (statuses.some((status) => status === "updated")) return "updated";
  if (statuses.length > 0 && statuses.every((status) => status === "completed" || status === "done")) {
    return "completed";
  }
  return "active";
}

function collapseSubagentRun(items: readonly CodexGroupingItem[]): SubagentRunGroup | null {
  const latestByChild = new Map<string, CodexGroupingItem>();
  for (const item of items) {
    latestByChild.set(item.childId ?? item.id, item);
  }
  const members: SubagentMember[] = [];
  for (const [childId, item] of latestByChild) {
    const displayName = item.displayName?.trim() ?? "";
    if (displayName.length === 0 || displayName === childId) continue;
    members.push({
      childId,
      displayName,
      displayStatus: normalizeSubagentStatus(item.displayStatus),
      eventItemId: item.id,
      avatarIndex: subagentAvatarIndex(childId),
      selectable: true,
    });
  }
  if (members.length === 0) return null;
  const names = members.map((member) => member.displayName);
  const visibleCount = names.length > SUBAGENT_NAME_FULL_MAX ? 2 : names.length;
  const first = items[0];
  const group: SubagentRunGroup = {
    kind: "subagent-run",
    anchorItemId: first.id,
    members,
    visibleNames: names.slice(0, visibleCount),
    remainderCount: names.length - visibleCount,
    avatarChildIds: members.slice(0, SUBAGENT_AVATAR_MAX).map((member) => member.childId),
    status: chipStatus(members.map((member) => member.displayStatus)),
  };
  if (first.turnId !== undefined) group.turnId = first.turnId;
  return group;
}

// Split on contiguous raw subagent-activity. Any other raw item ends the run, even if later hidden.
export function groupSubagentRuns(items: readonly CodexGroupingItem[]): SubagentRunGroup[] {
  const runs: CodexGroupingItem[][] = [];
  let current: CodexGroupingItem[] | null = null;
  let prevWasSubagent = false;
  let currentTurn: string | undefined;

  for (const item of items) {
    const isSubagent = item.type === SUBAGENT_ACTIVITY_TYPE;
    if (!isSubagent) {
      prevWasSubagent = false;
      current = null;
      currentTurn = undefined;
      continue;
    }
    const turnChanged =
      item.turnId !== undefined && currentTurn !== undefined && item.turnId !== currentTurn;
    if (!prevWasSubagent || current === null || turnChanged) {
      current = [item];
      runs.push(current);
    } else {
      current.push(item);
    }
    prevWasSubagent = true;
    currentTurn = item.turnId;
  }

  const groups: SubagentRunGroup[] = [];
  for (const run of runs) {
    const group = collapseSubagentRun(run);
    if (group) groups.push(group);
  }
  return groups;
}

export function selectSubagentMember(
  group: SubagentRunGroup,
  childId: string,
): SubagentMember | undefined {
  return group.members.find((member) => member.childId === childId);
}

export function classifyToolGrouping(item: CodexGroupingItem): ToolGrouping {
  if (item.grouping) return item.grouping;
  if (item.type === "automatic-approval-review") {
    if (item.displayStatus === "approved") return "omit";
    if (item.displayStatus === "inProgress") return "groupable";
    return "standalone";
  }
  if (item.type === "web-search") {
    const query = item.query?.trim() ?? "";
    return query.length === 0 ? "omit" : "groupable";
  }
  if (item.type === "mcp-tool-call" && item.mcp?.isApp) return "standalone";
  if (item.standalone === true && (item.type === "exec" || item.type === "patch" || item.type === "dynamic-tool-call")) {
    return "standalone";
  }
  if (GROUPABLE_TYPES.has(item.type)) return "groupable";
  if (OMIT_TYPES.has(item.type)) return "omit";
  return "standalone";
}

export function mcpCompressionKey(item: CodexGroupingItem): string | null {
  if (classifyToolGrouping(item) !== "groupable") return null;
  if (item.type !== "mcp-tool-call") return null;
  if (item.completed !== true) return null;
  if (item.success === false) return null;
  const mcp = item.mcp;
  if (!mcp) return null;
  if (mcp.failed === true) return null;
  if (mcp.server === MCP_COMPUTER_USE_SERVER) return null;
  if (mcp.hasSource === true || (mcp.sourceKind !== undefined && mcp.sourceKind.length > 0)) return null;
  if (mcp.hasApproval === true) return null;
  if (mcp.isApp === true) return null;
  return JSON.stringify([
    mcp.server,
    mcp.tool ?? "",
    mcp.functionName ?? "",
    mcp.pluginId ?? "",
    mcp.connectorId ?? "",
    mcp.linkId ?? "",
    mcp.resourceUri ?? "",
    mcp.summaryKey ?? "",
  ]);
}

function compressMcpBatches(items: readonly CodexGroupingItem[]): McpCompressionBatch[] {
  const batches: McpCompressionBatch[] = [];
  for (const item of items) {
    const key = mcpCompressionKey(item);
    const last = batches.at(-1);
    if (key !== null && last && last.key === key) {
      last.itemIds.push(item.id);
      continue;
    }
    batches.push({ key, itemIds: [item.id] });
  }
  return batches;
}

// Filter omitted items, then group contiguous groupable ones. Do not reuse subagent raw-split.
export function groupTools(items: readonly CodexGroupingItem[]): ToolRenderUnit[] {
  const visible: Array<{ item: CodexGroupingItem; grouping: Exclude<ToolGrouping, "omit"> }> = [];
  for (const item of items) {
    const grouping = classifyToolGrouping(item);
    if (grouping === "omit") continue;
    visible.push({ item, grouping });
  }

  const units: ToolRenderUnit[] = [];
  let pending: CodexGroupingItem[] = [];

  const flush = (): void => {
    const first = pending[0];
    if (!first) return;
    units.push({
      kind: "group",
      key: `agent-activity-group:${first.id}`,
      items: pending,
      mcpBatches: compressMcpBatches(pending),
    });
    pending = [];
  };

  for (const row of visible) {
    if (row.grouping === "groupable") {
      pending.push(row.item);
      continue;
    }
    flush();
    units.push({
      kind: "standalone",
      key: `agent-activity-standalone:${row.item.id}`,
      item: row.item,
    });
  }
  flush();
  return units;
}
