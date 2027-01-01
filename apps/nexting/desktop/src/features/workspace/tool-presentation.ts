import { desktopI18n, type PlainDesktopMessageKey } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import type { IconName } from "../../app/Icon";
import type { Observation } from "./live-status";
import type { PaperRow } from "./workspace-model";

/** Localized action labels stay separate from the target and execution state. */
function baseToolTitle(name: string, language: Language): string {

  switch (name.toLowerCase()) {
    case "read":
    case "read_file":
    case "file_read":
      return desktopI18n(language).t("workspace.tool.readFile");
    case "write":
    case "write_file":
    case "file_write":
      return desktopI18n(language).t("workspace.tool.writeFile");
    case "edit":
    case "edit_file":
    case "apply_patch":
      return desktopI18n(language).t("workspace.tool.editFile");
    case "grep":
    case "search_files":
      return desktopI18n(language).t("workspace.tool.searchFileContents");
    case "glob":
    case "list_files":
    case "list_directory":
    case "list_dir":
      return desktopI18n(language).t("workspace.tool.findFiles");
    case "bash":
    case "pwsh":
    case "shell":
    case "exec":
    case "exec_command":
      return desktopI18n(language).t("workspace.tool.runCommand");
    case "run_code":
    case "code":
      return desktopI18n(language).t("workspace.tool.runCode");
    case "web_search":
    case "search":
      return desktopI18n(language).t("workspace.tool.searchWeb");
    case "web_fetch":
    case "fetch":
      return desktopI18n(language).t("workspace.tool.readWebpage");
    case "computer_observe":
      return desktopI18n(language).t("workspace.tool.checkComputer");
    case "computer_list":
      return desktopI18n(language).t("workspace.tool.listMyComputers");
    case "computer_delegate":
      return desktopI18n(language).t("workspace.tool.delegateTask");
    case "computer_wait":
      return desktopI18n(language).t("computer-link.delegate.listening");
    case "computer_stop":
      return desktopI18n(language).t("text.computerLinkStopTask");
    default:
      return desktopI18n(language).t("workspace.tool.toolActivity");
  }
}

const SPECIAL_TITLES = new Map<string, PlainDesktopMessageKey>(Object.entries({
  "todo_write": "workspace.tool.title.todo_write",
  "todowrite": "workspace.tool.title.todo_write",
  "update_plan": "workspace.tool.title.update_plan",
  "plan": "workspace.tool.title.plan",
  "exit_plan_mode": "workspace.tool.title.exit_plan_mode",
  "load_tool": "workspace.tool.title.load_tool",
  "tool_search": "workspace.tool.title.tool_search",
  "load_skill": "workspace.tool.title.load_skill",
  "skill": "workspace.tool.title.load_skill",
  "schedule_create": "workspace.tool.title.schedule_create",
  "schedule_list": "workspace.tool.title.schedule_list",
  "schedule_delete": "workspace.tool.title.schedule_delete",
  "agent_wait": "computer-link.delegate.listening",
  "agent_listen": "workspace.tool.title.agent_listen",
  "agent_status": "workspace.tool.title.agent_status",
  "agent_send": "workspace.tool.title.agent_send",
  "mac_agent_dispatch": "workspace.tool.title.agent_send",
  "mac_agent_run": "workspace.tool.title.agent_send",
  "agent_dispatch": "workspace.tool.title.agent_send",
  "apps_search": "workspace.tool.title.apps_search",
  "apps_connect": "workspace.tool.title.apps_connect",
  "apps_call": "workspace.tool.title.apps_call",
  "read_image": "workspace.tool.title.read_image",
  "generate_image": "workspace.tool.title.generate_image",
  "ask_user_question": "workspace.tool.title.ask_user_question",
  "job_list": "workspace.tool.title.job_list",
  "job_output": "workspace.tool.title.job_output",
  "job_kill": "workspace.tool.title.job_kill",
  "subagent": "workspace.tool.title.subagent",
  "subagent_fork": "workspace.tool.title.subagent_fork",
  "list_agents": "workspace.tool.title.list_agents",
  "send_message": "workspace.tool.title.send_message",
  "interrupt_agent": "workspace.tool.title.interrupt_agent",
  "create_goal": "workspace.tool.title.create_goal",
  "get_goal": "workspace.tool.title.get_goal",
  "update_goal": "workspace.tool.title.update_goal",
  "workflow": "workspace.tool.title.workflow",
  "ralph": "workspace.tool.title.ralph",
  "present": "workspace.tool.title.present",
  "compact": "workspace.tool.title.compact",
  "computer_observe": "workspace.tool.checkComputer",
  "computer_list": "workspace.tool.listMyComputers",
  "computer_exec": "workspace.tool.title.computer_exec",
  "computer_files": "workspace.tool.title.computer_files",
  "computer_read": "workspace.tool.title.computer_read",
  "computer_write": "workspace.tool.title.computer_write",
  "computer_copy": "workspace.tool.title.computer_copy",
  "computer_output": "workspace.tool.title.computer_output",
  "computer_cancel": "workspace.tool.title.computer_cancel",
  "computer_delegate": "workspace.tool.delegateTask",
  "computer_wait": "computer-link.delegate.listening",
  "computer_stop": "text.computerLinkStopTask",
  "computer_screen_begin": "workspace.tool.title.computer_screen_begin",
  "computer_screen_capture": "workspace.tool.title.computer_screen_capture",
  "computer_screen_act": "workspace.tool.title.computer_screen_act",
  "computer_screen_end": "workspace.tool.title.computer_screen_end",
  "computer_use_begin": "workspace.tool.title.computer_use_begin",
  "computer_use_list_targets": "workspace.tool.title.computer_use_list_targets",
  "computer_use_capture": "workspace.tool.title.computer_use_capture",
  "computer_use_act": "workspace.tool.title.computer_use_act",
  "computer_use_end": "workspace.tool.title.computer_use_end",
  "computer_surface_list": "workspace.tool.title.computer_surface_list",
  "computer_surface_open": "workspace.tool.title.computer_surface_open",
  "computer_surface_observe": "workspace.tool.title.computer_surface_observe",
  "computer_surface_act": "workspace.tool.title.computer_surface_act",
  "computer_surface_close": "workspace.tool.title.computer_surface_close",
}));
const LISTING = new Set([
  "glob",
  "list_dir",
  "list_files",
  "list_directory",
  "listfiles",
]);
const COMMAND = new Set([
  "bash",
  "pwsh",
  "shell",
  "exec",
  "exec_command",
  "run_code",
  "code",
]);
const READ_FAMILY = new Set([
  "read",
  "read_file",
  "file_read",
  ...LISTING,
  "grep",
  "search_files",
]);
const NO_FAMILY = new Set([
  "todo_write",
  "todowrite",
  "update_plan",
  "write",
  "write_file",
  "file_write",
  "edit",
  "edit_file",
  "apply_patch",
  "read_image",
  "generate_image",
  "ask_user",
  "ask_user_question",
  "exit_plan_mode",
  "skill",
  "schedule_create",
  "schedule_list",
  "schedule_delete",
  "job_list",
  "job_output",
  "job_kill",
  "subagent",
  "subagent_fork",
  "list_agents",
  "send_message",
  "interrupt_agent",
  "create_goal",
  "get_goal",
  "update_goal",
  "workflow",
  "ralph",
  "present",
  "agent_wait",
  "agent_listen",
  "computer_observe",
  "computer_list",
  "computer_delegate",
  "computer_wait",
  "computer_stop",
  "computer_screen_begin",
  "computer_screen_capture",
  "computer_screen_act",
  "computer_screen_end",
  "computer_surface_list",
  "computer_surface_open",
  "computer_surface_observe",
  "computer_surface_act",
  "computer_surface_close",
]);
const ENGINE_NAMES: Readonly<Record<string, string>> = {
  cc: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  cursor: "Cursor",
  opencode: "OpenCode",
  kimi: "Kimi Code",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
  pi: "Pi",
};
export const COLLAPSED_SUMMARY_LIMIT = 96;
export const DSH_KERNEL_FAILED = "dsh_kernel_failed";
export type ActivityFamily = "read_files" | "browsed_web" | "ran_commands" | "loaded_tool";
export type ToolRowInput = {
  name: string;
  groupedNames: string[];
  count: number;
  failed: number;
  parameters: string;
  result: string;
  error: string;
};

export function canonicalToolName(name: string): string {
  return name.trim().toLowerCase().replace(/-/g, "_");
}
export function toolTitle(name: string, language: Language): string {
  const special = SPECIAL_TITLES.get(canonicalToolName(name));
  if (special) return desktopI18n(language).t(special);
  const title = baseToolTitle(canonicalToolName(name), language);
  return name && title === baseToolTitle("", language) ? name : title;
}
export function toolGroupTitle(
  name: string,
  count: number,
  failed: number,
  language: Language,
): string {
  const base = toolTitle(name, language);
  if (count <= 1) return base;
  if (failed > 0)
    return desktopI18n(language).t("workspace.tool.failed", { base, count, failed });
  return desktopI18n(language).t("workspace.tool.groupCount", { base, count });
}
export const isListingTool = (name: string) =>
  LISTING.has(canonicalToolName(name));
export const isCommandTool = (name: string) =>
  COMMAND.has(canonicalToolName(name));
export const isTodoTool = (name: string) =>
  ["todo_write", "todowrite", "update_plan"].includes(canonicalToolName(name));
export function activityFamily(name: string): ActivityFamily | null {
  const canonical = canonicalToolName(name);
  if (["web_search", "search", "web_fetch", "fetch"].includes(canonical)) return "browsed_web";
  if (READ_FAMILY.has(canonical)) return "read_files";
  if (COMMAND.has(canonical)) return "ran_commands";
  if (NO_FAMILY.has(canonical) || !name.trim()) return null;
  return "loaded_tool";
}
export function oneLine(text: string, limit = COLLAPSED_SUMMARY_LIMIT): string {
  const collapsed = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
  const characters = Array.from(collapsed);
  return characters.length > limit
    ? characters.slice(0, Math.max(1, limit - 1)).join("") + "…"
    : collapsed;
}
function isPathLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.includes("://")) return false;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  )
    return true;
  return (
    trimmed.includes("/") && !trimmed.includes(" ") && trimmed.length < 400
  );
}
export function isFilePathListing(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 8) return false;
  return lines.filter(isPathLine).length * 5 >= lines.length * 4;
}
export function jsonObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
/** Pinned DSH bash reports process failures as terminal markers with isError=false. */
export function bashProcessFailure(name: string, output: string): { kind: "exit" | "signal" | "timeout"; value: string } | null {
  if (canonicalToolName(name) !== "bash") return null;
  const last = output.trimEnd().split(/\r?\n/).at(-1) ?? "";
  const exit = /^\[exit code: (-?\d+)\]$/.exec(last);
  if (exit && Number(exit[1]) !== 0) return { kind: "exit", value: exit[1] };
  const signal = /^\[killed by signal: ([A-Za-z0-9_]+)\]$/.exec(last);
  if (signal) return { kind: "signal", value: signal[1] };
  const timeout = /^\[timed out after (\d+)ms\]$/.exec(last);
  return timeout ? { kind: "timeout", value: timeout[1] } : null;
}
/** Interpret only known native tool receipt formats, never arbitrary file content. */
export function toolReceiptFailed(name: string, output: string): boolean {
  if (bashProcessFailure(name, output)) return true;
  if (!/^(?:computer_|apps_|agent_)/.test(canonicalToolName(name))) return false;
  return jsonObject(output)?.ok === false;
}
function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.length > 0) ?? text;
}
export function commandFromParameters(parameters: string): string {
  const command = jsonObject(parameters)?.command;
  return typeof command === "string" && command
    ? command
    : firstLine(parameters);
}
/** Native DSH returns these user decisions as errors; keep their wire receipts intact. */
export function toolUserDecision(name: string, error: string | undefined): "needsRevision" | "interrupted" | null {
  const tool = canonicalToolName(name);
  const message = error?.trim().replace(/^Error: /, "");
  if (tool === "exit_plan_mode" && message === "The user chose to keep planning; revise the plan and present it again.")
    return "needsRevision";
  if (["exit_plan_mode", "ask_user_question"].includes(tool) && message === "ask_user_question was aborted before the user answered")
    return "interrupted";
  return null;
}

export function displayToolError(
  name: string,
  error: string | undefined,
  language: Language,
): string | null {
  if (!error || !error.trim()) return null;
  if (toolUserDecision(name, error)) return null;
  const processFailure = bashProcessFailure(name, error);
  if (processFailure?.kind === "exit")
    return desktopI18n(language).t("workspace.tool.commandFailedExitCode", { value: processFailure.value });
  if (processFailure?.kind === "signal")
    return desktopI18n(language).t("workspace.tool.commandTerminatedSignal", { value: processFailure.value });
  if (processFailure?.kind === "timeout")
    return desktopI18n(language).t("workspace.tool.commandTimedOutAfterMs", { value: processFailure.value });
  if (canonicalToolName(name).startsWith("computer_use_") && jsonObject(error)?.error === "full_access_required")
    return desktopI18n(language).t("workspace.tool.conversationLacksPermission");
  if (/^(?:Error: )?the user rejected escalating this operation to "(?:workspace-write|full-access)"$/.test(error.trim()))
    return desktopI18n(language).t("workspace.tool.youDeclinedPermissionRequest");
  if (error.includes("file access denied under read-only mode"))
    return desktopI18n(language).t("workspace.tool.conversationReadOnly");
  if (error.includes("FS_SANDBOX_DENIED") || error.includes("file access denied under workspace-write mode")) {
    return desktopI18n(language).t("workspace.tool.accessPathNotAllowed");
  }
  if (error.includes("FS_NOT_FOUND"))
    return desktopI18n(language).t("workspace.tool.fileNotFound");
  if (error.includes("does not declare image input"))
    return desktopI18n(language).t("workspace.tool.imageReadFailed");
  if (error.includes("WEB_PROVIDER_CREDENTIAL_MISSING"))
    return desktopI18n(language).t("workspace.tool.webSearchUnavailable");
  const timedOut =
    /timed out after/i.test(error) || error.includes("TOOL_TIMEOUT");
  if (!timedOut) return error;
  if (isListingTool(name))
    return desktopI18n(language).t("workspace.tool.fileSearchTimedOutWorkspace");
  return desktopI18n(language).t("workspace.tool.toolTimedOut");
}
function toolSummary(name: string, parameters: string): string {
  const keys: Readonly<Record<string, string[]>> = {
    bash: ["description", "command"],
    pwsh: ["description", "command"],
    read: ["path", "file_path", "url"],
    read_image: ["path", "file_path", "url"],
    web_fetch: ["path", "file_path", "url"],
    grep: ["query", "pattern", "url"],
    glob: ["query", "pattern", "url"],
    web_search: ["query", "pattern", "url"],
    write: ["path", "file_path"],
    edit: ["path", "file_path"],
    run_code: ["description"],
  };
  const object = jsonObject(parameters);
  if (object) {
    if (canonicalToolName(name) === "workflow") {
      const meta = object.meta;
      return meta && typeof meta === "object" && "name" in meta && typeof meta.name === "string" ? firstLine(meta.name) : "";
    }
    if (canonicalToolName(name) === "ralph") return typeof object.objective === "string" ? firstLine(object.objective) : "";
    const queries = object.queries;
    if (
      (name === "web_search" || name === "grep") &&
      Array.isArray(queries) &&
      queries.length
    )
      return queries.map((q) => firstLine(String(q))).join(", ");
    const preferred = isCommandTool(name)
      ? ["description", "command", "cmd"]
      : (keys[canonicalToolName(name)] ?? [
          "description",
          "path",
          "file_path",
          "query",
          "url",
        ]);
    for (const key of preferred) {
      const value = object[key];
      if (typeof value === "string" && value) return firstLine(value);
    }
    return "";
  }
  // Raw or incomplete JSON belongs in details, never in the collapsed header.
  return /^[{[]/.test(parameters.trim()) ? "" : firstLine(parameters);
}
function listingPaths(result: string): string[] {
  const trimmed = result.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    )
      return (parsed as string[]).map((item) => item.trim()).filter(Boolean);
  } catch {
    /* not a JSON listing */
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.toLowerCase().startsWith("found "));
  // Listing tools can mix bare names and nested/Unicode paths. The heuristic
  // used for detecting assistant dumps would silently drop the bare names.
  return lines;
}
function searchHitSummary(
  name: string,
  result: string,
  language: Language,
): string {
  if (canonicalToolName(name) === "grep") {
    const headline = result
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (headline && headline.toLowerCase().startsWith("found "))
      return oneLine(headline);
  }
  const paths = listingPaths(result);
  if (!paths.length) return desktopI18n(language).t("workspace.tool.noMatches");
  if (paths.length === 1) return paths[0].split("/").pop() ?? paths[0];
  return desktopI18n(language).t("native.fileTransferFilesOther", { count: paths.length });
}
function toolCollapsedSummary(
  name: string,
  parameters: string,
  result: string,
  error: string,
  language: Language,
): string {
  const visible = displayToolError(name, error, language);
  if (visible) return oneLine(visible);
  if (
    result.trim() &&
    (isListingTool(name) || canonicalToolName(name) === "grep")
  )
    return searchHitSummary(name, result, language);
  if (isCommandTool(name)) {
    const command = commandFromParameters(parameters);
    return command
      ? oneLine(command)
      : desktopI18n(language).t("workspace.tool.ranCommand");
  }
  return oneLine(toolSummary(name, parameters));
}
function names(input: ToolRowInput): string[] {
  const grouped = input.groupedNames.map((name) => name.trim()).filter(Boolean);
  if (grouped.length) return grouped;
  return input.name.trim() ? [input.name.trim()] : [];
}
function families(list: string[]): ActivityFamily[] {
  const out: ActivityFamily[] = [];
  for (const family of list.map(activityFamily))
    if (family && !out.includes(family)) out.push(family);
  return out;
}
function exploringSentence(
  present: ActivityFamily[],
  language: Language,
): string {
  const parts: string[] = [];
  if (present.includes("loaded_tool"))
    parts.push(desktopI18n(language).t("workspace.tool.useTools"));
  if (present.includes("read_files"))
    parts.push(desktopI18n(language).t("workspace.tool.readFiles"));
  if (present.includes("browsed_web"))
    parts.push(desktopI18n(language).t("workspace.tool.browseWeb"));
  if (present.includes("ran_commands"))
    parts.push(desktopI18n(language).t("workspace.tool.runCommands"));
  return parts.join(" · ");
}
export function toolRowTitle(input: ToolRowInput, language: Language): string {
  const list = names(input);
  if (new Set(list.map(canonicalToolName)).size > 1)
    return desktopI18n(language).t("workspace.tool.activityCount", { count: input.count });
  return toolGroupTitle(
    list[0] ?? input.name,
    input.count,
    input.failed,
    language,
  );
}

function summarizeToolRow(
  input: ToolRowInput,
  language: Language,
  displayState?: string,
): string {
  const decision = toolUserDecision(input.name, input.error);
  if (decision === "needsRevision")
    return desktopI18n(language).t("workspace.tool.youChoseKeepPlanning");
  if (decision === "interrupted") return "";
  const visibleError = displayToolError(input.name, input.error, language);
  if (visibleError) return oneLine(visibleError);
  const canonical = canonicalToolName(input.name);
  if (canonical === "agent_wait" || canonical === "agent_listen")
    return (
      ENGINE_NAMES[String(jsonObject(input.parameters)?.engine ?? "")] ?? ""
    );
  if (canonical === "computer_observe" || canonical === "computer_delegate")
    return String(jsonObject(input.parameters)?.computer ?? "");
  if (canonical === "computer_wait" || canonical === "computer_stop") return "";
  if (canonical === "computer_screen_begin" || canonical === "computer_surface_open") {
    const args = jsonObject(input.parameters);
    const reason = typeof args?.reason === "string" ? oneLine(args.reason) : "";
    const computer = typeof args?.computer === "string" ? args.computer : "";
    return [
      reason,
      computer ? desktopI18n(language).t("workspace.tool.onComputer", { computer }) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (canonical.startsWith("computer_screen_") || canonical.startsWith("computer_surface_")) return "";
  if (canonical === "job_output" || canonical === "job_kill") {
    const id = jsonObject(input.parameters)?.job_id;
    return typeof id === "string" ? oneLine(id) : "";
  }
  if (canonical === "skill") {
    const name = jsonObject(input.parameters)?.name;
    return typeof name === "string" ? oneLine(name) : "";
  }
  if (canonical === "create_goal") {
    const objective = jsonObject(input.parameters)?.objective;
    return typeof objective === "string" ? oneLine(objective) : "";
  }
  const list = names(input);
  if (new Set(list.map(canonicalToolName)).size > 1)
    return exploringSentence(families(list), language);
  if (list.length > 1) return "";
  if (canonical === "present") {
    const files = jsonObject(input.parameters)?.files;
    if (!Array.isArray(files)) return "";
    const paths = files.flatMap((file: unknown) => {
      if (!file || typeof file !== "object" || !("path" in file)) return [];
      return typeof file.path === "string" && file.path.trim()
        ? [file.path.trim().split(/[\\/]/).pop() ?? file.path.trim()]
        : [];
    });
    return oneLine(paths.join(desktopI18n(language).t("common.listSeparator")));
  }
  if (["read", "read_file", "file_read", "read_image", "write", "write_file", "file_write", "edit", "edit_file"].includes(canonical)) {
    const args = jsonObject(input.parameters);
    const path = args?.file_path ?? args?.path;
    if (typeof path === "string" && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path))
      return oneLine(path.split(/[\\/]/).filter(Boolean).pop() ?? path);
  }
  if (isTodoTool(canonical)) {
    const args = jsonObject(input.parameters);
    const tasks = args?.todos ?? args?.plan;
    if (!Array.isArray(tasks)) return "";
    const done = tasks.filter(
      (task: unknown) =>
        task &&
        typeof task === "object" &&
        "status" in task &&
        task.status === "completed",
    ).length;
    const key = displayState === "completed" ? "workspace.tool.todoProgress" : "workspace.tool.completed";
    return desktopI18n(language).t(key, { done, count: tasks.length });
  }
  const name = list[0] ?? input.name;
  // The row title already identifies a command, even if only groupedNames recorded it.
  const commandName = displayState === undefined ? input.name : name;
  if (isCommandTool(commandName))
    return oneLine(toolSummary(commandName, input.parameters));
  return oneLine(
    toolCollapsedSummary(
      name,
      input.parameters,
      input.result,
      input.error,
      language,
    ),
  );
}

function normalizeToolLabel(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Keep raw commands and output inside the disclosure. Use Codex's public action
 * categories when supplied, never guess a verb from a shell command. */
export function codexActivity(row: PaperRow, input: ToolRowInput, title: string, language: Language, state: string | undefined = row.toolStatus) {
  const calls = row.toolCalls ?? [row];
  const { t } = desktopI18n(language);
  if (row.name === "request_user_input_async")
    return { icon: "chat" as const, label: t("workspace.tool.title.ask_user_question") };
  if (row.headline && state === "completed") return { icon: toolIcon(input), label: oneLine(row.headline) };
  // The same executor also hosts MCP calls. Its presence alone is never
  // evidence of shell work, including while awaiting the first receipt.
  if (calls.some(call => call.codexExecution?.kind === "wrapper") &&
      calls.every(call => call.codexExecution?.kind === "wrapper" || call.name === "mcp_tool")) {
    return { icon: "tool" as const, label: t("workspace.tool.useTools") };
  }
  const count = calls.filter(call => call.codexExecution?.kind === "command").length;
  if (count && (state === "completed" || state === "running")) {
    const label = state === "running"
      ? count === 1 ? t("workspace.tool.runningOne") : t("workspace.tool.runningMany", { count })
      : count === 1 ? t("workspace.tool.ranOne") : t("workspace.tool.ranMany", { count });
    const others = calls.filter(call => !call.codexExecution).flatMap(rowNames);
    if (!others.length) return { icon: "terminal" as const, label };
    const rest = exploringSentence(families(others).filter(family => family !== "ran_commands"), language);
    return { icon: "tool" as const, label: [rest, label].filter(Boolean).join(" · ") };
  }
  const action = calls[0]?.commandAction;
  if (action && calls.every(call => call.commandAction === action)) {
    const name = { read: "read", listFiles: "list_files", search: "grep" }[action];
    return { icon: toolIcon({ ...input, name, groupedNames: [] }),
      label: toolGroupTitle(name, input.count, input.failed, language) };
  }
  const icon = toolIcon(input);
  const list = names(input);
  if (new Set(list.map(canonicalToolName)).size > 1)
    return { icon, label: exploringSentence(families(list), language) || title };
  if (input.count === 1) {
    const args = jsonObject(input.parameters);
    const label = isCommandTool(input.name) ? args?.description : args?.title;
    if (typeof label === "string" && label.trim()) return { icon, label: oneLine(label) };
  }
  if (["tool", "mcp_tool", "codex_activity"].includes(input.name))
    return { icon, label: desktopI18n(language).t("workspace.tool.useTools") };
  return { icon, label: title };
}

export function toolRowPresentation(input: ToolRowInput, state: string, language: Language) {
  const title = toolRowTitle(input, language);
  const status = toolStateLabel(state, language);
  const summary = summarizeToolRow(input, language, state);
  const normalized = normalizeToolLabel(summary);
  const duplicate = normalized === normalizeToolLabel(title) || normalized === normalizeToolLabel(status);
  return { title, status, summary: duplicate ? "" : summary };
}

export function toolInput(name: string, parameters: string): string | null {
  const raw = parameters.trim();
  if (!raw || raw === "{}") return null;
  const object = jsonObject(raw);
  if (!object) return raw;
  if (
    (name === "bash" || name === "pwsh") &&
    typeof object.command === "string" &&
    object.command
  )
    return object.command;
  return JSON.stringify(sortKeys(object), null, 2);
}
/** Codex details show the script, command or arguments the Agent used, never
 * the identity metadata Nexting stores beside them. */
export function toolDetailInput(row: PaperRow): string | null {
  const object = jsonObject((row.parameters ?? "").trim());
  if (!object) return toolInput(row.name ?? "", row.parameters ?? "");
  const { __codex: _, ...input } = object;
  if (row.codexExecution?.kind === "command") {
    const command = input.command ?? input.cmd;
    if (typeof command === "string") return command || null;
  }
  const args = row.name === "mcp_tool" && input.arguments && typeof input.arguments === "object" ? input.arguments : input;
  const text = Object.keys(args).length === 1 && "input" in args ? args.input : undefined;
  return typeof text === "string" ? text || null : toolInput(row.name ?? "", JSON.stringify(args));
}
/** `.prettyPrinted, .sortedKeys` at every depth. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, sortKeys(object[key])]),
    );
  }
  return value;
}
export function isInfrastructureDump(text: string): boolean {
  return /ERR_DLOPEN_FAILED|koffi\.node|pty\.node|plugin tree failed|different Team IDs|Error: dsh:/i.test(
    text,
  );
}
function rowNames(row: PaperRow): string[] {
  if (row.groupedNames?.length) return row.groupedNames;
  return row.name ? [row.name] : [];
}
function shouldCollapse(left: PaperRow, right: PaperRow): boolean {
  if ([left.name, right.name].some(name => ["workflow", "ralph"].includes(canonicalToolName(name ?? "")))) return false;
  if (left.activityKind === "command" || right.activityKind === "command") return false;
  // File actions belong to the native call ID; grouping must not lose that owner.
  if (left.files?.length || right.files?.length || left.appAuthorization || right.appAuthorization) return false;
  if (left.name === right.name) return true;
  return (
    activityFamily(left.name ?? "") !== null &&
    activityFamily(right.name ?? "") !== null
  );
}
// A command receipt can land just after the next commentary. Move it back
// only when a preceding executor in that block covers its start. Never cross
// a user message, question, failed tool, unknown tool or missing page boundary.
function codexOrder(rows: PaperRow[]) {
  const ordered: PaperRow[] = [];
  let executorAt: number | undefined;
  let boundary: { index: number; from: number; until: number } | undefined;
  for (const row of rows) {
    if (row.role === "tool" && row.codexExecution &&
        (failedCommand(row) || (row.toolStatus === "completed" && !failedCall(row)))) {
      if (row.codexExecution.kind === "wrapper") executorAt ??= row.at;
      else {
        const start = row.codexExecution.startedAt;
        if (boundary && start !== undefined && start >= boundary.from && start < boundary.until &&
            row.at !== undefined && row.at >= boundary.until) {
          ordered.splice(boundary.index++, 0, row);
          continue;
        }
      }
    } else {
      boundary = row.role === "assistant" && !row.failed && row.at !== undefined && executorAt !== undefined
        ? { index: ordered.length, from: executorAt, until: row.at } : undefined;
      executorAt = undefined;
    }
    ordered.push(row);
  }
  return ordered;
}

const failedCall = (row: PaperRow) => !!row.failed || !!row.error || row.toolStatus === "failed";
// A nonzero exit is a command's answer, such as grep finding nothing. Codex
// keeps it in the details and never marks the surrounding work as failed.
const failedCommand = (row: PaperRow) => failedCall(row) && row.codexExecution?.kind === "command" && !row.appOperation;

export function codexDisplayState(row: PaperRow, active: boolean, observation: Observation): string {
  return toolDisplayState(failedCommand(row)
    ? { ...row, failed: false, error: undefined, toolStatus: "completed" } : row, active, observation);
}
// Only combine adjacent, completed calls from the same native presentation.
// Keep the first row's anchor and every original call for the disclosure.
export function terminalHistoryRows(rows: PaperRow[], terminal: "cursor" | "grok"): PaperRow[] {
  const eligible = (row: PaperRow) =>
    row.role === "tool" && row.toolStatus === "completed" && !row.failed && !row.error && !row.toolCalls &&
    (terminal === "grok" ? row.commandAction === "read" : /^(glob|grep)$/i.test(row.name ?? ""));
  const out: PaperRow[] = [];
  for (let i = 0; i < rows.length;) {
    const first = rows[i++];
    const start = i - 1;
    if (eligible(first)) while (i < rows.length && eligible(rows[i])) i++;
    out.push(i - start === 1 ? first : {
      id: first.id, role: "tool", text: "", name: first.name,
      count: i - start, toolCalls: rows.slice(start, i), toolStatus: "completed",
    });
  }
  return out;
}

export function collapseAdjacentTools(
  source: PaperRow[], codexGui = false, { nextConversation = false } = {},
): PaperRow[] {
  const rows = codexGui ? codexOrder(source) : source;
  const out: PaperRow[] = [];
  let index = 0;
  while (index < rows.length) {
    const first = rows[index];
    if (first.role !== "tool") {
      const work = out.at(-1);
      if (codexGui && first.headline && work?.role === "tool" && work.name !== "request_user_input_async" && !failedCall(work))
        out[out.length - 1] = { ...work, headline: first.headline };
      else out.push(first);
      index += 1;
      continue;
    }
    let end = index + 1;
    const failure = (row: PaperRow) => failedCall(row) && !(codexGui && failedCommand(row));
    while (end < rows.length) {
      const next = rows[end];
      if (next.role !== "tool" || !shouldCollapse(first, next)) break;
      if (nextConversation && (first.assistantFileList || next.assistantFileList || isTodoTool(first.name ?? ""))) break;
      if (codexGui && (first.name === "request_user_input_async" || next.name === "request_user_input_async")) break;
      if (failure(first) || failure(next)) break;
      end++;
    }
    const group = rows.slice(index, end);
    if (group.length === 1) out.push(first);
    else {
      out.push({
        id: `group-${first.id}`,
        role: "tool",
        text: group[group.length - 1].text,
        name: first.name,
        parameters: group
          .map((row) => row.parameters)
          .filter(Boolean)
          .join("\n"),
        result: group
          .map((row) => row.result)
          .filter(Boolean)
          .join("\n"),
        failed: false,
        failedCount: 0,
        count: group.reduce((sum, row) => sum + Math.max(1, row.count ?? 1), 0),
        groupedNames: group.flatMap(rowNames),
        toolCalls: group.flatMap((row) => row.toolCalls ?? [row]),
        toolStatus: group.some((r) => r.toolStatus === "running")
          ? "running"
          : group.every((r) => r.toolStatus === "completed" || failedCommand(r))
            ? "completed"
            : group.some((r) => r.toolStatus === "interrupted")
              ? "interrupted"
              : "unknown",
        attachmentIds: group.flatMap((row) => row.attachmentIds ?? []),
      });
    }
    index = end;
  }
  return out;
}

/** Tool identity stays visible even while its independent status indicator animates. */
export function toolIcon(input: ToolRowInput): IconName {
  const list = names(input);
  if (new Set(list.map(canonicalToolName)).size > 1) return "tool";
  const name = canonicalToolName(input.name);
  if (isCommandTool(name)) return "terminal";
  if (isTodoTool(name))
    return "checklist";
  if (["read_image", "generate_image"].includes(name)) return "photo";
  if (["ask_user_question", "exit_plan_mode"].includes(name)) return "chat";
  if (["skill", "load_skill"].includes(name)) return "file";
  if (["schedule_create", "schedule_list", "schedule_delete"].includes(name)) return "clock";
  if (["job_list", "job_output", "job_kill"].includes(name)) return "terminal";
  if (["subagent", "subagent_fork", "list_agents", "send_message", "interrupt_agent"].includes(name)) return "agents";
  if (["create_goal", "get_goal", "update_goal"].includes(name)) return "checklist";
  if (name === "workflow") return "agents";
  if (name === "ralph") return "checklist";
  if (["web_search", "web_fetch", "search", "fetch"].includes(name))
    return "globe";
  if (isListingTool(name) || ["grep", "search_files"].includes(name))
    return "search";
  if (["read", "read_file", "file_read", "present"].includes(name))
    return "file";
  if (
    [
      "write",
      "write_file",
      "file_write",
      "edit",
      "edit_file",
      "apply_patch",
    ].includes(name)
  )
    return "pencil";
  if (name.startsWith("computer_")) return "devices";
  return "tool";
}

export function toolDisplayState(
  row: PaperRow,
  active: boolean,
  observation: Observation,
  runningCommandIds: readonly string[] = [],
): string {
  if (row.toolStatus === "interrupted") return "interrupted";
  const decision = toolUserDecision(row.name ?? "", row.error);
  if (decision) return decision;
  if (row.failed || row.error || row.toolStatus === "failed") return "failed";
  if (row.toolStatus === "completed") return "completed";
  if (row.toolStatus === "running") {
    if (observation !== "connected") return observation;
    if (row.activityKind === "command")
      return runningCommandIds.includes(row.id.replace(/^command-/, "")) ? "running" : "unknown";
    if (active) return "running";
  }
  return "unknown";
}

export function toolStateLabel(state: string, language: Language): string {
  const labels: Partial<Record<string, PlainDesktopMessageKey>> = {
    "running": "workspace.tool.state.running",
    "completed": "text.nextingAgentTaskSucceeded",
    "failed": "diagnostics.check-error",
    "interrupted": "network.opsStopped",
    "needsRevision": "workspace.tool.state.needsRevision",
    "reconnecting": "workspace.tool.state.reconnecting",
    "offline": "workspace.tool.state.offline",
  };
  const key = Object.hasOwn(labels, state) ? labels[state] : undefined;
  return desktopI18n(language).t(key ?? "workspace.tool.state.unconfirmed");
}
