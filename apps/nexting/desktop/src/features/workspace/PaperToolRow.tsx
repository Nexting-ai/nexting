import { useAgentOutput } from "./AgentLinks";
import {
  AgentModelProgress,
  hasModelReceiptError,
  progressForRow,
  type AgentProgress,
} from "./AgentModelProgress";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { AppsContext } from "../connected-apps/apps-context";
import type { Interaction } from "./computer-api";
import AppAuthorization from "./AppAuthorization";
import Icon from "../../app/Icon";
import MatrixLoader from "../../app/ui/MatrixLoader";
import { t, type Language } from "../../lib/l10n";
import { nativePlatform } from "../../lib/native-platform";
import type { Observation } from "./live-status";
import type { PaperRow } from "./workspace-model";
import NextToolDetails, { nextToolPresentation } from "./NextToolDetails";
import { nextReadTargets } from "./next-tool-data";
import { extractToolDiff, type ToolDiff } from "./tool-diff";
import {
  codexActivity,
  codexDisplayState,
  commandFromParameters,
  displayToolError,
  isCommandTool,
  toolDetailInput,
  toolDisplayState,
  toolIcon,
  toolInput,
  toolRowPresentation,
  toolStateLabel,
  toolUserDecision,
} from "./tool-presentation";
import type { HubSubAgentSurfaceId } from "../next-hub/hub-subagent-surface";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function toolExcerpt(row: PaperRow, state: string, alwaysShowOutput = false): string | undefined {
  const raw = state === "failed" ? row.error || row.result : row.result;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    !alwaysShowOutput &&
    state === "completed" &&
    !/^(bash|shell|exec|run|terminal)/i.test(row.name || "")
  ) {
    return undefined;
  }
  return trimmed.length > 320 ? trimmed.slice(0, 320).trimEnd() + "…" : trimmed;
}

function nativeTuiVerb(
  surfaceId: HubSubAgentSurfaceId,
  rawName: string,
  fallbackTitle: string,
): string {
  const lower = rawName.toLowerCase();
  const isExec = /bash|shell|exec|command|terminal|run/.test(lower);
  const isWrite = /write|edit|patch|create|str_replace|apply/.test(lower);
  const isRead = /read|view|open|cat|glob|find|list|ls/.test(lower);
  const isSearch = /grep|search|web/.test(lower);

  switch (surfaceId) {
    case "opencode-tui":
      if (isExec) return "$ Bash";
      if (isWrite) return "✎ Edit";
      if (isSearch) return "* Grep";
      if (isRead) return "→ Read";
      return `· ${rawName || fallbackTitle}`;
    case "cursor-tui":
      if (isExec) return "Ran";
      if (isWrite) return "Edited";
      if (isSearch) return "Searched";
      if (isRead) return "Read";
      return rawName || fallbackTitle;
    case "gemini-tui":
    case "qwen-tui":
      if (isExec) return "Shell";
      if (isWrite) return "WriteFile";
      if (isSearch) return lower.includes("web") ? "GoogleSearch" : "SearchFiles";
      if (isRead) return "ReadFile";
      return rawName || fallbackTitle;
    case "grok-tui":
    case "kimi-tui":
    case "deepseek-tui":
    case "glm-tui":
      if (isExec) return "Shell";
      return rawName || fallbackTitle;
    case "pi-tui":
      if (isExec) return "bash";
      if (isWrite) return "edit";
      if (isRead) return "read";
      return (rawName || fallbackTitle).toLowerCase();
    default:
      return rawName || fallbackTitle;
  }
}

function TuiToolSummary({
  surfaceId,
  row,
  title,
  summary,
  status,
  state,
}: {
  surfaceId: HubSubAgentSurfaceId;
  row: PaperRow;
  title: string;
  summary: string;
  status: string;
  state: string;
}) {
  const verb = nativeTuiVerb(surfaceId, row.name || "", title);
  const preview = toolExcerpt(row, state, true);
  const isCompleted = state === "completed";
  const isRunning = state === "running";
  const isFailed = state === "failed";
  const isNeutral = !isCompleted && !isRunning && !isFailed;
  const cursorMark = isFailed ? "✕" : isRunning ? "◌" : isCompleted ? "✓" : "○";
  const boxMark = isFailed ? "✕" : isRunning ? "⠋" : isCompleted ? "✓" : "○";
  const statusFallback = isFailed || isNeutral ? status : undefined;

  if (surfaceId === "cursor-tui") {
    return (
      <span className="tui-call tui-call--cursor">
        <span className="tui-call__head">
          <span className="tui-call__mark" aria-hidden="true">
            {cursorMark}
          </span>
          <strong className="tui-call__verb">{verb}</strong>
          {summary && (
            <span className="tui-call__arg" title={summary}>
              {summary}
            </span>
          )}
          {isNeutral ? (
            <span className="tui-call__status">{status}</span>
          ) : (
            preview && preview !== summary && <span className="tui-call__preview">— {preview}</span>
          )}
          <span className="paper-tool__chevron">
            <Icon name="chevron" size={12} />
          </span>
        </span>
      </span>
    );
  }

  if (surfaceId === "opencode-tui") {
    return (
      <span className="tui-call tui-call--opencode">
        <span className="tui-call__head">
          <strong className="tui-call__verb">{verb}</strong>
          {summary && (
            <span className="tui-call__arg" title={summary}>
              {summary}
            </span>
          )}
          {isNeutral ? (
            <span className="tui-call__status">{status}</span>
          ) : (
            preview && preview !== summary && <span className="tui-call__preview">{preview}</span>
          )}
          <span className="paper-tool__chevron">
            <Icon name="chevron" size={12} />
          </span>
        </span>
      </span>
    );
  }

  if (surfaceId === "gemini-tui" || surfaceId === "qwen-tui") {
    return (
      <span className="tui-call tui-call--box">
        <span className="tui-call__head">
          <span className="tui-call__mark" aria-hidden="true">
            {boxMark}
          </span>
          <strong className="tui-call__verb">{verb}</strong>
          {summary && (
            <span className="tui-call__arg" title={summary}>
              {summary}
            </span>
          )}
          {isNeutral && <span className="tui-call__status">{status}</span>}
          <span className="paper-tool__chevron">
            <Icon name="chevron" size={12} />
          </span>
        </span>
        {(preview || statusFallback) && (
          <span className="tui-call__box-body">{preview || statusFallback}</span>
        )}
      </span>
    );
  }

  if (surfaceId === "pi-tui") {
    return (
      <span className="tui-call tui-call--pi">
        <span className="tui-call__head">
          <strong className="tui-call__verb">{verb}</strong>
          {summary && (
            <span className="tui-call__arg" title={summary}>
              {summary}
            </span>
          )}
          {isNeutral && <span className="tui-call__status">{status}</span>}
          <span className="paper-tool__chevron">
            <Icon name="chevron" size={12} />
          </span>
        </span>
        {(preview || statusFallback) && (
          <span className="tui-call__pi-out">{preview || statusFallback}</span>
        )}
      </span>
    );
  }

  // Grok (`▣` per superagent-ai/grok-cli app.tsx) / Kimi (`●` per MoonshotAI/kimi-code) / DeepSeek / GLM
  const lead =
    surfaceId === "grok-tui"
      ? "▣"
      : surfaceId === "kimi-tui"
        ? "●"
        : surfaceId === "deepseek-tui"
          ? "⚙"
          : "▸";
  const trail = isFailed ? "✖" : isRunning ? "…" : isCompleted ? "✔" : "·";
  return (
    <span className={`tui-call tui-call--line tui-call--${surfaceId}`}>
      <span className="tui-call__head">
        <span className="tui-call__lead" aria-hidden="true">
          {lead}
        </span>
        <strong className="tui-call__verb">{verb}</strong>
        {summary && (
          <span className="tui-call__arg" title={summary}>
            {summary}
          </span>
        )}
        <span className="tui-call__mark" aria-hidden="true">
          {trail}
        </span>
        {isNeutral && <span className="tui-call__status">{status}</span>}
        <span className="paper-tool__chevron">
          <Icon name="chevron" size={12} />
        </span>
      </span>
      {(preview || statusFallback) && (
        <span className="tui-call__sub">
          <span aria-hidden="true">│</span>
          <span>{preview || statusFallback}</span>
        </span>
      )}
    </span>
  );
}

type SummaryProps = {
  row: PaperRow;
  title: string;
  summary: string;
  status: string;
  state: string;
};

// These are the CLI's own operation labels. The surrounding controls and
// accessible status continue to use the desktop language.
function terminalGroupLabel(terminal: "cursor" | "grok", calls: PaperRow[]) {
  if (terminal === "grok") return ["Explored", calls.length + " files"];
  const counts = new Map<string, number>();
  for (const call of calls) {
    const key = call.name!.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const verbs = [...counts.keys()].map(key => key === "glob" ? "globbed" : "grepped").join(", ");
  return [
    verbs[0].toUpperCase() + verbs.slice(1),
    [...counts].map(([key, count]) => count + " " + key + (count > 1 ? "s" : "")).join(", "),
  ];
}

function CursorTarget({ call }: { call: PaperRow }) {
  let input: { pattern?: string; path?: string } = {};
  try { input = JSON.parse(call.parameters || "{}"); } catch { /* Older messages may have no structured target. */ }
  const path = typeof input?.path === "string" ? input.path : "";
  const pattern = typeof input?.pattern === "string" ? input.pattern : "";
  const read = call.name?.toLowerCase() === "read";
  const label = read ? call.name : call.name?.toLowerCase() === "glob" ? "Globbed" : "Grepped";
  return <span className="terminal-call__target">
    <strong>{label}</strong>
    {pattern && <span dir="auto" title={pattern}>"{pattern}"</span>}
    {path && <span dir="auto" title={path}>{pattern && "in "}{path.split(/[\\/]/).pop() || path}</span>}
  </span>;
}

function TerminalToolSummary({ terminal, row, title, summary, group }: SummaryProps & {
  terminal: "cursor" | "grok"; group?: string[];
}) {
  const name = row.name || title;
  const command = isCommandTool(name) || name.toLowerCase() === "run_terminal_cmd";
  const shell = terminal === "cursor" && command && row.parameters?.trim();
  // Grok history folds the tool title and body into a single result, with
  // no separate tool_use. Do not synthesize a tool name from its content.
  const folded = terminal === "grok" && name === "tool" ? row.result?.trim() : undefined;
  const output = folded || (command ? row.result?.trim() : undefined);
  const argument = shell ? commandFromParameters(shell) : summary;
  // Never make a truncated URL clickable. The disclosure keeps the full output.
  const linked = useAgentOutput(output && output.length <= 320 ? output : undefined);
  const excerpt = output && output.length > 320 ? output.slice(0, 320).trimEnd() + "…" : output;

  const targeted = terminal === "cursor" && /^(read|glob|grep)$/i.test(name) && row.parameters;
  return (
    <span className="terminal-call">
      <span className="terminal-call__head">
        {group ? <><strong>{group[0]}</strong><span className="terminal-call__argument">{group[1]}</span></>
          : targeted ? <CursorTarget call={row} />
          : folded ? <span className="terminal-call__record">{linked || excerpt}</span> : <>
          {shell ? <span aria-hidden="true">$</span> : <strong title={name}>{name}</strong>}
          {argument && <span className="terminal-call__argument" title={argument}>{argument}</span>}
        </>}
        <span className="paper-tool__chevron"><Icon name="chevron" size={12} /></span>
      </span>
      {terminal === "cursor" && row.toolCalls?.slice(0, 2).map(call => <CursorTarget key={call.id} call={call} />)}
      {!folded && excerpt && <span className="terminal-call__output">{linked || excerpt}</span>}
    </span>
  );
}

function ClaudeToolSummary({ row, title, summary, status, state }: SummaryProps) {
  const name = row.name || title;
  // Keep files, failures and permission prompts in their existing disclosure.
  // Only preview a bounded excerpt of a successful command's actual output.
  const output = state === "completed" && /^bash$/i.test(name) ? row.result : undefined;
  const preview =
    output && (output.length > 320 ? output.slice(0, 320).trimEnd() + "…" : output.trim());
  const linked = useAgentOutput(output && output.length <= 320 ? preview : undefined);
  return (
    <span className="claude-call">
      <span className="claude-call__head">
        <strong title={name}>{name}</strong>
        {summary && (
          <span className="claude-call__argument" title={summary}>
            {summary}
          </span>
        )}
        <span className="paper-tool__chevron">
          <Icon name="chevron" size={12} />
        </span>
      </span>
      <span className="claude-call__output">
        <span aria-hidden="true">⎿</span>
        <span>{linked || preview || status}</span>
      </span>
    </span>
  );
}

export default function PaperToolRow({
  row,
  language,
  nextConversation = false,
  modelProgress,
  claudeCode = false,
  terminal,
  codexGui = false,
  surfaceId,
  active = false,
  observation = "connected",
  runningCommandIds = [],
  onCancel,
  interaction,
  onRespond,
}: {
  row: PaperRow;
  language: Language;
  modelProgress?: AgentProgress;
  nextConversation?: boolean;
  claudeCode?: boolean;
  terminal?: "cursor" | "grok";
  codexGui?: boolean;
  surfaceId?: HubSubAgentSurfaceId;
  active?: boolean;
  observation?: Observation;
  runningCommandIds?: readonly string[];
  onCancel?: () => void | Promise<void>;
  interaction?: Interaction;
  onRespond?: (response: Record<string, unknown>) => Promise<void>;
}) {
  const apps = useContext(AppsContext);
  const [expanded, setExpanded] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const toggled = useRef(false);
  const notifyDisclosureLayout = () => {
    detailsRef.current?.dispatchEvent(
      new CustomEvent("nexting-disclosure-layout", { bubbles: true }),
    );
  };
  const onSummaryClick = () => {
    // Native `toggle` fires asynchronously after `<details>` gains `open`.
    // Mount details on the click itself when opening so there is no empty flash frame.
    if (!detailsRef.current?.open) {
      toggled.current = true;
      setExpanded(true);
    }
  };
  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    const nextOpen = event.currentTarget.open;
    toggled.current = true;
    if (nextOpen === expanded) {
      // Details were already mounted during `onSummaryClick`; now that `<details>`
      // has its final `open` attribute, notify scroll pinning with final height.
      notifyDisclosureLayout();
      return;
    }
    setExpanded(nextOpen);
  };
  useIsomorphicLayoutEffect(() => {
    if (!toggled.current || detailsRef.current?.open !== expanded) return;
    notifyDisclosureLayout();
  }, [expanded]);
  const inspectDiff = expanded && nativePlatform() === "darwin";
  const input = {
    name: row.name ?? "",
    groupedNames: row.groupedNames ?? [],
    count: row.count ?? 1,
    failed: row.failedCount ?? 0,
    parameters: row.parameters ?? "",
    result: row.result ?? "",
    error: row.toolStatus === "interrupted" ? "" : (row.error ?? ""),
  };
  const state = codexGui
    ? codexDisplayState(row, active, observation)
    : toolDisplayState(row, active, observation, runningCommandIds);
  const nextDetails = nextConversation && !row.appAuthorization && !row.appOperation && !row.activityKind;
  const targets = useMemo(() => nextDetails && expanded && row.toolCalls
    ? nextReadTargets(row.toolCalls) : undefined, [nextDetails, expanded, row.toolCalls]);
  const { title, status, summary: toolSummary } = nextDetails
    ? nextToolPresentation(row, input, state, language)
    : toolRowPresentation(input, state, language);
  const receipts = modelProgress ? progressForRow(row, modelProgress) : [];
  const summary = modelProgress && !receipts.length && hasModelReceiptError(row) ? "" : toolSummary;
  const activity = codexGui ? codexActivity(row, input, title, language, state) : undefined;
  const group = terminal && row.toolCalls && terminalGroupLabel(terminal, row.toolCalls);
  const question = codexGui && row.name === "request_user_input_async" && row.questionText;
  if (row.appOperation?.status === "pending" && state === "running")
    return (
      <div className="app-authorization">
        <p>{desktopI18n(language).t("workspace.tool.appOperationNeedsApproval")}</p>
        <button className="ctl ctl--sm" disabled={!apps} onClick={() => apps?.open()}>
          {desktopI18n(language).t("workspace.tool.reviewPendingOperations")}
        </button>
        {onCancel && (
          <button className="ctl ctl--sm" onClick={() => void onCancel()}>
            {desktopI18n(language).t("workspace.tool.stopWaiting")}
          </button>
        )}
      </div>
    );
  if (row.appAuthorization)
    return (
      <AppAuthorization
        row={row}
        language={language}
        state={state}
        onCancel={onCancel}
        interaction={interaction}
        onRespond={onRespond}
      >
        <details
          ref={detailsRef}
          className="app-authorization__details"
          data-lazy-details="true"
          onToggle={onToggle}
        >
          <summary onClick={onSummaryClick}>
            {desktopI18n(language).t("workspace.tool.details")}
          </summary>
          {expanded && (
            <ToolDetails
              row={row}
              language={language}
              active={active}
              observation={observation}
              runningCommandIds={runningCommandIds}
              inspectDiff={inspectDiff}
            />
          )}
        </details>
      </AppAuthorization>
    );
  return (
    <details
      ref={detailsRef}
      className={`paper-tool${state === "failed" ? " has-error" : ""}`}
      data-state={state}
      data-question={question ? "true" : undefined}
      data-lazy-details="true"
      onToggle={onToggle}
    >
      <summary
        className="ctl paper-tool__summary"
        aria-label={
          receipts.length
            ? undefined
            : group
              ? group.join(" ")
              : question
                ? question + (state === "completed" ? "" : " · " + status)
                : activity
                  ? `${activity.label} · ${status}`
                  : [claudeCode && row.name ? row.name : title, summary, status].filter(Boolean).join(" · ")
        }
        onClick={onSummaryClick}
      >
        {receipts.length ? (
          <>
            <span className="paper-tool__icon">
              <Icon name={toolIcon(input)} size={17} />
            </span>
            <span className="paper-tool__progress">
              {row.toolCalls && (
                <span className="paper-tool__title">
                  {group?.join(" ") ?? title}
                  {state !== "completed" ? " · " + status : ""}
                </span>
              )}
              {receipts.map(([call, progress]) => (
                <AgentModelProgress key={call.id} progress={progress} />
              ))}
            </span>
            <span className="paper-tool__chevron">
              <Icon name="chevron" size={12} />
            </span>
          </>
        ) : question ? (
          <>
            <span>{question}</span>
            {row.at !== undefined && (
              <time dateTime={new Date(row.at).toISOString()}>
                {new Date(row.at).toLocaleTimeString(language, {
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </time>
            )}
            {state !== "completed" && <span className="paper-tool__status">{status}</span>}
          </>
        ) : activity ? (
          <>
            <span className="paper-tool__icon">
              <Icon
                name={activity.icon}
                size={16}
                className={activity.icon === "terminal" ? "codex-terminal" : undefined}
              />
            </span>
            <span className="paper-tool__title" title={activity.label}>
              {activity.label}
            </span>
            {state !== "running" && state !== "completed" && (
              <span className="paper-tool__status">
                {status}
              </span>
            )}
            <span className="paper-tool__chevron">
              <Icon name="chevron" size={12} />
            </span>
          </>
        ) : claudeCode || surfaceId === "claude-tui" ? (
          <ClaudeToolSummary {...{ row, title, summary, status, state }} />
        ) : terminal && state === "completed" ? (
          <TerminalToolSummary {...{ terminal, row, title, summary, status, state, group }} />
        ) : surfaceId && surfaceId !== "codex-gui" ? (
          <TuiToolSummary {...{ surfaceId, row, title, summary, status, state }} />
        ) : (
          <>
            <span className="paper-tool__icon">
              <Icon name={toolIcon(input)} size={17} />
            </span>
            <span className="paper-tool__label">
              <span className="paper-tool__title">{title}</span>
              {summary && (
                <span className="paper-tool__target" title={summary}>
                  {summary}
                </span>
              )}
            </span>
            {status && <span className="paper-tool__status">
              {state === "running" ? (
                <span className="paper-tool__spinner" aria-hidden="true">
                  <MatrixLoader variant="run" />
                </span>
              ) : state === "completed" ? (
                <Icon name="check" size={12} />
              ) : state === "failed" ? (
                <Icon name="alertCircle" size={13} />
              ) : null}
              <span>{status}</span>
            </span>}
            <span className="paper-tool__chevron">
              <Icon name="chevron" size={12} />
            </span>
          </>
        )}
      </summary>
      {expanded && (
        <div className="paper-tool__details">
          {(codexGui ? codexDetailCalls(row) : row.toolCalls ?? [row]).map((call) => (
            <ToolCallDetails
              key={call.id}
              row={call}
              nextConversation={nextDetails}
              targets={targets}
              codexGui={codexGui}
              language={language}
              active={active}
              observation={observation}
              runningCommandIds={runningCommandIds}
              inspectDiff={inspectDiff}
            />
          ))}
        </div>
      )}
    </details>
  );
}

function ToolCallDetails({ nextConversation, targets, ...props }: ToolDetailsProps & {
  nextConversation: boolean;
  targets?: ReadonlyMap<string, string>;
}) {
  const { row, active, observation, runningCommandIds, inspectDiff } = props;
  const details = <ToolDetailsLoader {...props} />;
  if (!nextConversation || row.appAuthorization || row.appOperation || row.activityKind) return details;
  if (inspectDiff && extractToolDiff(row.name ?? "", row.parameters ?? "", row.result)) return details;
  return (
    <NextToolDetails row={row} language={props.language} targets={targets}
      state={toolDisplayState(row, active, observation, runningCommandIds)}>
      {details}
    </NextToolDetails>
  );
}

function ToolDetailsLoader(props: ToolDetailsProps) {
  const { row, language } = props;
  const [loaded, setLoaded] = useState<{ owner: PaperRow; value?: PaperRow }>();
  const [attempt, retry] = useState(0);
  const lazy = !!(row.detailInput || row.detailOutput);
  useEffect(() => {
    if (!lazy) return;
    let valid = true;
    void Promise.all([row.detailInput?.(), row.detailOutput?.()]).then(
      ([input, output]) => {
        if (!valid) return;
        const value = { ...row };
        if (input !== undefined) value.parameters = input;
        if (output !== undefined) value[row.failed ? "error" : "result"] = output;
        setLoaded({ owner: row, value });
      },
      () => {
        if (valid) setLoaded({ owner: row });
      },
    );
    return () => {
      valid = false;
    };
  }, [row, lazy, attempt]);
  if (!lazy) return <ToolDetails {...props} />;
  if (loaded?.owner !== row)
    return <span role="status">{desktopI18n(language).t("common.loading")}</span>;
  if (!loaded.value)
    return (
      <button
        type="button"
        className="ctl ctl--sm"
        onClick={() => {
          setLoaded(undefined);
          retry((n) => n + 1);
        }}
      >
        {desktopI18n(language).t("common.retry")}
      </button>
    );
  return <ToolDetails {...props} row={loaded.value} />;
}

/** A script only wraps the commands beside it. Show it when it ran none. */
function codexDetailCalls(row: PaperRow): PaperRow[] {
  const calls = row.toolCalls ?? [row];
  const direct = calls.filter((call) => call.codexExecution?.kind !== "wrapper");
  return direct.length ? direct : calls;
}

const PREVIEW_LINES = 6;

function toolTextPreview(text: string) {
  let end = text.length;
  let lines = 1;
  // Keep the original line endings. A final terminator doesn't start another line.
  const newline = /\r\n?|\n/g;
  let match;
  while ((match = newline.exec(text)) && newline.lastIndex < text.length) {
    if (lines === PREVIEW_LINES) end = match.index;
    lines++;
  }
  return { excerpt: text.slice(0, end), remaining: Math.max(0, lines - PREVIEW_LINES) };
}

function ToolText({ text, language, className = "", command, output }: {
  text: string;
  language: Language;
  className?: string;
  command?: boolean;
  output?: boolean;
}) {
  const id = useId();
  const pre = useRef<HTMLPreElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const { excerpt, remaining } = useMemo(() => toolTextPreview(text), [text]);
  const value = expanded ? text : excerpt;
  const linked = useAgentOutput(output && (expanded || !wrapped) ? value : undefined);
  const i18n = desktopI18n(language);

  // Soft wrapping can hide part of a single line. Don't label that as extra source lines.
  useIsomorphicLayoutEffect(() => {
    const element = pre.current;
    if (!element || expanded) return;
    const measure = () => setWrapped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, excerpt]);

  // Anchor to the start of this block, not the button that moves to the end of it.
  const anchor = useRef<number | null>(null);
  const toggle = () => {
    const element = pre.current;
    const details = element?.closest(".paper-tool__details");
    if (!expanded && element && details)
      anchor.current = element.getBoundingClientRect().top - details.getBoundingClientRect().top;
    setExpanded(!expanded);
  };
  useIsomorphicLayoutEffect(() => {
    const element = pre.current;
    const details = element?.closest(".paper-tool__details");
    if (!element || !details || anchor.current === null) return;
    details.scrollTop += element.getBoundingClientRect().top - details.getBoundingClientRect().top - anchor.current;
  }, [expanded]);

  return (
    <>
      <pre
        ref={pre}
        id={id}
        className={`paper-tool__text ${className}`.trim()}
        style={expanded ? undefined : { maxHeight: `${PREVIEW_LINES}lh` }}
      >
        {command && <span aria-hidden="true">$ </span>}
        {linked ?? value}
      </pre>
      {(remaining > 0 || wrapped || expanded) && (
        <button
          type="button"
          className="ctl ctl--sm paper-tool__toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={toggle}
        >
          {expanded ? i18n.t("workspace.tool.collapse")
            : wrapped ? i18n.t("workspace.tool.expandText")
            : i18n.plural("workspace.tool.expandLines", { count: remaining })}
        </button>
      )}
    </>
  );
}

function CodexToolDetails({ row, language, state }: { row: PaperRow; language: Language; state: string }) {
  const command = row.codexExecution?.kind === "command";
  const input = toolDetailInput(row);
  const result = row.toolStatus === "interrupted" ? row.result : row.error || row.result;
  let name = row.name;
  if (name === "mcp_tool") {
    try {
      const { server, tool } = JSON.parse(row.parameters || "{}");
      name = [server, tool].filter((part) => typeof part === "string" && part).join(" · ") || name;
    } catch { /* An incomplete record keeps its original tool name. */ }
  }
  return (
    <div className="paper-tool__call codex-call">
      {!command && row.codexExecution?.kind !== "wrapper" && (
        <div className="paper-tool__identity">{name}</div>
      )}
      {input && <ToolText className="codex-call__input" command={command} text={input} language={language} />}
      {result && <ToolText className="codex-call__output" output text={result} language={language} />}
      {(state !== "completed" || !result) && (
        <p className="codex-call__state">
          {state === "completed"
            ? desktopI18n(language).t("workspace.tool.toolCompletedWithoutTextOutput")
            : toolStateLabel(state, language)}
        </p>
      )}
    </div>
  );
}

function ToolDetails(props: ToolDetailsProps) {
  const { row, active, observation, runningCommandIds, codexGui, inspectDiff } = props;
  const diff = codexGui && inspectDiff && extractToolDiff(row.name ?? "", row.parameters ?? "", row.result);
  if (codexGui && !diff && !row.appAuthorization && !row.appOperation)
    return <CodexToolDetails row={row} language={props.language}
      state={toolDisplayState(row, active, observation, runningCommandIds)} />;
  return <StandardToolDetails {...props} />;
}

type ToolDetailsProps = {
  row: PaperRow;
  language: Language;
  active: boolean;
  observation: Observation;
  runningCommandIds: readonly string[];
  inspectDiff: boolean;
  codexGui?: boolean;
};

function StandardToolDetails({
  row,
  language,
  active,
  observation,
  runningCommandIds,
  inspectDiff,
}: ToolDetailsProps) {
  const shownError =
    row.toolStatus === "interrupted" ? null : displayToolError(row.name ?? "", row.error, language);
  const parameters = toolInput(row.name ?? "", row.parameters ?? "");
  const state = toolDisplayState(row, active, observation, runningCommandIds);
  const decision = toolUserDecision(row.name ?? "", row.error);
  const diff = useMemo(
    () => (inspectDiff ? extractToolDiff(row.name ?? "", row.parameters ?? "", row.result) : null),
    [inspectDiff, row.name, row.parameters, row.result],
  );
  const original = diff || row.appAuthorization || row.appOperation;
  const input = diff ? row.parameters : parameters;
  const result = row.error || row.result || "";
  const output = useAgentOutput(original ? result : undefined);
  const raw = (
    <>
      {input && (
        <section>
          <h5>{t("nextingAgentToolParameters", language)}</h5>
          {original ? <pre>{input}</pre> : <ToolText text={input} language={language} />}
        </section>
      )}
      {decision === "needsRevision" && (
        <p>{desktopI18n(language).t("workspace.tool.youChoseKeepPlanning")}</p>
      )}
      {!decision && (shownError || row.result) && (
        <section>
          <h5>{t(shownError ? "nextingAgentToolError" : "nextingAgentToolResult", language)}</h5>
          {shownError && (original || shownError !== result) && <p className="paper-tool__error">{shownError}</p>}
          {original ? <pre>{output}</pre> : (
            <ToolText output className={shownError === result ? "paper-tool__error" : ""} text={result} language={language} />
          )}
        </section>
      )}
      {decision !== "needsRevision" && !shownError && (!row.result || decision) && (
        <p className="paper-tool__empty">
          {state === "completed"
            ? desktopI18n(language).t("workspace.tool.toolCompletedWithoutTextOutput")
            : toolStateLabel(state, language)}
        </p>
      )}
    </>
  );
  return (
    <div className="paper-tool__call">
      {!row.assistantFileList && <div className="paper-tool__identity">{row.name}</div>}
      {diff ? (
        <ToolDiffDetails diff={diff} language={language} raw={raw} error={shownError} />
      ) : (
        raw
      )}
    </div>
  );
}

function ToolDiffDetails({
  diff,
  language,
  raw,
  error,
}: {
  diff: ToolDiff;
  language: Language;
  raw: ReactNode;
  error: string | null;
}) {
  const { t: translate } = desktopI18n(language);
  const [showRaw, setShowRaw] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = setTimeout(() => setCopyState("idle"), 1600);
    return () => clearTimeout(timer);
  }, [copyState]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(diff.text);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  return (
    <div className="paper-tool__diff">
      <div className="paper-tool__diff-bar">
        <span className="paper-tool__diff-path" title={diff.path ?? undefined}>
          {diff.path ?? translate("workspace.tool.diff.fileChange")}
        </span>
        <span className="paper-tool__diff-count">
          <span data-kind="removed">-{diff.removed}</span> /{" "}
          <span data-kind="added">+{diff.added}</span>
        </span>
        <button type="button" className="ctl ctl--sm" onClick={() => setShowRaw((value) => !value)}>
          {translate(showRaw ? "workspace.tool.diff.view" : "workspace.tool.diff.rawParameters")}
        </button>
        <button type="button" className="ctl ctl--sm" onClick={() => void copy()}>
          <span aria-live="polite">
            {translate(
              copyState === "copied"
                ? "network.copied"
                : copyState === "failed"
                  ? "workspace.message.copyFailedRetry"
                  : "network.copy",
            )}
          </span>
        </button>
      </div>
      {showRaw ? (
        <div className="paper-tool__diff-raw">{raw}</div>
      ) : (
        <>
          {error && <p className="paper-tool__error">{error}</p>}
          <pre
            className="paper-tool__diff-code"
            tabIndex={0}
            aria-label={translate("workspace.tool.diff.view")}
          >
            {diff.lines.map((line, index) => (
              <span key={index} data-kind={line.kind}>
                {line.text}
              </span>
            ))}
          </pre>
        </>
      )}
    </div>
  );
}
