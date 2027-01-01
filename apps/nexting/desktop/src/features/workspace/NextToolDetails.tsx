import { useState, type ReactNode } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { nextFileCounts, nextFileDetail, nextListingCount, nextTodoItems } from "./next-tool-data";
import TodoChecklist from "./TodoChecklist";
import {
  canonicalToolName, displayToolError, isCommandTool, isListingTool, isTodoTool, jsonObject, oneLine,
  toolRowPresentation, toolStateLabel, toolTitle, type ToolRowInput,
} from "./tool-presentation";
import type { PaperRow } from "./workspace-model";

function shortError(row: PaperRow, language: Language) {
  const reason = displayToolError(row.name ?? "", row.error, language);
  if (!reason || /^\s*[{[]/.test(reason)) return "";
  return oneLine(reason.split("\n")[0]);
}

// A receipt confirms the write. Only its own snapshot describes the work.
export function nextToolPresentation(row: PaperRow, input: ToolRowInput, state: string, language: Language) {
  const i18n = desktopI18n(language);
  const status = toolStateLabel(state, language);
  const error = state === "failed" ? shortError(row, language) : "";
  if (row.assistantFileList) {
    const count = nextListingCount(row);
    const title = count == null ? i18n.t("workspace.bench.files") : i18n.t("native.fileTransferFilesOther", { count });
    return { title, summary: "", status };
  }
  if (isTodoTool(input.name)) {
    const items = state === "completed" ? nextTodoItems(row) : null;
    if (!items?.length) {
      return {
        title: toolTitle(input.name, language), summary: error,
        status: state === "completed" ? i18n.t("workspace.tool.listSaved") : status,
      };
    }
    const done = items.filter(item => item.status === "completed").length;
    const active = items.filter(item => item.status === "in_progress").length;
    const progress = i18n.t("workspace.tool.completed", { done, count: items.length });
    return {
      title: i18n.t("text.nextingAgentTaskTodos"),
      summary: active ? progress + " · " + i18n.plural("workspace.tool.activeTodos", { count: active }) : progress,
      status: "",
    };
  }
  const counts = nextFileCounts(row);
  if (counts) {
    const title = [
      counts.find && i18n.plural("workspace.tool.fileSearches", { count: counts.find }),
      counts.read && i18n.plural("workspace.tool.fileReads", { count: counts.read }),
    ].filter(Boolean).join(" · ");
    return { title, summary: "", status };
  }
  const name = canonicalToolName(input.name);
  // Only complete glob listings have a reliable match count. Other searches
  // display the query, never a count inferred from the number of output lines.
  const search = isListingTool(name) || name === "grep";
  const base = toolRowPresentation(search ? { ...input, result: "" } : input, state, language);
  if (input.name && toolTitle(input.name, language) === input.name) {
    base.title = input.count > 1
      ? i18n.t("workspace.tool.activityCount", { count: input.count })
      : i18n.t("workspace.tool.toolActivity");
    base.summary = "";
  }
  if (input.count > 1) return base;
  if (state === "failed") base.summary = error;
  else if (isCommandTool(name)) {
    const description = jsonObject(input.parameters)?.description;
    base.summary = typeof description === "string" ? oneLine(description) : "";
  } else if (name === "glob") {
    const file = nextFileDetail(row);
    base.summary = file?.matches != null && file.matches !== 1
      ? i18n.plural("workspace.tool.foundItems", { count: file.matches })
      : oneLine(file?.target ?? "");
  }
  return base;
}

export default function NextToolDetails({ row, language, state, targets, children }: {
  row: PaperRow;
  language: Language;
  state: string;
  targets?: ReadonlyMap<string, string>;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const i18n = desktopI18n(language);
  const raw = i18n.t("workspace.tool.rawRecord");
  const todos = state === "completed" ? nextTodoItems(row) : null;
  const file = nextFileDetail(row, targets);
  const item = nextToolPresentation(row, {
    name: row.name ?? "", groupedNames: [], count: 1, failed: row.failed ? 1 : 0,
    parameters: row.parameters ?? "", result: row.result ?? "", error: row.error ?? "",
  }, state, language);
  const error = state === "failed" ? item.summary : "";
  const result = state !== "completed" ? item.status
    : file?.matches != null ? i18n.plural("workspace.tool.foundItems", { count: file.matches })
    : file?.kind === "read" && row.result?.trim() ? i18n.t("workspace.tool.fileRead")
    : item.status;
  const target = file?.target ?? (error ? "" : item.summary);
  return (
    <div className="paper-tool__call">
      {todos?.length ? <TodoChecklist todos={todos} language={language} showState /> : null}
      {error && <p className="paper-tool__error">{error}</p>}
      <div className="next-tool-record">
        <button type="button" className="ctl next-tool-toggle" title={raw}
          aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {todos ? <span>{raw}</span> : (
            <>
              <span>{item.title}</span>
              {target && <strong>{target}</strong>}
              <small data-state={state}>{result}</small>
            </>
          )}
          <span className="paper-tool__chevron"><Icon name="chevron" size={12} /></span>
        </button>
        {expanded && <div className="next-tool-original">{children}</div>}
      </div>
    </div>
  );
}
