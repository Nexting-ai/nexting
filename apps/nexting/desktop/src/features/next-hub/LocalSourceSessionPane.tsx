import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { newTasksPaused, useNewTasksPaused } from "../update/update-task-gate";
import type { Components } from "react-markdown";
import { insertTextAtTextareaSelection } from "../../../../../../shared/dictation/web-dictation";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { LocalTranscriptResult } from "../../../electron/shared/local-transcript";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { invoke } from "../../lib/native";
import type { Engine } from "../agent-control/agent-model";
import { projectName } from "../agent-control/catalog-policy";
import { resolveHubSubAgentSurface, type HubSubAgentSurfaceId } from "./hub-subagent-surface";
import { ENGINE_LOGO } from "../agent-control/engine-logos";
import ComposerDictationButton from "../dictation/ComposerDictationButton";
import type { DispatchEngine, Execution } from "../dispatch-bar/dispatch-policy";
import { EngineLogo } from "../workspace/EngineLogo";
import LiveStatusRow from "../workspace/LiveStatusRow";
import { ReplyImageProvider } from "../workspace/AgentReplyImage";
import MarkdownContent from "../workspace/MarkdownContent";
import MessageChrome from "../workspace/MessageChrome";
import { LocalLink, LocalPreview, useAgentOutput, useLocalPreview } from "../workspace/AgentLinks";
import { agentLocalUrl } from "../workspace/agent-links";
import { CodexDocumentLink, localDocument } from "../workspace/CodexReplyActions";
import TranscriptRows, { TranscriptImage } from "../workspace/TranscriptRows";
import { CodexCompaction, CodexQuestionReplies, CodexSubagentActivity } from "../workspace/CodexTranscriptParts";
import { collapseAdjacentTools, terminalHistoryRows } from "../workspace/tool-presentation";
import PaperToolRow from "../workspace/PaperToolRow";
import CodexQuestionPanel from "../workspace/CodexQuestionPanel";
import TuiSessionBanner from "../workspace/TuiSessionBanner";
import {
  applyIncrementalTranscript,
  continuousQuery,
  decodeTranscriptToPaperRows,
  incrementalContinuousQuery,
  mergeCursorWindow,
  mergeTranscriptTail,
  prependTranscript,
  SUBAGENT_PAGE_SIZE,
  type CCTranscriptEntry,
  type TranscriptPage,
} from "../workspace/subagent-session";
import {
  captureScrollAnchor,
  clearSessionViewCache,
  getCachedScrollAnchor,
  getCachedSessionView,
  getSessionViewCacheGeneration,
  restoreScrollAnchor,
  setCachedScrollAnchor,
  setCachedSessionView,
  type SessionScrollAnchor,
} from "../workspace/session-view-cache";
import type { ComputerClient } from "../workspace/computer-api";
import {
  mergePaperEvents,
  paperFromEvents,
  type PaperEvent,
  type PaperRow,
} from "../workspace/workspace-model";
import { CodexPicker, CodexWorking, codexCommandNeedsMenu, useCodexControl } from "../workspace/CodexControls";
import { useLocalAgentAttachments } from "./LocalAgentAttachments";
import { dropFailureCaption } from "../workspace/send-policy";
import { useAgentDrop } from "../workspace/AgentDrop";
import type { AgentFile } from "../workspace/agent-files";
import { nativePlatform } from "../../lib/native-platform";
import { useCodexColumn, useCodexComposerFocus } from "../workspace/use-codex-column";
import "../workspace/subagent-workspace-pane.css";
import { HubSignals } from "./HubSessionSignals";
import { claudeState } from "./claude-turns";
import { useOptionalHubSpaces } from "./next-hub-spaces";
import { hubCopy } from "./next-hub-copy";
import { useHubSessionDraft, type HubSessionDrafts } from "./use-hub-session-draft";

const ACTIVE_POLL_MS = 3_000;
const COPIED_FLASH_MS = 1_500;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type LocalSourceSessionTarget = {
  localAddress?: { account: string; device: string };
  /** Read-only workbench tabs may preview local images without gaining composer controls. */
  imageIdentity?: { accountId: string; sourceDeviceId: string };
  sessionId: string;
  engine?: DispatchEngine | null;
  engineLabel: string;
  fallbackTitle: string;
  displayTitle?: string;
  workId?: string;
  /** Current scoped observation only. Tabs and pending requests do not prove activity. */
  execution?: Execution;
  encrypted?: boolean;
};

export type LocalSourceReadOnlyReason = "cloud_e2e" | "status_only" | "unavailable" | null;

export type LocalSourceSendMeta = {
  questionTurnId?: string;
  files?: AgentFile[];
  photos?: File[];
  cwd?: string | null;
  engine?: DispatchEngine | null;
};

type LocalSourceSessionPaneProps = {
  target: LocalSourceSessionTarget;
  language: Language;
  visible: boolean;
  localHistory?: boolean;
  watchHistory?: boolean;
  /** The tab owns the title. Keep refresh and clipboard state with the source reader. */
  workspaceControls?: {
    toolbar: HTMLElement | null;
    /** Omit for a toolbar-only host. A menu host passes null while closed. */
    options?: HTMLElement | null;
  };
  sessionDrafts?: HubSessionDrafts;
  readOnlyReason?: LocalSourceReadOnlyReason;
  onSendMessage?: (text: string, meta?: LocalSourceSendMeta) => Promise<void>;
  onTitleResolved?: (title: string) => void;
  nextClient?: Pick<ComputerClient, "identity" | "history">;
  onOpenOriginal?: () => void;
  onOpenAgentControl?: () => void;
};

type NextPage = { events: PaperEvent[]; cursor?: string };

async function readNextPage(
  client: Pick<ComputerClient, "history">,
  id: string,
  before?: string,
): Promise<NextPage> {
  const page = await client.history(id, before);
  if (
    (page.sessionId !== undefined && page.sessionId !== id) ||
    !Array.isArray(page.events) ||
    page.events.some((event) => "sessionId" in event && event.sessionId !== id) ||
    (page.hasMore && (!page.cursor || page.cursor === before))
  ) {
    throw new Error("session_source_mismatch");
  }
  return { events: page.events, cursor: page.hasMore ? page.cursor : undefined };
}

type PaneState = {
  nextPage?: NextPage;
  key: string;
  loading: boolean;
  loadingEarlier: boolean;
  refreshing: boolean;
  found: boolean | null;
  awaitingFirstMessage?: boolean;
  resolvedEngine: LocalTranscriptResult["engine"];
  title: string | null;
  cwd: string | null;
  page: TranscriptPage | null;
  error: string | null;
};

function initialState(key: string): PaneState {
  return {
    key,
    loading: true,
    loadingEarlier: false,
    refreshing: false,
    found: null,
    resolvedEngine: null,
    title: null,
    cwd: null,
    page: null,
    error: null,
  };
}

function hydratePaneState(key: string, account?: string, device?: string): PaneState {
  if (!account || !device) return initialState(key);
  const cached = getCachedSessionView(account, device, "local-source", key);
  if (!cached) return initialState(key);
  return {
    key,
    loading: false,
    loadingEarlier: false,
    refreshing: false,
    found: cached.found,
    awaitingFirstMessage: cached.awaitingFirstMessage,
    resolvedEngine: cached.resolvedEngine,
    title: cached.title,
    cwd: cached.cwd,
    page: cached.page,
    nextPage: cached.nextPage,
    error: null,
  };
}

function toAgentEngine(engine: DispatchEngine | "cc" | null | undefined): Engine | null {
  if (!engine || engine === "computer") return null;
  if (engine === "cc") return "claude";
  if (engine in ENGINE_LOGO) return engine as Engine;
  return null;
}

function safeExternalHref(href?: string): string | null {
  if (!href || !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (!url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

/**
 * Build a shell-safe CLI resume command for supported engines.
 * Strictly validates sessionId against shell metacharacters and never adds
 * approval/sandbox bypass flags by default.
 */
export function resumeCommandForSource(
  engine: DispatchEngine | "cc" | null | undefined,
  sessionId: string,
): string | null {
  const rawEngine = (engine ?? "").toLowerCase();
  const id = sessionId.trim();
  if (
    !rawEngine ||
    rawEngine === "computer" ||
    !id ||
    id === "new" ||
    id.length > 256 ||
    id.includes("..") ||
    !SAFE_SESSION_ID_RE.test(id)
  ) {
    return null;
  }
  switch (rawEngine) {
    case "claude":
    case "cc":
      return `claude --resume ${id}`;
    case "codex":
      return `codex resume ${id}`;
    case "grok":
      return `grok --resume ${id}`;
    case "kimi":
      return `kimi --session ${id}`;
    case "opencode":
      return `opencode --session ${id}`;
    case "gemini":
      return `gemini --resume ${id}`;
    case "cursor":
      return UUID_RE.test(id) ? `cursor-agent --resume ${id}` : null;
    case "antigravity":
      return UUID_RE.test(id) ? `agy --resume ${id}` : null;
    default:
      return null;
  }
}

/**
 * Safely prepend an earlier slice even if concurrent tail polling grew `total`.
 * Never throws inside React state updaters.
 */
export function safePrependTranscript(
  previous: TranscriptPage,
  earlier: TranscriptPage,
): TranscriptPage {
  if (previous.epoch !== earlier.epoch) return previous;
  const reconciledEarlier: TranscriptPage = {
    ...earlier,
    total:
      previous.total !== undefined ? Math.max(previous.total, earlier.total ?? 0) : earlier.total,
  };
  try {
    return prependTranscript(previous, reconciledEarlier);
  } catch {
    if (
      earlier.startIndex < previous.startIndex &&
      earlier.startIndex + earlier.entries.length === previous.startIndex
    ) {
      return {
        kind: "transcript",
        startIndex: earlier.startIndex,
        entries: [...earlier.entries, ...previous.entries],
        total: reconciledEarlier.total,
      };
    }
    return previous;
  }
}

function SourceMessageRow({
  row,
  codexGui,
  claudeCode,
  terminal,
  surfaceId,
  sessionId,
  language,
  active,
  responseEnd,
  copy,
  markdownComponents,
}: {
  row: PaperRow;
  codexGui: boolean;
  claudeCode: boolean;
  terminal?: "cursor" | "grok";
  surfaceId?: HubSubAgentSurfaceId;
  sessionId: string;
  language: Language;
  active: boolean;
  responseEnd: boolean;
  copy: ReturnType<typeof hubCopy>;
  markdownComponents: Components;
}) {
  // Typed prompts are literal (notably grep patterns, backticks and "__").
  // Retain existing Markdown link and image handling for explicit references.
  const prompt = terminal && row.role === "user" && !/\]\s*[(\[]|https?:\/\/|^\s*\[[^\]]+\]:/im.test(row.text)
    ? row.text : undefined;
  const literal = useAgentOutput(prompt);
  // Cursor prints double-underscore identifiers literally. Check the parsed
  // span so code, links and ordinary **emphasis** keep their own renderers.
  const cursorText = terminal === "cursor" && row.text?.includes("__") ? row.text : undefined;
  const components = useMemo<Components>(() => {
    if (!cursorText) return markdownComponents;
    return {
      ...markdownComponents,
      strong: ({ node, children }) => {
        const start = node?.position?.start.offset;
        const end = node?.position?.end.offset;
        const raw = start != null && end != null ? cursorText.slice(start, end) : "";
        return /^__[a-zA-Z][a-zA-Z0-9_]*__$/.test(raw) ? raw : <strong>{children}</strong>;
      },
    };
  }, [cursorText, markdownComponents]);
  if (row.role === "system" && row.collaborationState === "turn_aborted" && !row.text.trim() && !row.failed) return null;
  return (
    <article
      className={`paper-message paper-message--${row.role}`}
      data-session-row={row.id}
      data-response-end={responseEnd || undefined}
    >
      {row.detailImage ? (
        <TranscriptImage key={row.id} image={row.detailImage} language={language} />
      ) : row.role === "tool" ? (
        <PaperToolRow
          row={row}
          language={language}
          active={active}
          codexGui={codexGui}
          claudeCode={claudeCode}
          terminal={terminal}
          surfaceId={surfaceId}
        />
      ) : row.role === "thinking" ? (
        <details>
          <summary>{copy.sourceThinkingLabel}</summary>
          <pre>{row.text}</pre>
        </details>
      ) : row.role === "system" && row.collaborationState === "context_compacted" ? (
        codexGui && <CodexCompaction language={language} />
      ) : row.codexSubagent ? (
        codexGui && <CodexSubagentActivity activity={row.codexSubagent} language={language} />
      ) : row.role === "system" ? (
        <p className={`subagent-pane__system${row.failed ? " next-hub__src-system-err" : ""}`}>
          {row.collaborationState === "image_unavailable" ? copy.sourceImageUnavailable : row.text}
        </p>
      ) : (
        <>
          <div
            className={`message-content chat-markdown chat-markdown--desktop${row.role === "user" ? " chat-markdown--user" : ""}`}
          >
            {literal ? <span className="terminal-prompt-text">{literal}</span> : codexGui && row.questionReplies
              ? <CodexQuestionReplies replies={row.questionReplies} />
              : <MarkdownContent agentReply={row.role === "assistant"} components={components}>{row.text ?? ""}</MarkdownContent>}
          </div>
          {row.role === "assistant" && (
            <MessageChrome
              text={row.text ?? ""}
              language={language}
            />
          )}
        </>
      )}
    </article>
  );
}

export default function LocalSourceSessionPane({
  target,
  language,
  visible,
  localHistory,
  watchHistory,
  workspaceControls,
  sessionDrafts,
  readOnlyReason = null,
  onSendMessage,
  onTitleResolved,
  nextClient,
  onOpenOriginal,
  onOpenAgentControl,
}: LocalSourceSessionPaneProps) {
  const copy = useMemo(() => hubCopy(language), [language]);
  const turns = useOptionalHubSpaces()?.claudeTurns;
  const observe = turns?.observe;
  useEffect(() => {
    if (visible && target.engine === "claude") return observe?.(target.sessionId);
  }, [observe, visible, target.engine, target.sessionId]);
  const native = claudeState(turns, target);
  const turn = native ? turns?.byId.get(target.sessionId) : undefined;
  const execution = native ?? target.execution;
  // Waiting and queued sessions still need fresh messages, but no working indicator.
  const observeTail =
    execution === "running" ||
    execution === "waiting" ||
    execution === "queued" ||
    (native === "unknown" && target.execution === "running");
  const next =
    target.engine === "computer" && /^nc-[a-zA-Z0-9_-]+$/.test(target.sessionId)
      ? nextClient
      : undefined;
  const cacheAccount =
    target.localAddress?.account ?? target.imageIdentity?.accountId ?? next?.identity.accountId;
  const cacheDevice =
    target.localAddress?.device ??
    target.imageIdentity?.sourceDeviceId ??
    next?.identity.sourceDeviceId;
  const key = JSON.stringify([next?.identity, target.engine, target.sessionId]);
  const supported =
    !!target.sessionId &&
    target.sessionId === target.sessionId.trim() &&
    target.sessionId !== "new" &&
    (target.engine === "cursor" ||
      target.engine === "claude" ||
      target.engine === "codex" ||
      target.engine === "grok" ||
      !!next);
  const hydrated = useMemo(
    () => hydratePaneState(key, cacheAccount, cacheDevice),
    [key, cacheAccount, cacheDevice],
  );
  const [state, setState] = useState<PaneState>(() => hydrated);
  const [copiedKind, setCopiedKind] = useState<"resume" | "id" | "failed" | null>(null);
  const { draft, setDraft, files, setFiles, photos, setPhotos, attachmentSend, setAttachmentSend } =
    useHubSessionDraft(sessionDrafts, key);
  const [sendingText, setSendingText] = useState(false);
  const sending = sendingText || !!attachmentSend;
  const [sendError, setSendError] = useState<string | null>(null);
  const [optimisticRows, setOptimisticRows] = useState<PaperRow[]>([]);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [openQuestion, setOpenQuestion] = useState<string>();

  const sessionGenRef = useRef(0);
  const tailInFlightRef = useRef(false);
  const earlierInFlightRef = useRef(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const composerAreaRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pinnedToBottomRef = useRef(true);
  const pendingScrollRestoreRef = useRef<SessionScrollAnchor>();
  const latestScrollAnchorRef = useRef<SessionScrollAnchor | null>(null);
  const scrollSaveRafRef = useRef<number | null>(null);
  const scrollCacheGenRef = useRef(0);
  const titleCbRef = useRef(onTitleResolved);
  titleCbRef.current = onTitleResolved;

  const pollConfigRef = useRef({
    visible,
    watch: Boolean(watchHistory || observeTail),
    found: state.found,
  });
  const current = state.key === key ? state : hydrated;
  const currentPageRef = useRef<TranscriptPage | null>(current.page);
  currentPageRef.current = current.page;
  const working =
    execution === "running" &&
    !current.error &&
    (!current.page?.codexDisplay?.status || current.page.codexDisplay.status === "running");
  const toolState = native
    ? native === "interrupted" || native === "running"
      ? native
      : "unknown"
    : !working;
  pollConfigRef.current = {
    visible,
    watch: Boolean(watchHistory || observeTail),
    found: current.found,
  };

  // E2E-safe Markdown rendering: never auto-fetch remote images; sanitize external links.
  const preview = useLocalPreview(
    visible && !target.encrypted && !!(target.localAddress || localHistory),
  );
  const markdownComponents = useMemo<Components>(
    () => ({
      img: ({ alt, src }) => {
        const label = (alt || src || "image").trim().slice(0, 120);
        return (
          <span className="next-hub__src-img-placeholder" title={src || undefined}>
            {copy.sourceRemoteImageAlt(label)}
          </span>
        );
      },
      a: ({ href, children }) => {
        const localUrl = agentLocalUrl(href);
        if (localUrl)
          return preview ? (
            <LocalLink open={preview} url={localUrl}>
              {children}
            </LocalLink>
          ) : (
            <span>{children}</span>
          );
        const path = preview && localDocument(href);
        if (path)
          return (
            <CodexDocumentLink
              key={path}
              path={path}
              language={language}
              accountId={target.localAddress?.account}
              sourceDeviceId={target.localAddress?.device}
            >
              {children}
            </CodexDocumentLink>
          );
        const safeUrl = safeExternalHref(href);
        if (!safeUrl) return <span>{children}</span>;
        return (
          <a
            href={safeUrl}
            onClick={(event) => {
              event.preventDefault();
              void invoke("open_external_url", { url: safeUrl }).catch(() => undefined);
            }}
          >
            {children}
          </a>
        );
      },
    }),
    [copy, preview, language, target.localAddress?.account, target.localAddress?.device],
  );

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      sessionGenRef.current += 1;
      clearPollTimer();
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [clearPollTimer],
  );

  // Keep bottom scroll padding synced to the composer height just like SubagentWorkspacePane.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const area = composerAreaRef.current;
    if (!body || !area) return;
    const sync = () => {
      const h = area.getBoundingClientRect().height;
      if (h > 0) body.style.setProperty("--subagent-composer-height", `${Math.ceil(h)}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(sync);
    obs.observe(area);
    return () => obs.disconnect();
  }, [readOnlyReason, draft, sendError]);

  // Measuring with height:auto temporarily frees space and can clamp scrollTop.
  // Remember the actual bottom before that reflow, even before onScroll fires.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const feed = target.engine === "claude" || target.engine === "cursor" || target.engine === "grok"
      ? feedRef.current : null;
    const atEnd = feed && feed.scrollHeight - feed.clientHeight - feed.scrollTop < 1;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 140)}px`;
    if (atEnd) feed.scrollTop = feed.scrollHeight;
  }, [draft, target.engine]);

  const scheduleNextPollRef = useRef<(gen: number) => void>(() => {});

  // Re-read once on a state change, including the final reply between polls.
  const version = JSON.stringify([key, execution, turn?.startedAt, turn?.updatedAt]);
  const latestVersion = useRef(version);
  latestVersion.current = version;
  const lastRead = useRef<string>();
  const fetchLatest = useCallback(
    async (mode: "initial" | "refresh" | "poll") => {
      if (!supported) {
        ++sessionGenRef.current;
        tailInFlightRef.current = false;
        earlierInFlightRef.current = false;
        clearPollTimer();
        setOptimisticRows([]);
        setState({ ...initialState(key), loading: false, found: false });
        return;
      }
      if (mode === "poll" && (tailInFlightRef.current || earlierInFlightRef.current)) {
        scheduleNextPollRef.current(sessionGenRef.current);
        return;
      }
      if (mode === "refresh" && (tailInFlightRef.current || earlierInFlightRef.current)) return;

      const gen = mode === "initial" ? ++sessionGenRef.current : sessionGenRef.current;
      clearPollTimer();
      tailInFlightRef.current = true;
      lastRead.current = latestVersion.current;

      let priorPageForQuery: TranscriptPage | null = currentPageRef.current;
      if (mode === "initial") {
        earlierInFlightRef.current = false;
        setOptimisticRows([]);
        setSendError(null);
        const restored = hydratePaneState(key, cacheAccount, cacheDevice);
        priorPageForQuery = restored.page;
        setState(restored);
      } else if (mode === "refresh") {
        setState((prev) =>
          prev.key === key ? { ...prev, refreshing: true, error: null } : initialState(key),
        );
      }

      let foundAfterRead: boolean | null = pollConfigRef.current.found;
      try {
        if (next) {
          const fresh = await readNextPage(next, target.sessionId);
          if (sessionGenRef.current !== gen) return;
          foundAfterRead = true;
          setState((prev) => {
            const base = prev.key === key ? prev : initialState(key);
            const previous = base.nextPage;
            const tail = fresh.events[0];
            const overlap =
              previous &&
              tail &&
              fresh.cursor &&
              previous.events.some((event) => event.eventId === tail.eventId);
            const nextPage = overlap
              ? { cursor: previous.cursor, events: mergePaperEvents(previous.events, fresh.events) }
              : fresh;
            const updated: PaneState = {
              ...base,
              nextPage,
              found: true,
              error: null,
              refreshing: false,
              loading: false,
            };
            if (cacheAccount && cacheDevice) {
              setCachedSessionView(cacheAccount, cacheDevice, key, {
                kind: "local-source",
                data: {
                  found: true,
                  resolvedEngine: updated.resolvedEngine,
                  title: updated.title,
                  cwd: updated.cwd,
                  page: updated.page,
                  nextPage,
                },
              });
            }
            return updated;
          });
          return;
        }
        const canIncremental =
          (target.engine === "claude" || target.engine === "codex") &&
          !!priorPageForQuery?.epoch &&
          priorPageForQuery.entries.length > 0;
        const query = canIncremental
          ? {
              sessionId: target.sessionId,
              engine: target.engine,
              ...incrementalContinuousQuery(target.engine, priorPageForQuery),
            }
          : {
              sessionId: target.sessionId,
              engine: target.engine,
              tail: SUBAGENT_PAGE_SIZE,
              ...continuousQuery(target.engine),
            };
        let res = await invoke<LocalTranscriptResult>(
          "session_snapshot_transcript",
          mode === "initial" && !canIncremental && "continuous" in query && query.continuous
            ? { ...query, allowPreview: true }
            : query,
        );
        if (sessionGenRef.current !== gen) return;
        if (
          res.preview &&
          res.found &&
          res.sessionId === target.sessionId &&
          toAgentEngine(res.engine) === target.engine
        ) {
          const provisional = res;
          setState((prev) =>
            prev.key !== key
              ? prev
              : {
                  ...prev,
                  resolvedEngine: provisional.engine,
                  page: { kind: "transcript", entries: provisional.entries, startIndex: 0 },
                },
          );
          res = await invoke<LocalTranscriptResult>("session_snapshot_transcript", query);
        }
        if (sessionGenRef.current !== gen) return;

        if (
          res.sessionId !== target.sessionId ||
          (res.found && toAgentEngine(res.engine) !== target.engine)
        )
          throw new Error(copy.sourceReadError);
        foundAfterRead = res.found;
        const incrementalReply = res.unchanged === true || res.incremental === true;
        const nextPage: TranscriptPage | null = res.found
          ? {
              kind: "transcript",
              before: res.before,
              epoch: res.epoch,
              codexDisplay: res.codexDisplay,
              entries: res.entries,
              startIndex: res.startIndex,
              total: res.total,
            }
          : null;

        if (res.found && res.title) {
          titleCbRef.current?.(res.title);
        }

        // Drop optimistic user rows once the transcript includes matching text.
        if (nextPage && nextPage.entries.length > 0) {
          const texts = new Set(
            nextPage.entries
              .filter((e) => e.kind === "user_text" && typeof e.text === "string")
              .map((e) => e.text!.trim()),
          );
          if (texts.size > 0) {
            setOptimisticRows((prev) => prev.filter((row) => !texts.has((row.text ?? "").trim())));
          }
        }

        setState((prev) => {
          const base = prev.key === key ? prev : initialState(key);
          if (!nextPage && base.page) {
            return { ...base, loading: false, refreshing: false, error: copy.sourceReadError };
          }
          const mergedPage = !nextPage
            ? null
            : incrementalReply && base.page
              ? applyIncrementalTranscript(base.page, res)
              : res.engine === "cursor"
                ? mergeCursorWindow(base.page, nextPage)
                : mergeTranscriptTail(base.page ?? undefined, nextPage);
          const updated: PaneState = {
            key,
            loading: false,
            loadingEarlier: base.loadingEarlier,
            refreshing: false,
            found: res.found,
            awaitingFirstMessage: res.awaitingFirstMessage,
            resolvedEngine: res.engine,
            title: res.title ?? base.title,
            cwd: res.cwd ?? base.cwd,
            page: mergedPage,
            error: null,
          };
          if (cacheAccount && cacheDevice && res.found && mergedPage) {
            setCachedSessionView(cacheAccount, cacheDevice, key, {
              kind: "local-source",
              data: {
                found: true,
                awaitingFirstMessage: res.awaitingFirstMessage,
                resolvedEngine: res.engine,
                title: updated.title,
                cwd: updated.cwd,
                page: mergedPage,
              },
            });
          }
          return updated;
        });
      } catch (err) {
        if (sessionGenRef.current !== gen) return;
        const rawCode = err instanceof Error ? err.message : "";
        if (rawCode === "unauthorized" || rawCode === "agent_account_changed") {
          clearSessionViewCache();
          setState({
            ...initialState(key),
            loading: false,
            error: rawCode,
          });
          return;
        }
        const message =
          target.engine !== "cursor" && err instanceof Error && err.message
            ? err.message
            : copy.sourceReadError;
        setState((prev) => {
          const base = prev.key === key ? prev : initialState(key);
          return {
            ...base,
            key,
            loading: false,
            refreshing: false,
            error: message,
          };
        });
      } finally {
        if (sessionGenRef.current === gen) {
          tailInFlightRef.current = false;
          // A transient miss keeps the last page. Keep its live poll too.
          if (foundAfterRead !== false || pollConfigRef.current.found === true) {
            scheduleNextPollRef.current(gen);
          }
        }
      }
    },
    [
      cacheAccount,
      cacheDevice,
      clearPollTimer,
      copy.sourceReadError,
      key,
      next,
      supported,
      target.engine,
      target.sessionId,
    ],
  );

  scheduleNextPollRef.current = (gen: number) => {
    clearPollTimer();
    const cfg = pollConfigRef.current;
    if (sessionGenRef.current !== gen || !cfg.visible || !cfg.watch || cfg.found === false) {
      return;
    }
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      if (sessionGenRef.current !== gen) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        scheduleNextPollRef.current(gen);
        return;
      }
      void fetchLatest("poll");
    }, ACTIVE_POLL_MS);
  };

  useLayoutEffect(() => {
    const boundGen = getSessionViewCacheGeneration();
    scrollCacheGenRef.current = boundGen;
    latestScrollAnchorRef.current = null;
    const saved =
      cacheAccount && cacheDevice
        ? getCachedScrollAnchor(cacheAccount, cacheDevice, "local-source", key)
        : undefined;
    if (saved && !saved.pinnedToBottom) {
      pinnedToBottomRef.current = false;
      pendingScrollRestoreRef.current = saved;
      setShowJumpLatest(true);
    } else {
      pinnedToBottomRef.current = true;
      pendingScrollRestoreRef.current = undefined;
      setShowJumpLatest(false);
    }
    return () => {
      if (scrollSaveRafRef.current !== null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollSaveRafRef.current);
        scrollSaveRafRef.current = null;
      }
      if (getSessionViewCacheGeneration() !== boundGen) return;
      if (cacheAccount && cacheDevice) {
        const anchor =
          captureScrollAnchor(feedRef.current, pinnedToBottomRef.current, "data-session-row") ??
          latestScrollAnchorRef.current;
        if (anchor) {
          setCachedScrollAnchor(cacheAccount, cacheDevice, "local-source", key, anchor);
        }
      }
    };
  }, [key, cacheAccount, cacheDevice]);

  useEffect(() => {
    void fetchLatest("initial");
  }, [fetchLatest]);

  // A larger archive can finish after the reader's short rotation retry.
  // Recheck once per visible missing session, even for an inactive tab.
  useEffect(() => {
    if (!visible || !supported || current.found !== false || current.awaitingFirstMessage ||
        (target.engine !== "claude" && target.engine !== "codex")) return;
    const timer = setTimeout(() => void fetchLatest("refresh"), ACTIVE_POLL_MS);
    return () => clearTimeout(timer);
  }, [current.awaitingFirstMessage, current.found, fetchLatest, supported, target.engine, visible]);

  // An open window has no transcript until its first message. Every read
  // replaces the state, so this keeps checking until one appears or it closes.
  useEffect(() => {
    if (!visible || !current.awaitingFirstMessage) return;
    const timer = setTimeout(() => void fetchLatest("poll"), ACTIVE_POLL_MS);
    return () => clearTimeout(timer);
  }, [current, fetchLatest, visible]);

  useEffect(() => {
    if (!visible || (!watchHistory && !observeTail) || current.found === false) {
      clearPollTimer();
      return;
    }
    if (!tailInFlightRef.current && !pollTimerRef.current) {
      scheduleNextPollRef.current(sessionGenRef.current);
    }
    return () => clearPollTimer();
  }, [clearPollTimer, current.found, observeTail, visible, watchHistory]);

  // A terminal observation can precede the next history poll. Fetch its
  // last page even if a previous read is still resolving or the tab was hidden.
  useEffect(() => {
    if (
      !visible ||
      !supported ||
      version === lastRead.current ||
      current.loading ||
      current.loadingEarlier ||
      current.refreshing
    )
      return;
    if (tailInFlightRef.current || earlierInFlightRef.current) return;
    void fetchLatest("refresh");
  }, [version, visible, supported, current, fetchLatest]);

  const effectiveEngine = current.resolvedEngine ?? target.engine;
  const codexGui = effectiveEngine === "codex";
  const agentEngine = toAgentEngine(effectiveEngine);
  // Use the transcript owner only for engines with a dedicated TUI surface.
  const terminal = agentEngine === "cursor" || agentEngine === "grok" ? agentEngine : undefined;
  const PromptRow = terminal ? "label" : Fragment;
  const normalizedEngine = (effectiveEngine ?? "").toLowerCase();
  const KNOWN_TUI_ENGINES = new Set([
    "claude",
    "cc",
    "cursor",
    "grok",
    "opencode",
    "kimi",
    "pi",
    "gemini",
    "dsh",
    "deepseek",
    "qwen",
    "glm",
  ]);
  const cli =
    !codexGui && KNOWN_TUI_ENGINES.has(normalizedEngine)
      ? resolveHubSubAgentSurface({ engine: effectiveEngine })
      : undefined;
  const rows = useMemo(() => {
    if (current.nextPage) return paperFromEvents(current.nextPage.events);
    const decoded = current.page
      ? decodeTranscriptToPaperRows(
          current.page.entries.map((entry) =>
            entry.subtype === "image_unavailable"
              ? {
                  ...entry,
                  kind: entry.kind === "image" ? "system" : entry.kind,
                  text: copy.sourceImageUnavailable,
                }
              : entry,
          ),
          current.page.startIndex,
          toolState,
          current.page.epoch &&
            (current.resolvedEngine === "cc" || current.resolvedEngine === "codex")
            ? { engine: current.resolvedEngine, sessionId: target.sessionId }
            : undefined,
        )
      : [];
    const compact = terminal ? terminalHistoryRows(decoded, terminal)
      : cli ? decoded : collapseAdjacentTools(decoded, codexGui);
    // An open panel already shows this question. One question appears once.
    const shown = openQuestion ? compact.filter((row) => row.questionItemId !== openQuestion) : compact;
    return current.found && optimisticRows.length > 0 ? [...shown, ...optimisticRows] : shown;
  }, [
    current.nextPage,
    current.page,
    current.found,
    cli,
    terminal,
    codexGui,
    optimisticRows,
    openQuestion,
    current.resolvedEngine,
    target.sessionId,
    toolState,
    copy.sourceImageUnavailable,
  ]);

  const position = useRef<{ height: number; top: number; id?: string; y?: number }>();
  function capturePosition() {
    const el = feedRef.current;
    if (!el || pinnedToBottomRef.current) return;
    const top = el.getBoundingClientRect().top;
    const row = Array.from(el.querySelectorAll<HTMLElement>("[data-session-row]")).find(
      (item) => item.getBoundingClientRect().bottom > top,
    );
    position.current = {
      height: el.scrollHeight,
      top: el.scrollTop,
      id: row?.dataset.sessionRow,
      y: row?.getBoundingClientRect().top,
    };
  }
  useLayoutEffect(() => {
    const el = feedRef.current;
    const before = position.current;
    position.current = undefined;
    if (!el || !visible) return;
    const restore = pendingScrollRestoreRef.current;
    if (before && el.scrollTop === before.top) {
      const row = Array.from(el.querySelectorAll<HTMLElement>("[data-session-row]")).find(
        (item) => item.dataset.sessionRow === before.id,
      );
      el.scrollTop +=
        row && before.y !== undefined
          ? row.getBoundingClientRect().top - before.y
          : el.scrollHeight - before.height;
    } else if (restore && rows.length > 0) {
      pendingScrollRestoreRef.current = undefined;
      restoreScrollAnchor(el, restore, "data-session-row");
      latestScrollAnchorRef.current = captureScrollAnchor(el, false, "data-session-row") ?? restore;
    } else if (pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [rows, key, visible]);

  const loadEarlier = useCallback(async () => {
    const page = current.page;
    const cursor = current.nextPage?.cursor;
    if (
      earlierInFlightRef.current ||
      tailInFlightRef.current ||
      (!cursor && (!page || (!page.before && page.startIndex <= 0)))
    )
      return;
    const gen = sessionGenRef.current;
    earlierInFlightRef.current = true;
    // Capture only when the response arrives. The user can scroll during the read.

    setState((prev) => (prev.key === key ? { ...prev, loadingEarlier: true, error: null } : prev));
    try {
      if (next && cursor) {
        const earlier = await readNextPage(next, target.sessionId, cursor);
        if (sessionGenRef.current !== gen) return;
        capturePosition();
        setState((prev) => {
          if (prev.key !== key || !prev.nextPage) return prev;
          const mergedNextPage = {
            ...earlier,
            events: mergePaperEvents(earlier.events, prev.nextPage.events),
          };
          if (cacheAccount && cacheDevice) {
            setCachedSessionView(cacheAccount, cacheDevice, key, {
              kind: "local-source",
              data: {
                found: true,
                resolvedEngine: prev.resolvedEngine,
                title: prev.title,
                cwd: prev.cwd,
                page: prev.page,
                nextPage: mergedNextPage,
              },
            });
          }
          return {
            ...prev,
            loadingEarlier: false,
            nextPage: mergedNextPage,
          };
        });
      } else if (page && current.resolvedEngine) {
        const fromIndex = Math.max(0, page.startIndex - SUBAGENT_PAGE_SIZE);
        const limit = page.startIndex - fromIndex;
        const res = await invoke<LocalTranscriptResult>("session_snapshot_transcript", {
          sessionId: target.sessionId,
          engine: current.resolvedEngine,
          ...(page.before ? { before: page.before } : { fromIndex, limit }),
          ...continuousQuery(current.resolvedEngine, page),
        });
        if (sessionGenRef.current !== gen) return;
        if (
          !res.found ||
          res.engine !== current.resolvedEngine ||
          res.sessionId !== target.sessionId
        )
          throw new Error(copy.sourceReadError);
        if (
          page.before
            ? res.before &&
              (res.before.inode !== page.before.inode || res.before.offset >= page.before.offset)
            : res.epoch !== page.epoch ||
              res.startIndex >= page.startIndex ||
              res.startIndex + res.entries.length !== page.startIndex
        )
          throw new Error(copy.sourceReadError);
        capturePosition();
        setState((prev) => {
          if (prev.key !== key || !prev.page) return prev;
          if (page.before) {
            const entries = [...res.entries, ...prev.page.entries];
            const mergedPage = { ...prev.page, before: res.before, entries, total: entries.length };
            if (cacheAccount && cacheDevice) {
              setCachedSessionView(cacheAccount, cacheDevice, key, {
                kind: "local-source",
                data: {
                  found: true,
                  resolvedEngine: prev.resolvedEngine,
                  title: prev.title,
                  cwd: prev.cwd,
                  page: mergedPage,
                },
              });
            }
            return {
              ...prev,
              loadingEarlier: false,
              page: mergedPage,
            };
          }
          const earlierPage: TranscriptPage = {
            kind: "transcript",
            epoch: res.epoch,
            entries: res.entries as CCTranscriptEntry[],
            startIndex: res.startIndex,
            total: res.total,
          };
          const mergedPage = safePrependTranscript(prev.page, earlierPage);
          const nextTitle = prev.title ?? res.title;
          const nextCwd = prev.cwd ?? res.cwd;
          if (cacheAccount && cacheDevice) {
            setCachedSessionView(cacheAccount, cacheDevice, key, {
              kind: "local-source",
              data: {
                found: true,
                resolvedEngine: prev.resolvedEngine,
                title: nextTitle,
                cwd: nextCwd,
                page: mergedPage,
              },
            });
          }
          return {
            ...prev,
            loadingEarlier: false,
            title: nextTitle,
            cwd: nextCwd,
            page: mergedPage,
          };
        });
      }
    } catch (err) {
      if (sessionGenRef.current !== gen) return;
      const message =
        target.engine !== "cursor" && err instanceof Error && err.message
          ? err.message
          : copy.sourceReadError;
      setState((prev) =>
        prev.key === key ? { ...prev, loadingEarlier: false, error: message } : prev,
      );
    } finally {
      if (sessionGenRef.current === gen) {
        earlierInFlightRef.current = false;
      }
    }
  }, [
    copy.sourceReadError,
    current.nextPage,
    next,
    current.page,
    current.resolvedEngine,
    key,
    target.engine,
    target.sessionId,
  ]);

  const hasEarlier =
    !!current.nextPage?.cursor ||
    Boolean(current.page && (current.page.before || current.page.startIndex > 0));
  // Fetch contiguous pages without asking the reader to keep reaching the top.
  // Yield between batches. A poll in progress publishes a new state when it
  // settles, so it can't permanently swallow the next page.
  useEffect(() => {
    if (!visible || !hasEarlier || current.loadingEarlier || current.refreshing || current.error)
      return;
    const timer = setTimeout(() => void loadEarlier(), 16);
    return () => clearTimeout(timer);
  }, [current, hasEarlier, loadEarlier, visible]);

  const copyText = useCallback(async (text: string, kind: "resume" | "id") => {
    const gen = sessionGenRef.current;
    let result: typeof kind | "failed" = kind;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      result = "failed";
    }
    if (gen !== sessionGenRef.current) return;
    setCopiedKind(result);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedKind(null), COPIED_FLASH_MS);
  }, []);

  const effectiveReadOnly: LocalSourceReadOnlyReason =
    readOnlyReason ??
    (next || !onSendMessage || !current.found || current.error ? "unavailable" : null);
  const local = !!target.localAddress && !target.encrypted && !effectiveReadOnly;
  const localCodex =
    local && codexGui && target.engine === "codex" && nativePlatform() === "darwin";
  const display = localCodex ? current.page?.codexDisplay : undefined;
  const control = useCodexControl(
    visible && !!display,
    { ...target.localAddress, sessionId: target.sessionId },
    display,
  );
  const picker = (kind: "permissions" | "model") =>
    (display?.applied || control.value || (kind === "model" && control.key)) && (
      <CodexPicker
        key={control.key + kind}
        kind={kind}
        language={language}
        control={control}
        applied={display?.applied}
        disabled={sending}
      />
    );
  const attachments = useLocalAgentAttachments(
    language,
    photos,
    setPhotos,
    files,
    setFiles,
    local,
    localCodex,
    sending,
  );
  const drop = useAgentDrop(language, key, local && visible && !sending, (picked) => {
    attachments.add(picked);
    textareaRef.current?.focus({ preventScroll: true });
  });
  const hasAttachments = !!(files.length || photos.length);
  const codexTurn = control.value?.turnId;
  const commandNeedsMenu = !!control.key && codexCommandNeedsMenu(draft);
  const sendLabel = codexTurn ? desktopI18n(language).t("workspace.codex.queueNext") : copy.sendLabel;
  const canSubmit =
    !sending &&
    !control.blocked &&
    !commandNeedsMenu &&
    (hasAttachments ? local && (!photos.length || localCodex) : !!draft.trim());

  // A tab may unmount while an attachment is being read or forwarded. Reopening it
  // observes the original promise, never a second send of that draft.
  useEffect(() => {
    if (!attachmentSend) return;
    let current = true;
    void attachmentSend.then((error) => {
      if (!current) return;
      setAttachmentSend(undefined);
      if (error === null) {
        setFiles([]);
        setPhotos([]);
        setDraft("");
        void fetchLatest("refresh");
      } else {
        setSendError(
          error.startsWith("drop_") || error === "file_unavailable"
            ? dropFailureCaption(error, language)
            : desktopI18n(language).t(
                "hub-workspace.deliveryUnconfirmedCheckTheSessionFolderOrOccupancy",
              ),
        );
      }
    });
    return () => {
      current = false;
    };
  }, [attachmentSend, fetchLatest, language, setPhotos, setFiles, setDraft, setAttachmentSend]);

  const questions = codexGui && target.engine === "codex" && !effectiveReadOnly
    ? current.page?.codexDisplay?.questions : undefined;
  const paused = useNewTasksPaused();
  const answerTurn = localCodex && !control.blocked && questions?.turnId && questions.turnId === codexTurn
    ? questions.turnId : undefined;
  async function sendAnswer(text: string) {
    if (!onSendMessage) throw new Error("session_unavailable");
    if (newTasksPaused() && !answerTurn) throw new Error("update_required");
    await onSendMessage(text, { cwd: current.cwd, engine: "codex", ...(newTasksPaused() && { questionTurnId: answerTurn }) });
    void fetchLatest("refresh");
  }

  async function handleSend() {
    const text = draft.trim();
    if (!canSubmit || !onSendMessage || effectiveReadOnly) return;
    if (newTasksPaused()) return setSendError(desktopI18n(language).t("text.updateNewTasksPaused"));
    attachments.setError(undefined);
    setSendError(null);
    pinnedToBottomRef.current = true;
    const meta = {
      cwd: current.cwd,
      engine: toAgentEngine(current.resolvedEngine ?? target.engine) ?? target.engine,
    };
    if (hasAttachments) {
      setAttachmentSend(
        onSendMessage(text, { ...meta, photos, files }).then(
          () => null,
          (err) => (err instanceof Error ? err.message : "delivery_unconfirmed"),
        ),
      );
      return;
    }
    setSendingText(true);
    const optimisticId = `local-send-${Date.now()}`;
    setOptimisticRows((prev) => [...prev, { id: optimisticId, role: "user", text }]);
    setDraft("");
    try {
      await onSendMessage(text, meta);
      void fetchLatest("refresh");
    } catch (err) {
      setOptimisticRows((prev) => prev.filter((row) => row.id !== optimisticId));
      setDraft((prev) => (prev ? prev : text));
      setSendError(err instanceof Error && err.message ? err.message : copy.sourceSendFailed);
    } finally {
      setSendingText(false);
    }
  }

  useCodexColumn(codexGui, feedRef);
  const resumeCmd = useMemo(
    // Claude cannot resume a session it has not saved yet.
    () => current.awaitingFirstMessage ? null : resumeCommandForSource(effectiveEngine, target.sessionId),
    [current.awaitingFirstMessage, effectiveEngine, target.sessionId],
  );
  const readError =
    current.error === "transcript_session_mismatch" || current.error === "ambiguous_session"
      ? desktopI18n(language).t("hub-workspace.sessionChanged")
      : current.error;
  const displayTitle = target.displayTitle || current.title || target.fallbackTitle;
  const projectLabel = current.cwd ? projectName(current.cwd) : null;
  useCodexComposerFocus(codexGui && visible && !effectiveReadOnly, key, textareaRef);
  const subtitleParts = [
    target.engineLabel,
    projectLabel,
    current.found && copy.sourceLocalDirectBadge,
  ].filter(Boolean);
  const refresh = supported && (
    <button
      type="button"
      className={workspaceControls ? "hub-proto-icon" : "ctl ctl--sm ctl--icon"}
      onClick={() => void fetchLatest("refresh")}
      disabled={current.loading || current.refreshing || current.loadingEarlier}
      title={
        workspaceControls ? [copy.sourceRefresh, ...subtitleParts].join(" · ") : copy.sourceRefresh
      }
      aria-label={copy.sourceRefresh}
    >
      <Icon
        name="refresh"
        size={15}
        className={current.refreshing ? "subagent-pane__refreshing" : undefined}
      />
    </button>
  );
  const copyKind = resumeCmd ? "resume" : "id";
  const copyLabel = resumeCmd ? copy.sourceCopyResume : copy.sourceCopyId;
  const copyValue = resumeCmd ?? target.sessionId;
  const copied = copiedKind === copyKind;
  const copyInMenu = workspaceControls?.options !== undefined;
  const copyAction = (
    <button
      type="button"
      className={
        copyInMenu
          ? "hub-proto-control hub-source-copy"
          : workspaceControls
            ? "hub-proto-icon"
            : "ctl ctl--sm ctl--icon"
      }
      disabled={!copyValue}
      onClick={() => void copyText(copyValue, copyKind)}
      title={`${copyLabel}: ${copyValue}`}
      aria-label={!copyInMenu && copied ? copy.sourceCopied : copyLabel}
    >
      <Icon name={copied ? "check" : resumeCmd ? "terminal" : "copy"} size={15} />
      {copyInMenu && (
        <>
          <span className="hub-proto-grow">{copyLabel}</span>
          <span role="status">
            {copied ? copy.sourceCopied : copiedKind === "failed" ? copy.sourceCopyFailed : ""}
          </span>
        </>
      )}
    </button>
  );
  const openOriginalAction = current.nextPage && onOpenOriginal && (
    <button
      type="button"
      className={workspaceControls ? "hub-proto-pill-btn" : "ctl ctl--sm"}
      onClick={onOpenOriginal}
    >
      {copy.openSource}
    </button>
  );

  const imageIdentity = target.imageIdentity ?? (target.localAddress && {
    accountId: target.localAddress.account, sourceDeviceId: target.localAddress.device,
  });
  const sameComputer = !next || (next.identity.accountId === imageIdentity?.accountId &&
    next.identity.sourceDeviceId === imageIdentity?.sourceDeviceId);
  return (
    <ReplyImageProvider
      value={
        visible && imageIdentity && sameComputer && !target.encrypted
          ? { ...imageIdentity, sessionId: target.sessionId, cwd: current.cwd }
          : null
      }
    >
      <LocalPreview.Provider value={preview}>
        <section
          {...drop.handlers}
          className="subagent-pane next-hub__source-pane"
          aria-label={displayTitle}
          data-transcript={codexGui ? "codex-gui" : cli?.id}
        >
          {drop.overlay}
          {drop.notice}
          {workspaceControls ? (
            <>
              {workspaceControls.toolbar &&
                createPortal(
                  <>
                    {openOriginalAction}
                    {refresh}
                    {!copyInMenu && copyValue && copyAction}
                    {!copyInMenu && (copied || copiedKind === "failed") && (
                      <span className="sr-only" role="status">
                        {copied ? copy.sourceCopied : copy.sourceCopyFailed}
                      </span>
                    )}
                  </>,
                  workspaceControls.toolbar,
                )}
              {workspaceControls.options &&
                copyValue &&
                createPortal(copyAction, workspaceControls.options)}
            </>
          ) : (
            <header className="subagent-pane__header next-hub__source-header">
              <div className="subagent-pane__identity">
                {agentEngine && <EngineLogo engine={agentEngine} size={16} />}
                <div>
                  <strong title={displayTitle}>{displayTitle}</strong>
                  <span className="next-hub__source-sub" title={current.cwd ?? target.sessionId}>
                    {subtitleParts.join(" · ")}
                  </span>
                </div>
              </div>
              <div className="subagent-pane__actions">
                {openOriginalAction}
                {refresh}
                {copyAction}
              </div>
            </header>
          )}

          <div className="subagent-pane__body" ref={bodyRef}>
            <div
              ref={feedRef}
              className="subagent-pane__scroll"
              tabIndex={0}
              aria-label={displayTitle}
              onScroll={(e) => {
                const el = e.currentTarget;
                const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
                pinnedToBottomRef.current = atBottom;
                pendingScrollRestoreRef.current = undefined;
                if (cacheAccount && cacheDevice) {
                  latestScrollAnchorRef.current = {
                    pinnedToBottom: atBottom,
                    scrollTop: el.scrollTop,
                  };
                  const boundGen = scrollCacheGenRef.current;
                  if (scrollSaveRafRef.current === null && typeof requestAnimationFrame === "function") {
                    scrollSaveRafRef.current = requestAnimationFrame(() => {
                      scrollSaveRafRef.current = null;
                      if (getSessionViewCacheGeneration() !== boundGen) return;
                      const captured =
                        captureScrollAnchor(feedRef.current, pinnedToBottomRef.current, "data-session-row") ??
                        latestScrollAnchorRef.current;
                      if (captured) {
                        latestScrollAnchorRef.current = captured;
                        setCachedScrollAnchor(
                          cacheAccount,
                          cacheDevice,
                          "local-source",
                          key,
                          captured,
                        );
                      }
                    });
                  }
                }
                setShowJumpLatest(!atBottom && rows.length > 0);
              }}
            >
              <div className="paper-transcript subagent-pane__messages">
                {current.loadingEarlier && (
                  <span className="subagent-pane__earlier" role="status">
                    {copy.sourceLoadingEarlier}
                  </span>
                )}

                {current.loading && !current.page && (
                  <p className="subagent-pane__note" role="status">
                    {copy.sourceLoading}
                  </p>
                )}

                {!current.loading && current.error && !current.page && !current.nextPage && (
                  <div className="next-hub__src-empty" role="alert">
                    <Icon name="circle-alert" size={20} />
                    <strong>{copy.sourceReadError}</strong>
                    {readError !== copy.sourceReadError && <p>{readError}</p>}
                    <div className="next-hub__src-empty-actions">
                      <button
                        type="button"
                        className="next-hub__pill-btn"
                        onClick={() => void fetchLatest("refresh")}
                      >
                        <Icon name="refresh-cw" size={13} />
                        <span>{copy.sourceRefresh}</span>
                      </button>
                      {resumeCmd && (
                        <button
                          type="button"
                          className="next-hub__subtle-btn"
                          onClick={() => void copyText(resumeCmd, "resume")}
                        >
                          <Icon name={copiedKind === "resume" ? "check" : "terminal"} size={13} />
                          <span>
                            {copiedKind === "resume" ? copy.sourceCopied : copy.sourceCopyResume}
                          </span>
                        </button>
                      )}
                      {onOpenAgentControl && (
                        <button
                          type="button"
                          className="next-hub__subtle-btn"
                          onClick={onOpenAgentControl}
                        >
                          <span>{copy.sourceOpenAgents}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {!current.loading &&
                  !current.error &&
                  current.found === false &&
                  !current.awaitingFirstMessage && (
                    <div className="next-hub__src-empty">
                      {cli ? (
                        <div className="next-hub__tui-empty-head">
                          <strong>{cli.cliName}</strong>
                          <span className="next-hub__tui-empty-cmd">{cli.cliCommand}</span>
                        </div>
                      ) : (
                        <Icon name="circle-alert" size={20} />
                      )}
                      <strong>
                        {supported ? copy.sourceNotFoundTitle : copy.sourceMessagesUnavailable}
                      </strong>
                      {supported && <p>{copy.sourceNotFoundBody}</p>}
                      <div className="next-hub__src-empty-actions">
                        {onOpenOriginal && (
                          <button
                            type="button"
                            className="next-hub__pill-btn"
                            onClick={onOpenOriginal}
                          >
                            {copy.openSource}
                          </button>
                        )}
                        {supported && (
                          <button
                            type="button"
                            className="next-hub__pill-btn"
                            disabled={current.refreshing}
                            onClick={() => void fetchLatest("refresh")}
                          >
                            <Icon name="refresh-cw" size={13} />
                            <span>{copy.sourceRefresh}</span>
                          </button>
                        )}
                        {resumeCmd && (
                          <button
                            type="button"
                            className="next-hub__pill-btn"
                            onClick={() => void copyText(resumeCmd, "resume")}
                          >
                            <Icon name={copiedKind === "resume" ? "check" : "terminal"} size={13} />
                            <span>
                              {copiedKind === "resume" ? copy.sourceCopied : copy.sourceCopyResume}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="next-hub__subtle-btn"
                          disabled={!target.sessionId}
                          onClick={() => void copyText(target.sessionId, "id")}
                        >
                          <Icon name={copiedKind === "id" ? "check" : "copy"} size={13} />
                          <span>{copiedKind === "id" ? copy.sourceCopied : copy.sourceCopyId}</span>
                        </button>
                        {onOpenAgentControl && (
                          <button
                            type="button"
                            className="next-hub__subtle-btn"
                            onClick={onOpenAgentControl}
                          >
                            <span>{copy.sourceOpenAgents}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                {!current.loading &&
                  (current.awaitingFirstMessage || current.found === true) &&
                  rows.length === 0 && (
                    <p className="subagent-pane__note" role="status">
                      {copy.sourceEmptyTitle} — {copy.sourceEmptyBody}
                    </p>
                  )}

                {cli && !current.loading && current.found === true && rows.length > 0 && (
                  <TuiSessionBanner surface={cli} cwd={current.cwd} />
                )}

                <TranscriptRows
                  key={JSON.stringify([key, current.page?.epoch])}
                  rows={rows}
                  scroller={feedRef}
                  follow={pinnedToBottomRef}
                >
                  {(row, index) => (
                    <SourceMessageRow
                      key={row.id}
                      row={row}
                      sessionId={target.sessionId}
                      language={language}
                      active={working}
                      codexGui={codexGui}
                      claudeCode={cli?.id === "claude-tui"}
                      terminal={terminal}
                      surfaceId={cli?.id}
                      responseEnd={
                        row.role === "assistant" &&
                        (rows[index + 1]?.role === "user" ||
                          (index === rows.length - 1 && !working))
                      }
                      copy={copy}
                      markdownComponents={markdownComponents}
                    />
                  )}
                </TranscriptRows>

                {!current.loading && current.found === true && native === "waiting" && (
                  <HubSignals language={language} attention="attention" />
                )}
                {!current.loading &&
                  current.found === true &&
                  working &&
                  (control.value ?? control.last)?.active?.effort !== "persistent" &&
                  !(codexGui && rows.at(-1)?.toolStatus === "running") && (
                    <LiveStatusRow
                      codexThinking={
                        codexGui
                          ? desktopI18n(language).t("workspace.subagentWorkspacePane.codexThinking")
                          : undefined
                      }
                      visualOnly={cli?.id !== "claude-tui"}
                      label={copy.sourceWorkingLabel(target.engineLabel)}
                      startedAt={turn?.startedAt ?? null}
                    />
                  )}
              </div>
            </div>

            <div className="composer-area subagent-pane__composer-area" ref={composerAreaRef}>
              {showJumpLatest && (
                <button
                  className="ctl ctl--icon paper-scroll-latest"
                  type="button"
                  aria-label={copy.sourceJumpToLatest}
                  title={copy.sourceJumpToLatest}
                  onClick={() => {
                    const el = feedRef.current;
                    pinnedToBottomRef.current = true;
                    pendingScrollRestoreRef.current = undefined;
                    if (el) el.scrollTop = el.scrollHeight;
                    if (cacheAccount && cacheDevice) {
                      const bottomAnchor = { pinnedToBottom: true, scrollTop: el?.scrollHeight ?? 0 };
                      latestScrollAnchorRef.current = bottomAnchor;
                      setCachedScrollAnchor(cacheAccount, cacheDevice, "local-source", key, bottomAnchor);
                    }
                    setShowJumpLatest(false);
                  }}
                >
                  <Icon name="chevron" size={14} />
                </button>
              )}

              {current.error && (current.page || current.nextPage) && (
                <div className="subagent-pane__notice">
                  <Icon name="alertCircle" size={14} />
                  <span role="status">{readError}</span>
                  <button
                    type="button"
                    className="ctl ctl--sm"
                    onClick={() => void fetchLatest("refresh")}
                  >
                    {copy.sourceRefresh}
                  </button>
                </div>
              )}

              {local && attachments.error && (
                <p role="alert" className="subagent-pane__error">
                  {attachments.error}
                </p>
              )}
              {native !== "waiting" && <CodexWorking control={control} language={language} />}
              {commandNeedsMenu && <p role="status" className="subagent-pane__error">
                {desktopI18n(language).t("workspace.codex.commandMenu")}
              </p>}
              {control.error && (
                <p role="alert" className="subagent-pane__error">
                  {desktopI18n(language).t(control.error === "interrupt"
                    ? "workspace.subagentWorkspacePane.theInterruptionIsUnconfirmedRefreshTheSession"
                    : "workspace.codex.outOfSync")}
                  <button type="button" onClick={control.refresh}>
                    {desktopI18n(language).t("text.retry")}
                  </button>
                </p>
              )}
              {sendError && (
                <p role="alert" className="subagent-pane__error">
                  {sendError}
                </p>
              )}

              {questions && (
                <CodexQuestionPanel
                  key={JSON.stringify([key, questions.itemId])}
                  batch={questions}
                  sessionId={target.sessionId}
                  language={language}
                  disabled={sending || (paused && !answerTurn)}
                  onSend={sendAnswer}
                  onOpenChange={setOpenQuestion}
                />
              )}
              {effectiveReadOnly ? (
                <div className="paper-composer subagent-pane__composer--readonly" role="status">
                  <div className="subagent-pane__readonly">
                    <Icon
                      name={effectiveReadOnly === "unavailable" ? "info" : "privacy"}
                      size={15}
                    />
                    <span>
                      {effectiveReadOnly === "cloud_e2e"
                        ? copy.sourceReadOnlyCloud
                        : effectiveReadOnly === "status_only"
                          ? copy.sourceReadOnlyStatusOnly
                          : !resumeCmd
                            ? copy.sourceViewOnly
                            : copy.sourceReadOnlyUnavailable}
                    </span>
                  </div>
                </div>
              ) : (
                <form
                  className="paper-composer"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSend();
                  }}
                  onMouseDown={(event) => {
                    if (event.button !== 0 || !(event.target instanceof Element)) return;
                    if (
                      event.target === event.currentTarget ||
                      event.target.classList.contains("composer-toolbar") ||
                      event.target.classList.contains("composer-controls") ||
                      event.target.classList.contains("composer-spacer")
                    ) {
                      event.preventDefault();
                      textareaRef.current?.focus();
                    }
                  }}
                >
                  {attachments.previews}
                  <PromptRow>
                    {cli && (
                      <span className="session-prompt" aria-hidden="true">
                        {cli.promptGlyph}
                      </span>
                    )}
                    <textarea
                      ref={textareaRef}
                      data-dictation-context={target.sessionId}
                      rows={1}
                      aria-label={copy.sourceComposerPlaceholder(target.engineLabel)}
                      placeholder={
                        codexGui
                          ? desktopI18n(language).t(
                              codexTurn ? "workspace.codex.queueNext" : "workspace.subagentWorkspacePane.codexPlaceholder",
                            )
                          : copy.sourceComposerPlaceholder(target.engineLabel)
                      }
                      value={draft}
                      disabled={sending}
                      onChange={(event) => setDraft(event.target.value)}
                      onPaste={(event) => {
                        if (!local) return;
                        const files = Array.from(event.clipboardData.files);
                        if (!files.length) return;
                        event.preventDefault();
                        attachments.add(files);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.shiftKey ||
                          event.nativeEvent.isComposing
                        )
                          return;
                        event.preventDefault();
                        void handleSend();
                      }}
                    />
                  </PromptRow>
                  <div className="composer-toolbar">
                    <div className="composer-controls">
                      {attachments.button}
                      {picker("permissions")}
                      {!codexGui && (
                        <span className="subagent-pane__engine-chip">
                          {agentEngine && <EngineLogo engine={agentEngine} size={14} />}
                          <span>{target.engineLabel}</span>
                        </span>
                      )}
                      {sending && (
                        <span className="subagent-pane__operation" role="status">
                          {copy.sourceSending}
                        </span>
                      )}
                    </div>
                    <span className="composer-spacer" />
                    <div className="composer-actions">
                      {picker("model")}
                      <ComposerDictationButton
                        language={language}
                        disabled={sending}
                        onFocusInput={() => textareaRef.current?.focus()}
                        onInsertText={(text) => {
                          const field = textareaRef.current;
                          let nextCaret = 0;
                          setDraft((prev) => {
                            const result = insertTextAtTextareaSelection(field, prev, text);
                            nextCaret = result.caret;
                            return result.value;
                          });
                          requestAnimationFrame(() => {
                            const targetEl = textareaRef.current;
                            if (!targetEl) return;
                            targetEl.focus();
                            try {
                              targetEl.setSelectionRange(nextCaret, nextCaret);
                            } catch {
                              /* ignore */
                            }
                          });
                        }}
                      />
                      {codexTurn && control.value && (
                        <button type="button" className="send-button composer-stop ctl ctl--icon"
                          title={desktopI18n(language).t("workspace.tool.title.interrupt_agent")}
                          aria-label={desktopI18n(language).t("workspace.tool.title.interrupt_agent")}
                          disabled={control.pending}
                          onClick={() => control.value && void control.run({
                            action: "interrupt", turnId: codexTurn, epoch: control.value.epoch,
                          })}>
                          <span className="composer-stop__square" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        className="send-button ctl ctl--icon"
                        type="submit"
                        hidden={!!codexTurn && !hasAttachments && !draft.trim()}
                        disabled={!canSubmit}
                        aria-label={sendLabel}
                        title={sendLabel}
                      >
                        <Icon name="send" size={16} />
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </div>
          </div>
        </section>
      </LocalPreview.Provider>
    </ReplyImageProvider>
  );
}
