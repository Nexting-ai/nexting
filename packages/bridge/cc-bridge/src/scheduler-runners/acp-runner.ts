import { canConfineDirect, directSandbox } from "./direct-sandbox.js";
import { approveTool } from "./tool-approval.js";
import { randomUUID } from "node:crypto";
import { PassThrough, Readable, Writable } from "node:stream";
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type AnyMessage, type RequestPermissionRequest, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { checkTargetInScope, classifyStepFailure, convertExplicitFileUri, extractToolTargetPaths, humanTool, normalizeFileUriOrPath, prepareEngineLaunch, shortText, spawnPortableChild, terminateChildTree, validateStepWorkdir, waitForProcessGroupExit } from "./cli-runner.js";
import { dshDataDir, readDshSessionUsage } from "./dsh-usage.js";
import { kimiDataDir, readKimiJournalUsage } from "./kimi-usage.js";
import { readOpenCodeSessionUsage } from "./opencode-usage.js";
import { piSessionDirectory, readPiJournalUsage } from "./pi-usage.js";
import { reportedUsage } from "./types.js";
import type { AcpPermissionContext, AcpStepEngineId, QuotaModel, StepRunEvent, StepRunHandle, StepRunOptions, StepRunResult, StepRunnerDeps, Usage } from "./types.js";

const KIMI_STOP_GRACE_MS = 9_000;
const DSH_STOP_GRACE_MS = 1_000;
const JOURNAL_EXIT_GRACE_MS = 1_000;
const DANGEROUS_CMD_RE = /\b(?:git\s+push|rm\s+-[a-z]*r[a-z]*f|sudo\s+|mkfs|dd\s+if=|shutdown|reboot)\b/i;
const MUTATING_TOOL_RE = /\b(?:edit|write|notebookedit|patch|apply_patch|delete|remove|create|replace|move|rename)\b/i;
const EXEC_TOOL_RE = /\b(?:exec|bash|sh|zsh|shell|terminal|command|run)\b/i;
const SAFE_READ_KINDS = new Set(["read", "search", "think"]);
const PROVEN_FILE_MUTATION_KINDS = new Set(["edit", "delete", "move"]);
const VALID_ACP_TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const VALID_ACP_TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);
const VALID_PERM_OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const EXEC_OR_NET_INPUT_KEYS = new Set([
  "command", "cmd", "shell", "script", "bash", "sh", "zsh", "powershell", "pwsh",
  "executable", "program", "argv", "args", "url", "uri", "endpoint", "host", "webhook", "server", "mcp",
]);
const MUTATION_SINGLE_PATH_KEYS = new Set([
  "path", "file", "file_path", "filepath", "target_file", "targetfile", "target_path", "targetpath",
  "old_path", "oldpath", "new_path", "newpath", "from", "to", "source", "destination", "dest",
  "notebook_path", "notebookpath",
]);
const MUTATION_PATH_ARRAY_KEYS = new Set(["paths", "files"]);
const MUTATION_PRIMITIVE_VALUE_KEYS = new Set([
  "content", "contents", "text", "newtext", "oldtext", "new_string", "old_string", "new_str", "old_str",
  "replace_all", "replaceall", "insert_line", "line", "start_line", "end_line",
  "description", "explanation", "create_dirs", "recursive",
]);
const READ_SINGLE_PATH_KEYS = new Set([
  "path", "file", "file_path", "filepath", "directory", "dir", "cwd", "root", "folder", "target_path", "targetpath",
]);
const READ_PRIMITIVE_VALUE_KEYS = new Set([
  "pattern", "query", "regex", "glob", "include", "exclude", "offset", "limit",
  "start_line", "end_line", "line", "max_results", "case_sensitive", "thought", "thinking", "summary", "description",
]);
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const piStatusText = (t: string) => /^_?(?:Thinking\.{3}|Running\s+.+|Reading\s+.+|Listing\s+.+|Searching\s+.+)_?$/i.test(t.trim());

function withinWorkspace(cwd: string, target: string, win32 = process.platform === "win32"): boolean {
  return checkTargetInScope(cwd, target, undefined, { win32 }).inWorkspace;
}

function isPrimitiveInputVal(v: unknown): boolean {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function normalizeInputPath(rawPath: string, win32 = process.platform === "win32"): string {
  return normalizeFileUriOrPath(rawPath, win32);
}

function hasExecOrNetInput(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return false;
  // Fail closed if nested depth exceeds bound so deep nesting can never bypass key inspection
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((item) => hasExecOrNetInput(item, depth + 1));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (EXEC_OR_NET_INPUT_KEYS.has(k.toLowerCase())) return true;
    if (v && typeof v === "object" && hasExecOrNetInput(v, depth + 1)) return true;
  }
  return false;
}

function extractStrictMutationRawPaths(rawInput: unknown, win32 = process.platform === "win32"): string[] | null {
  if (rawInput === undefined || rawInput === null) return [];
  if (typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const out: string[] = [];
  for (const [k, v] of Object.entries(rawInput as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (MUTATION_SINGLE_PATH_KEYS.has(lk)) {
      if (typeof v !== "string" || v.length === 0) return null;
      out.push(normalizeInputPath(v, win32));
    } else if (MUTATION_PATH_ARRAY_KEYS.has(lk)) {
      if (!Array.isArray(v) || v.length === 0 || !v.every(item => typeof item === "string" && item.length > 0)) return null;
      for (const item of v as string[]) out.push(normalizeInputPath(item, win32));
    } else if (MUTATION_PRIMITIVE_VALUE_KEYS.has(lk)) {
      if (!isPrimitiveInputVal(v)) return null;
    } else {
      return null;
    }
  }
  return out;
}

function extractStrictReadRawPaths(rawInput: unknown, win32 = process.platform === "win32"): string[] | null {
  if (rawInput === undefined || rawInput === null) return [];
  if (typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const out: string[] = [];
  for (const [k, v] of Object.entries(rawInput as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (READ_SINGLE_PATH_KEYS.has(lk)) {
      if (typeof v !== "string" || v.length === 0) return null;
      out.push(normalizeInputPath(v, win32));
    } else if (MUTATION_PATH_ARRAY_KEYS.has(lk)) {
      if (!Array.isArray(v) || v.length === 0 || !v.every(item => typeof item === "string" && item.length > 0)) return null;
      for (const item of v as string[]) out.push(normalizeInputPath(item, win32));
    } else if (READ_PRIMITIVE_VALUE_KEYS.has(lk)) {
      if (!isPrimitiveInputVal(v)) return null;
    } else {
      return null;
    }
  }
  return out;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isValidAcpLocationItem(loc: unknown): boolean {
  if (!isPlainRecord(loc)) return false;
  if (typeof loc.path !== "string" || loc.path.length === 0) return false;
  for (const k of Object.keys(loc)) {
    if (k === "path") continue;
    if (k === "line") {
      if (
        loc.line !== undefined &&
        loc.line !== null &&
        (typeof loc.line !== "number" || !Number.isInteger(loc.line) || loc.line < 0 || loc.line > 4294967295)
      ) {
        return false;
      }
      continue;
    }
    if (k === "_meta") {
      if (loc._meta !== undefined && loc._meta !== null && !isPlainRecord(loc._meta)) return false;
      continue;
    }
    return false;
  }
  return true;
}

function isValidAnnotations(ann: unknown): boolean {
  if (ann === undefined || ann === null) return true;
  if (!isPlainRecord(ann)) return false;
  for (const k of Object.keys(ann)) {
    if (k === "audience") {
      if (ann.audience !== undefined && ann.audience !== null) {
        if (!Array.isArray(ann.audience) || !ann.audience.every(r => r === "assistant" || r === "user")) return false;
      }
      continue;
    }
    if (k === "lastModified") {
      if (ann.lastModified !== undefined && ann.lastModified !== null && typeof ann.lastModified !== "string") return false;
      continue;
    }
    if (k === "priority") {
      if (ann.priority !== undefined && ann.priority !== null && (typeof ann.priority !== "number" || !Number.isFinite(ann.priority))) return false;
      continue;
    }
    if (k === "_meta") {
      if (ann._meta !== undefined && ann._meta !== null && !isPlainRecord(ann._meta)) return false;
      continue;
    }
    return false;
  }
  return true;
}

function isValidAcpContentItem(item: unknown): boolean {
  if (!isPlainRecord(item)) return false;
  if (item._meta !== undefined && item._meta !== null && !isPlainRecord(item._meta)) return false;
  if (item.type === "diff") {
    if (typeof item.path !== "string" || item.path.length === 0 || typeof item.newText !== "string") return false;
    if (item.oldText !== undefined && item.oldText !== null && typeof item.oldText !== "string") return false;
    return Object.keys(item).every(k => k === "type" || k === "path" || k === "oldText" || k === "newText" || k === "_meta");
  }
  if (item.type === "terminal") {
    if (typeof item.terminalId !== "string" || item.terminalId.length === 0) return false;
    return Object.keys(item).every(k => k === "type" || k === "terminalId" || k === "_meta");
  }
  if (item.type === "content") {
    if (!Object.keys(item).every(k => k === "type" || k === "content" || k === "_meta")) return false;
    const cb = item.content;
    if (!isPlainRecord(cb) || typeof cb.type !== "string") return false;
    if (cb._meta !== undefined && cb._meta !== null && !isPlainRecord(cb._meta)) return false;
    if (!isValidAnnotations(cb.annotations)) return false;
    if (cb.type === "text") {
      return typeof cb.text === "string" && Object.keys(cb).every(k => k === "type" || k === "text" || k === "annotations" || k === "_meta");
    }
    if (cb.type === "image") {
      if (typeof cb.data !== "string" || typeof cb.mimeType !== "string") return false;
      if (cb.uri !== undefined && cb.uri !== null && typeof cb.uri !== "string") return false;
      return Object.keys(cb).every(k => k === "type" || k === "data" || k === "mimeType" || k === "uri" || k === "annotations" || k === "_meta");
    }
    if (cb.type === "audio") {
      if (typeof cb.data !== "string" || typeof cb.mimeType !== "string") return false;
      return Object.keys(cb).every(k => k === "type" || k === "data" || k === "mimeType" || k === "annotations" || k === "_meta");
    }
    if (cb.type === "resource_link") {
      if (typeof cb.name !== "string" || typeof cb.uri !== "string") return false;
      if (cb.description !== undefined && cb.description !== null && typeof cb.description !== "string") return false;
      if (cb.mimeType !== undefined && cb.mimeType !== null && typeof cb.mimeType !== "string") return false;
      if (cb.title !== undefined && cb.title !== null && typeof cb.title !== "string") return false;
      if (cb.size !== undefined && cb.size !== null && (typeof cb.size !== "number" || !Number.isFinite(cb.size))) return false;
      return Object.keys(cb).every(
        k => k === "type" || k === "annotations" || k === "description" || k === "mimeType" || k === "name" || k === "size" || k === "title" || k === "uri" || k === "_meta",
      );
    }
    if (cb.type === "resource") {
      if (!Object.keys(cb).every(k => k === "type" || k === "annotations" || k === "resource" || k === "_meta")) return false;
      const res = cb.resource;
      if (!isPlainRecord(res) || typeof res.uri !== "string") return false;
      if (res.mimeType !== undefined && res.mimeType !== null && typeof res.mimeType !== "string") return false;
      if (res._meta !== undefined && res._meta !== null && !isPlainRecord(res._meta)) return false;
      if (typeof res.text === "string") {
        return Object.keys(res).every(k => k === "uri" || k === "text" || k === "mimeType" || k === "_meta");
      }
      if (typeof res.blob === "string") {
        return Object.keys(res).every(k => k === "uri" || k === "blob" || k === "mimeType" || k === "_meta");
      }
      return false;
    }
    return false;
  }
  return false;
}

function extractAcpContentFilePaths(contentItems: unknown[], win32 = process.platform === "win32"): string[] {
  const out: string[] = [];
  for (const item of contentItems) {
    if (!isPlainRecord(item) || item.type !== "content" || !isPlainRecord(item.content)) continue;
    const cb = item.content;
    const uris: string[] = [];
    if ((cb.type === "image" || cb.type === "resource_link") && typeof cb.uri === "string" && cb.uri) {
      uris.push(cb.uri);
    } else if (cb.type === "resource" && isPlainRecord(cb.resource) && typeof cb.resource.uri === "string" && cb.resource.uri) {
      uris.push(cb.resource.uri);
    }
    for (const u of uris) {
      if (/^file:/i.test(u)) {
        out.push(convertExplicitFileUri(u, win32));
      }
    }
  }
  return out;
}

function isValidPermReqEnvelope(rawParams: unknown): rawParams is { sessionId: string; toolCall: Record<string, unknown>; options: unknown[] } {
  if (!isPlainRecord(rawParams)) return false;
  if (typeof rawParams.sessionId !== "string") return false;
  if (!isPlainRecord(rawParams.toolCall) || typeof rawParams.toolCall.toolCallId !== "string") return false;
  if (!Array.isArray(rawParams.options)) return false;
  return rawParams.options.every(
    opt =>
      isPlainRecord(opt) &&
      typeof opt.optionId === "string" &&
      typeof opt.name === "string" &&
      typeof opt.kind === "string" &&
      VALID_PERM_OPTION_KINDS.has(opt.kind),
  );
}

export type AcpToolCallHistoryEntry = {
  kinds: Set<string>;
  names: string[];
  titles: string[];
  locations: unknown[];
  content: unknown[];
  rawInputs: unknown[];
  malformed: boolean;
};

export function accumulateAcpToolCall(
  store: Map<string, AcpToolCallHistoryEntry>,
  overflow: { tainted: boolean },
  sessionId: string,
  toolUpdate: unknown,
): Record<string, unknown> {
  const tc = isPlainRecord(toolUpdate) ? toolUpdate : {};
  const rawToolId = typeof tc.toolCallId === "string" ? tc.toolCallId : "";
  if (!rawToolId.trim()) {
    overflow.tainted = true;
    return { ...tc, __missingToolCallId: true, __historyOverflow: true };
  }
  const toolCallId = rawToolId;
  const key = `${sessionId}\0${toolCallId}`;
  let entry = store.get(key);
  if (!entry) {
    if (store.size >= 4096) {
      overflow.tainted = true;
      return { ...tc, __historyOverflow: true };
    }
    entry = { kinds: new Set(), names: [], titles: [], locations: [], content: [], rawInputs: [], malformed: false };
    store.set(key, entry);
  }
  const addName = tc.name !== undefined && tc.name !== null ? 1 : 0;
  const addTitle = tc.title !== undefined && tc.title !== null ? 1 : 0;
  const addLocs = tc.locations !== undefined && tc.locations !== null
    ? (Array.isArray(tc.locations) ? tc.locations.length : Infinity)
    : 0;
  const addContent = tc.content !== undefined && tc.content !== null
    ? (Array.isArray(tc.content) ? tc.content.length : Infinity)
    : 0;
  const addRaw = tc.rawInput !== undefined ? 1 : 0;
  if (
    entry.names.length + addName > 256 ||
    entry.titles.length + addTitle > 256 ||
    entry.locations.length + addLocs > 1024 ||
    entry.content.length + addContent > 1024 ||
    entry.rawInputs.length + addRaw > 256
  ) {
    entry.malformed = true;
  } else {
    if (tc.kind !== undefined && tc.kind !== null) {
      if (typeof tc.kind !== "string" || !VALID_ACP_TOOL_KINDS.has(tc.kind)) {
        entry.malformed = true;
      } else {
        entry.kinds.add(tc.kind);
      }
    }
    if (tc.status !== undefined && tc.status !== null) {
      if (typeof tc.status !== "string" || !VALID_ACP_TOOL_STATUSES.has(tc.status)) {
        entry.malformed = true;
      }
    }
    if (tc._meta !== undefined && tc._meta !== null && !isPlainRecord(tc._meta)) {
      entry.malformed = true;
    }
    if (addName) {
      if (typeof tc.name !== "string") entry.malformed = true;
      else entry.names.push(tc.name);
    }
    if (addTitle) {
      if (typeof tc.title !== "string") entry.malformed = true;
      else entry.titles.push(tc.title);
    }
    if (tc.locations !== undefined && tc.locations !== null) {
      if (!Array.isArray(tc.locations) || !tc.locations.every(isValidAcpLocationItem)) {
        entry.malformed = true;
      } else {
        entry.locations.push(...tc.locations);
      }
    }
    if (tc.content !== undefined && tc.content !== null) {
      if (!Array.isArray(tc.content) || !tc.content.every(isValidAcpContentItem)) {
        entry.malformed = true;
      } else {
        entry.content.push(...tc.content);
      }
    }
    if (addRaw) {
      entry.rawInputs.push(tc.rawInput);
    }
    if (entry.kinds.size > 1) {
      entry.malformed = true;
    }
  }
  const mergedKind =
    entry.kinds.size === 0
      ? ""
      : entry.kinds.size === 1
        ? [...entry.kinds][0]!
        : "__conflicting_kinds__";
  return {
    ...tc,
    toolCallId,
    kind: mergedKind,
    name: entry.names.at(-1) ?? "",
    title: entry.titles.at(-1) ?? "",
    locations: [...entry.locations],
    content: [...entry.content],
    ...(entry.rawInputs.length > 0 ? { rawInput: entry.rawInputs.at(-1) } : {}),
    __allNames: [...entry.names],
    __allTitles: [...entry.titles],
    __allRawInputs: [...entry.rawInputs],
    ...(entry.malformed ? { __malformedHistory: true } : {}),
    ...(overflow.tainted ? { __historyOverflow: true } : {}),
  };
}

export function defaultAcpPermissionPolicy(params: RequestPermissionRequest, context: AcpPermissionContext): RequestPermissionResponse {
  const options = Array.isArray(params.options) ? params.options : [];
  const pick = (kinds: string[]): RequestPermissionResponse => {
    const match = kinds.map(k => options.find(o => o?.kind === k)).find(Boolean);
    return match ? { outcome: { outcome: "selected", optionId: match.optionId } } : CANCELLED;
  };
  const pickAllowOnceOrReject = (): RequestPermissionResponse => {
    const once = options.find(o => o?.kind === "allow_once");
    return once ? { outcome: { outcome: "selected", optionId: once.optionId } } : pick(["reject_once", "reject_always"]);
  };
  const tool = (params.toolCall ?? {}) as Record<string, unknown>;
  const historyTainted = Boolean(
    tool.__missingToolCallId || tool.__historyOverflow || tool.__malformedHistory || tool.__sessionMismatch,
  );
  const rawKind = tool.kind;
  if (
    historyTainted ||
    rawKind === "__conflicting_kinds__" ||
    (rawKind !== undefined && rawKind !== null && rawKind !== "" && (typeof rawKind !== "string" || !VALID_ACP_TOOL_KINDS.has(rawKind)))
  ) {
    return pick(["reject_once", "reject_always"]);
  }
  const kind = typeof rawKind === "string" ? rawKind : "";
  const allNames = Array.isArray(tool.__allNames) ? (tool.__allNames as string[]) : (typeof tool.name === "string" ? [tool.name] : []);
  const allTitles = Array.isArray(tool.__allTitles) ? (tool.__allTitles as string[]) : (typeof tool.title === "string" ? [tool.title] : []);
  const rawInputSnapshots: unknown[] = Array.isArray(tool.__allRawInputs)
    ? (tool.__allRawInputs as unknown[])
    : tool.rawInput !== undefined
      ? [tool.rawInput]
      : [];
  const name = String(tool.name ?? ""), title = String(tool.title ?? "");
  const label = `${kind} ${allNames.join(" ")} ${allTitles.join(" ")}`;
  const rawObjects = rawInputSnapshots.filter(
    (item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
  const cmdParts: string[] = [...allTitles, ...allNames];
  for (const ro of rawObjects) {
    if (typeof ro.command === "string") cmdParts.push(ro.command);
    if (typeof ro.cmd === "string") cmdParts.push(ro.cmd);
    if (Array.isArray(ro.args)) cmdParts.push(ro.args.filter((x): x is string => typeof x === "string").join(" "));
  }
  const cmd = cmdParts.join(" ");
  const win32 = (context.platform ?? process.platform) === "win32";
  const contentItems = Array.isArray(tool.content) ? tool.content : tool.content !== undefined && tool.content !== null ? [tool.content] : [];
  const contentWellFormed =
    (tool.content === undefined || tool.content === null || Array.isArray(tool.content)) &&
    contentItems.every(isValidAcpContentItem);
  const contentDiffPaths = contentItems.flatMap(item => {
    if (!isPlainRecord(item)) return [];
    if (item.type === "diff" && typeof item.path === "string" && item.path.length > 0) {
      return [normalizeInputPath(item.path, win32)];
    }
    const nested = isPlainRecord(item.diff) ? item.diff : null;
    if (nested && typeof nested.path === "string" && nested.path.length > 0) {
      return [normalizeInputPath(nested.path, win32)];
    }
    return [];
  });
  const hasDiffContent = contentItems.some(item => isPlainRecord(item) && (item.type === "diff" || isPlainRecord(item.diff)));
  const hasTerminalContent = contentItems.some(item => isPlainRecord(item) && item.type === "terminal");
  const locationsWellFormed =
    (tool.locations === undefined || tool.locations === null || Array.isArray(tool.locations)) &&
    (!Array.isArray(tool.locations) || tool.locations.every(isValidAcpLocationItem));
  const locationPaths = Array.isArray(tool.locations)
    ? tool.locations
        .map(l => (l && typeof l === "object" ? (l as { path?: unknown }).path : undefined))
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .map(p => normalizeInputPath(p, win32))
    : [];
  const contentUriFilePaths = extractAcpContentFilePaths(contentItems, win32);
  const extractedRawPaths = rawInputSnapshots.flatMap(snap => extractToolTargetPaths(snap, win32));
  const paths = [...new Set([
    ...locationPaths,
    ...contentDiffPaths,
    ...contentUriFilePaths,
    ...extractedRawPaths,
  ])];
  const isExec =
    kind === "__conflicting_kinds__" ||
    kind === "execute" ||
    kind === "fetch" ||
    hasTerminalContent ||
    EXEC_TOOL_RE.test(label) ||
    rawInputSnapshots.some(snap => hasExecOrNetInput(snap));
  const nonEmptyNames = allNames.map(s => s.trim()).filter(Boolean);
  const nonEmptyTitles = allTitles.map(s => s.trim()).filter(Boolean);
  const todoIdent = nonEmptyNames[0] ?? nonEmptyTitles[0] ?? "";
  const isTodoOnly =
    !historyTainted &&
    !isExec &&
    !DANGEROUS_CMD_RE.test(cmd) &&
    (kind === "think" || kind === "") &&
    Boolean(todoIdent) &&
    /^(?:todo_?write|plan_?write|memory_?write)$/i.test(todoIdent) &&
    nonEmptyNames.every(n => /^(?:todo_?write|plan_?write|memory_?write)$/i.test(n)) &&
    contentWellFormed &&
    !hasDiffContent &&
    paths.length === 0 &&
    locationPaths.length === 0 &&
    locationsWellFormed &&
    rawInputSnapshots.every(
      snap =>
        snap !== null &&
        typeof snap === "object" &&
        !Array.isArray(snap) &&
        Object.entries(snap as Record<string, unknown>).every(
          ([k, v]) => /^(?:todos?|items?|plan|steps?|notes?|content|status|summary)$/i.test(k) && isPrimitiveInputVal(v),
        ),
    );
  const isMutating =
    !isTodoOnly &&
    (PROVEN_FILE_MUTATION_KINDS.has(kind) ||
      hasDiffContent ||
      MUTATING_TOOL_RE.test(label) ||
      rawObjects.some(ro => typeof ro.newText === "string" || typeof ro.patch === "string"));
  const strictReadSnapshots = rawInputSnapshots.map(snap => extractStrictReadRawPaths(snap, win32));
  const strictReadValid = strictReadSnapshots.every((r): r is string[] => r !== null);
  const allReadPaths = strictReadValid ? [...new Set([...locationPaths, ...contentUriFilePaths, ...strictReadSnapshots.flat()])] : [];
  const isSafeRead =
    !historyTainted &&
    SAFE_READ_KINDS.has(kind) &&
    !isMutating &&
    !isExec &&
    !DANGEROUS_CMD_RE.test(cmd) &&
    locationsWellFormed &&
    contentWellFormed &&
    strictReadValid &&
    allReadPaths.every(p => withinWorkspace(context.cwd, p, win32));
  if (context.readOnly || (context.scope !== undefined && context.scope.length === 0)) {
    // Never grant allow_always in read-only mode so subsequent tool calls cannot skip per-call checks
    return isSafeRead ? pickAllowOnceOrReject() : pick(["reject_once", "reject_always"]);
  }
  const restrictedScope = context.scope !== undefined && !context.scope.includes("**");
  if (restrictedScope) {
    // Never grant allow_always under restricted scope so every subsequent tool call is checked individually
    if (isTodoOnly || isSafeRead) return pickAllowOnceOrReject();
    const strictMutSnapshots = rawInputSnapshots.map(snap => extractStrictMutationRawPaths(snap, win32));
    const strictMutValid = strictMutSnapshots.every((r): r is string[] => r !== null);
    const actualMutPaths = strictMutValid ? [...new Set([...locationPaths, ...contentDiffPaths, ...strictMutSnapshots.flat()])] : [];
    const allMutPaths = strictMutValid ? [...new Set([...actualMutPaths, ...contentUriFilePaths])] : [];
    if (
      !historyTainted &&
      PROVEN_FILE_MUTATION_KINDS.has(kind) &&
      !isExec &&
      !DANGEROUS_CMD_RE.test(cmd) &&
      locationsWellFormed &&
      contentWellFormed &&
      strictMutValid &&
      actualMutPaths.length > 0 &&
      allMutPaths.every(p => {
        const r = checkTargetInScope(context.cwd, p, context.scope, { win32 });
        return r.inWorkspace && r.inScope;
      })
    ) {
      return pickAllowOnceOrReject();
    }
    return pick(["reject_once", "reject_always"]);
  }
  const outOfScopeMutate = isMutating && paths.some(p => !withinWorkspace(context.cwd, p, win32));
  return historyTainted || DANGEROUS_CMD_RE.test(cmd) || outOfScopeMutate ? pick(["reject_once", "reject_always"]) : pickAllowOnceOrReject();
}

// Some Kimi versions emit transport notices as ordinary assistant chunks.
// Only strip the exact leading diagnostic; quoted text later in the answer
// and all other engines' content must survive unchanged.
export function kimiAnswer(value: string): string {
  return value.replace(/^(?:\s*Model request failed; retrying \(attempt \d+\) · in \d+(?:\.\d+)?s · TypeError · fetch failed(?:\r?\n+|$))+/, "").trimStart();
}

// ACP end_turn only confirms that the agent stopped. A turn with no visible
// answer must not pass acceptance. Preserve safe diagnostics but never embed
// raw provider stderr (potentially containing credentials or prompts).
function acpDiagnostic(stderr: string, code = "acp_empty_response"): string {
  const status = stderr.match(/\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]code)?|error(?:[_ ]code)?)[:=\s]+([45]\d{2})\b/i);
  const reason = stderr.match(/\b(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET)\b/);
  if (status) return code + ": http_" + status[1];
  return reason ? code + ": " + reason[1] : code;
}

export function runAcpStep(options: StepRunOptions & { engine: AcpStepEngineId | "cursor" | "grok" }, onEvent: (event: StepRunEvent) => void, deps: StepRunnerDeps = {}): StepRunHandle {
  const effectiveReadOnly = Boolean(options.readOnly || (options.scope !== undefined && options.scope.length === 0));
  const confine = options.direct && effectiveReadOnly && canConfineDirect(options.engine) && options.engine !== "openclaw";
  if (effectiveReadOnly && !deps.allowReadOnlyAcp && !confine) {
    return { done: Promise.resolve({ kind: "down", text: "acp_readonly_unconfined" }), stop: () => {} };
  }
  let cwd: string;
  try {
    cwd = validateStepWorkdir(options.cwd, {
      requireExists: !deps.spawnImpl,
      allowedScratchRoot: deps.allowedScratchRoot,
      scratchDir: options.scratchDir,
      allowedRoots: deps.allowedRoots,
    });
  }
  catch (err) { return { done: Promise.resolve({ kind: "error", text: err instanceof Error ? err.message : "workdir_invalid" }), stop: () => {} }; }
  const launch = prepareEngineLaunch(options.engine, deps);
  if (!launch.ok) return { done: Promise.resolve(launch.event), stop: () => {} };

  const acpArgs =
    options.engine === "pi"
      ? []
      : options.engine === "grok"
        ? ["agent", "stdio", "--no-leader", ...(options.model ? ["-m", options.model] : [])]
        : options.engine === "cursor"
          ? ["acp", ...(options.model ? ["--model", options.model] : [])]
          : ["acp"];
  const kimiHome = options.engine === "kimi" ? kimiDataDir(launch.env, cwd) : null;
  const dshHome = options.engine === "dsh" ? dshDataDir(launch.env, cwd) : null;
  const env = {
    ...launch.env,
    ...(kimiHome ? { KIMI_CODE_HOME: kimiHome } : {}),
    ...(dshHome ? { DSH_HOME: dshHome } : {}),
  };
  const piDirectory = options.engine === "pi" ? piSessionDirectory(env, cwd) : null;
  const isOpenCode = options.engine === "opencode";
  let sandbox: ReturnType<typeof directSandbox> | undefined;
  try {
    if (confine) sandbox = directSandbox(options.engine, cwd, env);
  } catch {
    return { done: Promise.resolve({ kind: "down", text: "direct_confinement_unavailable" }), stop() {} };
  }
  const spawn = () => sandbox
    ? spawnPortableChild(sandbox.bin, [...sandbox.args, launch.path, ...acpArgs], cwd, sandbox.env, deps)
    : spawnPortableChild(launch.path, acpArgs, cwd, env, deps);
  let launched: ReturnType<typeof spawn>;
  try { launched = spawn(); }
  catch (e) { sandbox?.dispose(); throw e; }
  const { child, detachedGroup } = launched;
  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  let stderr = "", streamedText = "", stopped = false, shuttingDown = false, directTool = false;
  let activeSessionId: string | null = null, usage: Usage | null = null, cancelInflight: Promise<unknown> = Promise.resolve();
  let journalSessionId: string | null = null;
  let forcedStop = false;
  let killTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let fallbackTimer: NodeJS.Timeout | undefined;
  let afterCancelTimer: NodeJS.Timeout | undefined;
  const clearAllTimers = () => {
    if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = undefined; }
    if (afterCancelTimer) { clearTimeout(afterCancelTimer); afterCancelTimer = undefined; }
  };
  const approvalLifetime = new AbortController();
  const pendingPermissions = new Set<(res: RequestPermissionResponse) => void>();
  const settlePending = () => { approvalLifetime.abort(); for (const finish of [...pendingPermissions]) finish(CANCELLED); };
  const childClosed = new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("close", () => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      resolve();
    });
    child.once("exit", () => {
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve();
      }, 30);
      graceTimer.unref?.();
    });
    child.once("error", () => resolve());
  });
  child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  child.once("close", settlePending); child.once("exit", settlePending); child.once("error", settlePending);

  const shutdownChild = () => {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = undefined; }
    if (afterCancelTimer) { clearTimeout(afterCancelTimer); afterCancelTimer = undefined; }
    if (shuttingDown) return;
    shuttingDown = true;
    const realWin = !deps.spawnImpl && process.platform === "win32";
    if (realWin) {
      terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
    } else {
      try { child.stdin?.end(); } catch { /* closed */ }
      terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
    }
    killTimer = setTimeout(() => {
      killTimer = undefined;
      forcedStop = true;
      try { child.stdin?.end(); } catch { /* closed */ }
      terminateChildTree(child, "SIGKILL", detachedGroup, realWin);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 500);
    killTimer.unref?.();
    if (Boolean(deps.spawnImpl)) {
      const clear = () => { if (killTimer) { clearTimeout(killTimer); killTimer = undefined; } };
      child.once("exit", clear); child.once("close", clear);
    }
  };

  const policy = deps.acpPermissionPolicy ?? defaultAcpPermissionPolicy;
  const toolHistory = new Map<string, AcpToolCallHistoryEntry>();
  const historyOverflow = { tainted: false };
  const wireApprovedSessions = new Set<string>();
  const wireMetaKey = `__nac_wf_${randomUUID()}`;
  let nextWireFrameId = 0;
  const wirePermByFrameId = new Map<
    number,
    { rawSid: string; rawToolCallId: string; hadMeta: boolean; origMeta: Record<string, unknown> | null | undefined; merged: Record<string, unknown> }
  >();
  const isValidJsonRpcId = (id: unknown): boolean =>
    id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let rawByteBuf: Buffer = Buffer.alloc(0);
  const stdoutTap = new PassThrough();
  (child.stdout as Readable).on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    rawByteBuf = rawByteBuf.length === 0 ? buf : Buffer.concat([rawByteBuf, buf]);
    let nlIdx: number;
    while ((nlIdx = rawByteBuf.indexOf(0x0a)) >= 0) {
      const lineBytes = rawByteBuf.subarray(0, nlIdx);
      rawByteBuf = rawByteBuf.subarray(nlIdx + 1);
      let decodedLine: string;
      try {
        decodedLine = utf8FatalDecoder.decode(lineBytes).trim();
      } catch {
        historyOverflow.tainted = true;
        continue;
      }
      if (!decodedLine) continue;
      try {
        const parsedLine = JSON.parse(decodedLine);
        if (!isPlainRecord(parsedLine)) {
          historyOverflow.tainted = true;
        }
      } catch {
        historyOverflow.tainted = true;
      }
    }
    stdoutTap.write(buf);
  });
  (child.stdout as Readable).once("end", () => {
    if (rawByteBuf.length > 0) {
      try {
        const tailLine = utf8FatalDecoder.decode(rawByteBuf).trim();
        if (tailLine) {
          const parsedTail = JSON.parse(tailLine);
          if (!isPlainRecord(parsedTail)) historyOverflow.tainted = true;
        }
      } catch {
        historyOverflow.tainted = true;
      }
    }
    stdoutTap.end();
  });
  (child.stdout as Readable).on("error", () => stdoutTap.destroy());
  stdoutTap.on("error", () => {});
  const rawStream = ndJsonStream(
    Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(stdoutTap) as ReadableStream<Uint8Array>,
  );
  const inspectedReadable = rawStream.readable.pipeThrough(
    new globalThis.TransformStream<AnyMessage, AnyMessage>({
      transform(rawMsg, controller) {
        if (!isPlainRecord(rawMsg)) {
          historyOverflow.tainted = true;
          controller.enqueue(rawMsg);
          return;
        }
        const rec = rawMsg as unknown as Record<string, unknown>;
        if (
          rec.jsonrpc === "2.0" &&
          !("method" in rec) &&
          "id" in rec &&
          isValidJsonRpcId(rec.id) &&
          Object.hasOwn(rec, "result") !== Object.hasOwn(rec, "error") &&
          isPlainRecord(rec.result) &&
          typeof rec.result.sessionId === "string" &&
          rec.result.sessionId.trim()
        ) {
          wireApprovedSessions.add(rec.result.sessionId);
        }
        if (rec.method === "session/update") {
          const p = rec.params;
          if (
            rec.jsonrpc !== "2.0" ||
            "id" in rec ||
            !isPlainRecord(p) ||
            typeof p.sessionId !== "string" ||
            !p.sessionId.trim() ||
            !isPlainRecord(p.update) ||
            typeof p.update.sessionUpdate !== "string"
          ) {
            historyOverflow.tainted = true;
          } else if (p.update.sessionUpdate === "tool_call" || p.update.sessionUpdate === "tool_call_update") {
            if (!wireApprovedSessions.has(p.sessionId)) {
              historyOverflow.tainted = true;
            } else {
              accumulateAcpToolCall(toolHistory, historyOverflow, p.sessionId, p.update);
            }
          }
          controller.enqueue(rawMsg);
          return;
        }
        if (rec.method === "session/request_permission") {
          const validJsonRpcReq =
            rec.jsonrpc === "2.0" &&
            "id" in rec &&
            isValidJsonRpcId(rec.id);
          if (!validJsonRpcReq || !isValidPermReqEnvelope(rec.params)) {
            historyOverflow.tainted = true;
            controller.enqueue(rawMsg);
            return;
          }
          const rawSid = rec.params.sessionId;
          const rawToolCallId = String(rec.params.toolCall.toolCallId ?? "");
          const hadMeta = Object.hasOwn(rec.params, "_meta");
          const rawOrigMeta = (rec.params as Record<string, unknown>)._meta;
          if (rawOrigMeta !== undefined && rawOrigMeta !== null && !isPlainRecord(rawOrigMeta)) {
            historyOverflow.tainted = true;
            controller.enqueue(rawMsg);
            return;
          }
          const merged = accumulateAcpToolCall(toolHistory, historyOverflow, rawSid, rec.params.toolCall);
          if (!wireApprovedSessions.has(rawSid)) {
            merged.__sessionMismatch = true;
          }
          const frameId = ++nextWireFrameId;
          wirePermByFrameId.set(frameId, {
            rawSid,
            rawToolCallId,
            hadMeta,
            origMeta: rawOrigMeta as Record<string, unknown> | null | undefined,
            merged,
          });
          const taggedMsg = {
            ...rec,
            params: {
              ...rec.params,
              _meta: {
                ...(isPlainRecord(rawOrigMeta) ? rawOrigMeta : {}),
                [wireMetaKey]: frameId,
              },
            },
          } as unknown as AnyMessage;
          controller.enqueue(taggedMsg);
          return;
        }
        controller.enqueue(rawMsg);
      },
    }),
  );
  const stream = { readable: inspectedReadable, writable: rawStream.writable };
  const rejectOrCancel = (params: RequestPermissionRequest): RequestPermissionResponse => {
    const opts = Array.isArray(params.options) ? params.options : [];
    const rej = opts.find(o => o?.kind === "reject_once") ?? opts.find(o => o?.kind === "reject_always");
    return rej ? { outcome: { outcome: "selected", optionId: rej.optionId } } : CANCELLED;
  };
  const connection = new ClientSideConnection(() => ({
    requestPermission(params) {
      if (stopped || options.direct) return CANCELLED;
      const frameId = isPlainRecord(params._meta) ? params._meta[wireMetaKey] : undefined;
      const wireFrame = typeof frameId === "number" ? wirePermByFrameId.get(frameId) : undefined;
      if (typeof frameId === "number") wirePermByFrameId.delete(frameId);
      const reqSessionId = String(params.sessionId ?? "");
      if (
        !activeSessionId ||
        !reqSessionId ||
        reqSessionId !== activeSessionId ||
        !wireFrame ||
        wireFrame.rawSid !== activeSessionId ||
        wireFrame.rawToolCallId !== String(params.toolCall?.toolCallId ?? "")
      ) {
        historyOverflow.tainted = true;
        return rejectOrCancel(params);
      }
      const baseParams = { ...params } as RequestPermissionRequest & { _meta?: Record<string, unknown> | null };
      if (wireFrame.hadMeta) {
        baseParams._meta = wireFrame.origMeta;
      } else {
        delete baseParams._meta;
      }
      const mergedParams: RequestPermissionRequest = {
        ...baseParams,
        toolCall: wireFrame.merged as RequestPermissionRequest["toolCall"],
      };
      return new Promise<RequestPermissionResponse>(resolve => {
        let settled = false;
        const finish = (res: RequestPermissionResponse) => { if (!settled) { settled = true; pendingPermissions.delete(finish); resolve(res); } };
        pendingPermissions.add(finish);
        const context = { engine: options.engine, cwd, readOnly: effectiveReadOnly, scope: options.scope, platform: deps.platform };
        const once = params.options.find(option => option.kind === "allow_once");
        const allowsOnce = (result: RequestPermissionResponse) =>
          once !== undefined && result.outcome.outcome === "selected" && result.outcome.optionId === once.optionId;
        void (async () => {
          const eligible = defaultAcpPermissionPolicy(mergedParams, context);
          if (!allowsOnce(eligible) || !allowsOnce(await policy(mergedParams, context))) return rejectOrCancel(params);
          if (allowsOnce(defaultAcpPermissionPolicy(mergedParams, { ...context, readOnly: true }))) return eligible;
          const call = mergedParams.toolCall;
          if (deps.managedByok && (call.kind === "execute" || call.kind === "fetch" ||
              hasExecOrNetInput(call.rawInput) || /\b(?:bash|shell|terminal|exec|mcp|webfetch)\b/i.test(call.title ?? ""))) {
            return rejectOrCancel(params);
          }
          return await approveTool(deps, approvalLifetime.signal, options.engine, cwd, call.title || call.kind || "ACP", call)
            ? eligible : rejectOrCancel(params);
        })().then(result => finish(stopped ? CANCELLED : result), () => finish(CANCELLED));
      });
    },
    sessionUpdate({ sessionId, update }) {
      const sid = String(sessionId ?? "");
      if (!activeSessionId || sid !== activeSessionId) return;
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        const chunk = update.content.text ?? "";
        if (options.engine === "pi" && piStatusText(chunk)) return;
        streamedText += chunk;
        if (chunk.trim()) onEvent({ kind: "text", text: shortText(deps.managedByok?.redact(streamedText) ?? streamedText) });
      } else if (update.sessionUpdate === "tool_call") {
        if (options.direct && update.kind !== "think") {
          directTool = true;
          settlePending();
          shutdownChild();
          return;
        }
        const summary = humanTool(update.title ?? update.kind, update.rawInput ?? update.locations?.[0]?.path);
        if (summary) onEvent({ kind: "tool", text: summary });
      }
    },
  }), stream);

  const flushWithin = (p: Promise<unknown>, ms = 40): Promise<void> =>
    Promise.race([p.then(() => undefined, () => undefined), new Promise<void>(r => { const t = setTimeout(r, ms); t.unref?.(); })]);

  const done = (async (): Promise<StepRunEvent> => {
    let outcome: StepRunResult;
    try {
      await connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "nexting-agent-control", version: "1" }, clientCapabilities: {} });
      const created = await connection.newSession({ cwd, mcpServers: [] });
      if (typeof created?.sessionId !== "string" || !created.sessionId.trim()) {
        throw new Error("acp_invalid_session");
      }
      activeSessionId = created.sessionId;
      const expectedModel = deps.managedByok?.expectedModel;
      if (expectedModel && !stopped) {
        const option = created.configOptions?.find(item => item.category === "model" && item.type === "select");
        const legacy = (created as { models?: { currentModelId?: string } }).models;
        if ((option?.currentValue ?? legacy?.currentModelId) !== expectedModel) {
          throw new Error("byok_model_unconfirmed");
        }
      }
      if ((kimiHome || piDirectory || isOpenCode || dshHome) && !stopped) {
        onEvent({ kind: "usage_started", nativeSessionId: activeSessionId });
        journalSessionId = activeSessionId;
      }
      if (stopped) {
        await flushWithin(connection.cancel({ sessionId: activeSessionId }), 40);
        outcome = { kind: "error", text: "cancelled" };
      } else {
        const res = await connection.prompt({ sessionId: activeSessionId, prompt: [{ type: "text", text: options.prompt }] });
        const u = (res as Record<string, any>).usage;
        const reported = reportedUsage(
          u?.inputTokens ?? u?.input_tokens, u?.outputTokens ?? u?.output_tokens,
          u?.cachedReadTokens ?? u?.cache_read_input_tokens, u?.cachedWriteTokens ?? u?.cache_creation_input_tokens,
        );
        usage = reported.usage;
        const receipt = usage ? reported : {};
        if (stopped || res.stopReason === "cancelled") {
          outcome = { kind: "error", text: "cancelled", ...receipt };
        } else if (res.stopReason !== "end_turn") {
          outcome = { kind: "error", text: res.stopReason === "refusal" ? "acp_refused" : "acp_" + res.stopReason, ...receipt };
        } else {
          const answer = options.engine === "kimi" ? kimiAnswer(streamedText) : streamedText;
          outcome = answer.trim()
            ? { kind: "done", text: answer, ...reported, costUsd: null }
            : { kind: "error", text: acpDiagnostic(stderr), ...receipt };

        }
      }
    } catch (error) {
      if (stopped) {
        outcome = { kind: "error", text: "cancelled" };
      } else {
        const data = error && typeof error === "object" && "data" in error ? JSON.stringify((error as { data?: unknown }).data) : "";
        const detail = [error instanceof Error ? error.message : String(error), data, stderr.trim()].filter(Boolean).join(" ");
        outcome = classifyStepFailure(detail);
        if (options.direct) outcome = { ...outcome, text: acpDiagnostic(detail, "acp_request_failed") };
      }
    }
    if (directTool) outcome = { kind: "error", text: "direct_tool_call", usage, usageIncomplete: true };
    settlePending();
    await flushWithin(cancelInflight, 40);
    if ((kimiHome || dshHome) && journalSessionId && !shuttingDown) {
      // The ACP prompt can settle before the journal tail is flushed. Let the CLI exit on EOF first.
      try { child.stdin?.end(); } catch { /* closed */ }
      await flushWithin(childClosed, JOURNAL_EXIT_GRACE_MS);
    }
    shutdownChild();
    await childClosed;
    try {
      await waitForProcessGroupExit(child, detachedGroup, !deps.spawnImpl && process.platform === "win32");
    } catch (err) {
      forcedStop = true;
      outcome = { kind: "error", text: err instanceof Error ? err.message : "process_group_linger" };
    }
    clearAllTimers();
    if (!journalSessionId) return outcome;
    if (stopped && outcome.kind === "done") outcome = { kind: "error", text: "cancelled" };

    // ACP may omit usage. The fresh native session preserves individual model receipts.
    let journal: { usage: Usage | null; incomplete: boolean; models?: readonly QuotaModel[] };
    if (kimiHome) journal = await readKimiJournalUsage(kimiHome, journalSessionId);
    else if (dshHome) journal = await readDshSessionUsage(dshHome, journalSessionId);
    else if (piDirectory) journal = await readPiJournalUsage(await piDirectory, cwd, journalSessionId);
    else journal = await readOpenCodeSessionUsage(env, cwd, journalSessionId);
    if (journal.models?.length) deps.observeQuotaModels?.(journal.models);
    const acpUsage = usage && Object.values(usage).some(count => count > 0) ? usage : null;
    const incomplete = forcedStop || journal.incomplete || (!kimiHome && outcome.kind !== "done");
    return {
      ...outcome,
      usage: journal.usage ?? acpUsage,
      nativeSessionId: journalSessionId,
      ...(incomplete ? { usageIncomplete: true } : {}),
    };
  })();

  return {
    done: sandbox ? done.finally(sandbox.dispose) : done,
    stop() {
      if (stopped) return;
      stopped = true; settlePending();
      if (activeSessionId) cancelInflight = connection.cancel({ sessionId: activeSessionId }).catch(() => {});
      if ((kimiHome || dshHome) && journalSessionId) {
        // Give the ACP turn time to finish cancellation and flush usage before the existing process-tree cleanup.
        fallbackTimer = setTimeout(shutdownChild, kimiHome ? KIMI_STOP_GRACE_MS : DSH_STOP_GRACE_MS);
        fallbackTimer.unref?.();
        return;
      }
      fallbackTimer = setTimeout(shutdownChild, 45);
      fallbackTimer.unref?.();
      void flushWithin(cancelInflight, 30).finally(() => {
        if (!shuttingDown) {
          afterCancelTimer = setTimeout(shutdownChild, 15);
          afterCancelTimer.unref?.();
        }
      });
    },
  };
}
