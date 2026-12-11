import path from "node:path";
import type { TranslatedFrame } from "../stream-translate.js";
import { codexConversationTurns } from "./codex-conversation-turns.js";

/** Official live work-status projected onto the phone working row. */
export type CodexActivity = {
  phase: string;
  active: boolean;
  summary?: string;
  count?: number;
  stepCurrent?: number;
  stepTotal?: number;
  filesChanged?: number;
  added?: number;
  removed?: number;
  /** Official Desktop turn verbs: edited_files,read_files,ran_commands */
  actionSummary?: string;
};

export type ConversationState = Record<string, any>;

const DONE_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function activityKey(activity: CodexActivity): string {
  return [
    activity.phase,
    activity.summary ?? "",
    activity.count ?? "",
    activity.stepCurrent ?? "",
    activity.stepTotal ?? "",
    activity.filesChanged ?? "",
    activity.added ?? "",
    activity.removed ?? "",
    activity.actionSummary ?? "",
  ].join("\0");
}

/** Live working row paints 正在运行 {整段命令}. Keep enough of a one-line
 *  shell so `-axo` and the rest of the pipeline stay on the phone. */
const COMMAND_PREVIEW_LIMIT = 240;

export function officialCommandPreview(command?: unknown): string | undefined {
  if (typeof command !== "string") return undefined;
  const compact = command
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  if (!compact) return undefined;
  return compact.length > COMMAND_PREVIEW_LIMIT
    ? `${compact.slice(0, COMMAND_PREVIEW_LIMIT - 1)}…`
    : compact;
}

export function extractExecCommand(
  item: Record<string, unknown>,
): string | undefined {
  const direct = officialCommandPreview(item.command);
  if (direct) return direct;
  const input = item.input;
  if (typeof input !== "string") return undefined;
  const match = input.match(
    /exec_command\(\s*\{\s*cmd\s*:\s*"((?:\\.|[^"\\])*)"/,
  );
  if (!match) return officialCommandPreview(input);
  const raw = match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
  return officialCommandPreview(raw);
}

export function displayNameFromPath(
  filePath?: string | null,
  name?: string | null,
): string | undefined {
  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (trimmedName && !trimmedName.includes("/") && !trimmedName.includes("\\")) {
    return trimmedName;
  }
  const trimmedPath = typeof filePath === "string" ? filePath.trim() : "";
  if (trimmedPath) {
    const base = path.basename(trimmedPath.replace(/[\\/]+$/, ""));
    if (base) return base;
  }
  return trimmedName || undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function latestAction(
  item: Record<string, unknown>,
): Record<string, unknown> | null {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const action = asRecord(actions[i]);
    if (action) return action;
  }
  return null;
}

function itemIsDone(item: Record<string, unknown>): boolean {
  const status = item.status;
  return typeof status === "string" && DONE_STATUSES.has(status);
}

function typeKey(item: Record<string, unknown>): string {
  return typeof item.type === "string"
    ? item.type.replace(/_/g, "").toLowerCase()
    : "";
}

function isCommandItem(item: Record<string, unknown>): boolean {
  const key = typeKey(item);
  return (
    key === "commandexecution" ||
    key === "customtoolcall" ||
    key === "mcptoolcall"
  );
}

function isFileChangeItem(item: Record<string, unknown>): boolean {
  return typeKey(item) === "filechange";
}

function isReasoningItem(item: Record<string, unknown>): boolean {
  return typeKey(item) === "reasoning";
}

function isAgentMessageItem(item: Record<string, unknown>): boolean {
  return typeKey(item) === "agentmessage";
}

/** Official App "正在读取 SKILL.md" is a read of that file, even when
 * conversationState omits commandActions and only has the exec payload. */
function inferReadBasename(item: Record<string, unknown>): string | undefined {
  const blobs = [
    typeof item.command === "string" ? item.command : "",
    typeof item.input === "string" ? item.input : "",
    extractExecCommand(item) ?? "",
  ].join("\n");
  if (!blobs.trim()) return undefined;
  const cat = blobs.match(
    /(?:^|[\s"'=])(?:cat|head|less|type)\s+['"]?(\/?[^\s'"]+)/i,
  );
  if (cat?.[1]) return displayNameFromPath(cat[1]);
  const skill = blobs.match(/([\w.\-]*SKILL\.md)/i);
  if (skill?.[1]) return displayNameFromPath(skill[1]);
  return undefined;
}

export function deriveCommandActivity(
  item: Record<string, unknown>,
): CodexActivity {
  const action = latestAction(item);
  if (!action) {
    const readName = inferReadBasename(item);
    if (readName) return { phase: "reading", active: true, summary: readName };
    const summary = extractExecCommand(item);
    if (summary) return { phase: "runningCommand", active: true, summary };
    if (isCommandItem(item)) {
      return { phase: "working", active: true };
    }
    return { phase: "working", active: true };
  }
  switch (action.type) {
    case "read": {
      const summary = displayNameFromPath(
        typeof action.path === "string" ? action.path : null,
        typeof action.name === "string" ? action.name : null,
      );
      return {
        phase: "reading",
        active: true,
        ...(summary ? { summary } : {}),
      };
    }
    case "listFiles": {
      const summary = displayNameFromPath(
        typeof action.path === "string" ? action.path : null,
      );
      return {
        phase: "listing",
        active: true,
        ...(summary ? { summary } : {}),
      };
    }
    case "search": {
      const query =
        typeof action.query === "string" ? action.query.trim() : "";
      const summary =
        query ||
        displayNameFromPath(
          typeof action.path === "string" ? action.path : null,
        );
      return {
        phase: "searching",
        active: true,
        ...(summary ? { summary } : {}),
      };
    }
    default: {
      const summary =
        officialCommandPreview(action.command) ?? extractExecCommand(item);
      return summary
        ? { phase: "runningCommand", active: true, summary }
        : { phase: "working", active: true };
    }
  }
}

function fileChangeCount(item: Record<string, unknown>): number | undefined {
  const changes = item.changes;
  if (Array.isArray(changes)) return changes.length;
  if (changes && typeof changes === "object") {
    return Object.keys(changes as Record<string, unknown>).length;
  }
  return undefined;
}

function isWorkItem(item: Record<string, unknown>): boolean {
  return isCommandItem(item) || isFileChangeItem(item);
}

function turnProgress(
  items: unknown[],
  current?: Record<string, unknown>,
): { stepCurrent?: number; stepTotal?: number } {
  const work = items
    .map((value) => asRecord(value))
    .filter((item): item is Record<string, unknown> => !!item && isWorkItem(item));
  if (work.length === 0) return {};
  if (current) {
    const index = work.lastIndexOf(current);
    return {
      stepCurrent: index >= 0 ? index + 1 : work.length,
      stepTotal: work.length,
    };
  }
  const done = work.filter(itemIsDone).length;
  return {
    stepCurrent: done > 0 ? done : work.length,
    stepTotal: work.length,
  };
}

export function deriveActionSummary(items: unknown[]): string | undefined {
  let edited = false;
  let read = false;
  let ran = false;
  for (const value of items) {
    const item = asRecord(value);
    if (!item) continue;
    if (isFileChangeItem(item)) {
      edited = true;
      continue;
    }
    if (typeKey(item) === "customtoolcall" || typeKey(item) === "mcptoolcall") {
      ran = true;
      continue;
    }
    if (typeKey(item) !== "commandexecution") continue;
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const types = actions
      .map((action) => asRecord(action)?.type)
      .filter((type): type is string => typeof type === "string");
    if (types.length > 0 && types.every((type) => type === "read")) read = true;
    else if (types.some((type) => type === "read")) read = true;
    if (types.some((type) => type !== "read" && type !== "listFiles" && type !== "search")) {
      ran = true;
    }
    if (types.length === 0) ran = true;
  }
  const parts: string[] = [];
  if (edited) parts.push("edited_files");
  if (read) parts.push("read_files");
  if (ran) parts.push("ran_commands");
  return parts.length > 0 ? parts.join(",") : undefined;
}

function turnDiffStats(turn: Record<string, unknown> | null): {
  filesChanged?: number;
  added?: number;
  removed?: number;
} {
  const diff = asRecord(turn?.diff);
  if (!diff) return {};
  const filesChanged =
    numberField(diff, "filesChanged") ??
    numberField(diff, "files") ??
    (Array.isArray(diff.files) ? diff.files.length : undefined);
  return {
    ...(filesChanged != null ? { filesChanged } : {}),
    ...(numberField(diff, "added") != null
      ? { added: numberField(diff, "added") }
      : numberField(diff, "additions") != null
        ? { added: numberField(diff, "additions") }
        : {}),
    ...(numberField(diff, "removed") != null
      ? { removed: numberField(diff, "removed") }
      : numberField(diff, "deletions") != null
        ? { removed: numberField(diff, "deletions") }
        : {}),
  };
}

function numberField(
  rec: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function withTurnChrome(
  activity: CodexActivity,
  turn: Record<string, unknown> | null,
  items: unknown[],
  current?: Record<string, unknown>,
): CodexActivity {
  const actionSummary = deriveActionSummary(items);
  return {
    ...activity,
    ...turnProgress(items, current),
    ...turnDiffStats(turn),
    ...(actionSummary ? { actionSummary } : {}),
  };
}

export function deriveDesktopActivity(
  state: ConversationState | null,
): CodexActivity | null {
  const type = state?.threadRuntimeStatus?.type;
  if (type === "idle") return { phase: "idle", active: false };
  if (type !== "active") return null;

  const turns = codexConversationTurns(state);
  const turnRec = turns.length > 0 ? asRecord(turns[turns.length - 1]) : null;
  const items = Array.isArray(turnRec?.items) ? turnRec.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = asRecord(items[i]);
    if (!item || itemIsDone(item)) continue;
    if (isCommandItem(item)) {
      return withTurnChrome(deriveCommandActivity(item), turnRec, items, item);
    }
    if (isFileChangeItem(item)) {
      const count = fileChangeCount(item);
      return withTurnChrome(
        {
          phase: "editing",
          active: true,
          ...(count && count > 0 ? { count } : {}),
        },
        turnRec,
        items,
        item,
      );
    }
    if (isReasoningItem(item)) {
      return withTurnChrome(
        { phase: "thinking", active: true },
        turnRec,
        items,
      );
    }
    if (isAgentMessageItem(item)) {
      return withTurnChrome(
        { phase: "writing", active: true },
        turnRec,
        items,
      );
    }
  }
  return withTurnChrome({ phase: "working", active: true }, turnRec, items);
}

export function activityPayload(
  activity: CodexActivity,
  startedAt?: string,
  sourceLocale?: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    phase: activity.phase,
    active: activity.active,
  };
  if (activity.summary) payload.summary = activity.summary;
  if (activity.count != null) payload.count = activity.count;
  if (activity.stepCurrent != null) payload.stepCurrent = activity.stepCurrent;
  if (activity.stepTotal != null) payload.stepTotal = activity.stepTotal;
  if (activity.filesChanged != null) payload.filesChanged = activity.filesChanged;
  if (activity.added != null) payload.added = activity.added;
  if (activity.removed != null) payload.removed = activity.removed;
  if (activity.actionSummary) payload.actionSummary = activity.actionSummary;
  if (sourceLocale) payload.sourceLocale = sourceLocale;
  if (startedAt) payload.startedAt = startedAt;
  return payload;
}

export function nextActivityFrame(
  prevKey: string | null,
  activity: CodexActivity,
  now: () => string = () => new Date().toISOString(),
  sourceLocale?: string,
): { key: string; frames: TranslatedFrame[] } {
  const key = activityKey(activity);
  if (key === prevKey) return { key, frames: [] };
  return {
    key,
    frames: [
      {
        type: "event",
        kind: "activity_status",
        payload: activityPayload(activity, now(), sourceLocale),
      },
    ],
  };
}
