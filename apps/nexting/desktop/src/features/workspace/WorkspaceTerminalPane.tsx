import { agentTerminalTheme, managedTerminalColors } from "../../../../../../shared/managed-pty/src/terminal-colors";
import { createPortal } from "react-dom";
import { useTerminalImageDrop } from "./TerminalImageDrop";
import { localLinks } from "./agent-links";
import { useLocalPreview } from "./AgentLinks";
import { managedEngine } from "../../../electron/shared/ide-session";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import {
  stripViewerQueryReplies,
  type WorkspaceObservedAgent,
  type WorkspaceTerminalAttachMode,
  type WorkspaceTerminalEvent,
  type WorkspaceTerminalOscState,
  type WorkspaceTerminalSnapshot,
} from "../../../electron/shared/workspace-panels";
import type { ILink, ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "./agent-terminal-font.css";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  type Ref,
  useMemo,
  useRef,
  useState,
} from "react";
import Icon from "../../app/Icon";
import IconButton from "../../app/ui/IconButton";
import { invoke, listen } from "../../lib/native";
import { nativePlatform } from "../../lib/native-platform";
import type { Language } from "../../lib/l10n";
import { pathBase } from "./sidebar-model";
import {
  isFolderTerminalError,
  normalizeTerminalErrorCode,
  terminalErrorMessageKey,
} from "./workspace-terminal-errors";

function rgbToHex(color: string, fallback: string): string {
  const trimmed = color.trim();
  if (!trimmed || trimmed === "transparent" || trimmed === "rgba(0, 0, 0, 0)") return fallback;
  if (trimmed.startsWith("#")) return trimmed;
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
  if (!m) return fallback;
  const hex = [Number(m[1]), Number(m[2]), Number(m[3])]
    .map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0"))
    .join("");
  return `#${hex}`;
}

// Preserve each CLI's ANSI and true-colour output while giving every engine its
// own native terminal backdrop & accent palette in both dark and light themes.
const AGENT_DARK_BASE: ITheme = {
  background: "#161618",
  foreground: "#e7e5e4",
  cursor: "#e7e5e4",
  cursorAccent: "#161618",
  selectionBackground: "rgba(255, 255, 255, 0.18)",
  black: "#1d1f21",
  red: "#f26d78",
  green: "#97b406",
  yellow: "#f0c674",
  blue: "#7aa6da",
  magenta: "#c397d8",
  cyan: "#70c0b1",
  white: "#d4d4d8",
  brightBlack: "#71717a",
  brightRed: "#f87171",
  brightGreen: "#b9ca4a",
  brightYellow: "#fbbf24",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#fafafa",
};
const AGENT_LIGHT_BASE: ITheme = {
  background: "#fafafa",
  foreground: "#27272a",
  cursor: "#27272a",
  cursorAccent: "#fafafa",
  selectionBackground: "#bfceff",
  black: "#27272a",
  red: "#cf222e",
  green: "#458516",
  yellow: "#9a6700",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#d9383a",
  brightGreen: "#1a7f37",
  brightYellow: "#825600",
  brightBlue: "#2563eb",
  brightMagenta: "#9333ea",
  brightCyan: "#0e7490",
  brightWhite: "#e4e4e7",
};

const AGENT_ENGINE_DARK_OVERRIDES: Record<string, Partial<ITheme>> = {
  codex: {
    background: "#181818",
    foreground: "#eceff4",
    cursor: "#eceff4",
    cursorAccent: "#181818",
  },
  claude: {
    background: "#161618",
    foreground: "#e7e5e4",
    cursor: "#d97757",
    cursorAccent: "#161618",
  },
  cursor: {
    background: "#121215",
    foreground: "#e4e4e9",
    cursor: "#818cf8",
    cursorAccent: "#121215",
  },
  grok: {
    background: "#000000",
    foreground: "#e0e0e0",
    cursor: "#5c9cf5",
    cursorAccent: "#000000",
  },
  opencode: {
    background: "#0a0a0a",
    foreground: "#ececf1",
    cursor: "#5c9cf5",
    cursorAccent: "#0a0a0a",
  },
  kimi: {
    background: "#1a1e24",
    foreground: "#e6edf3",
    cursor: "#58a6ff",
    cursorAccent: "#1a1e24",
  },
  pi: { background: "#18181b", foreground: "#e2e3e6", cursor: "#b87fd6", cursorAccent: "#18181b" },
  gemini: {
    background: "#000000",
    foreground: "#ffffff",
    cursor: "#87afff",
    cursorAccent: "#000000",
  },
  dsh: { background: "#0f131b", foreground: "#e6ecf8", cursor: "#60a5fa", cursorAccent: "#0f131b" },
};

const AGENT_ENGINE_LIGHT_OVERRIDES: Record<string, Partial<ITheme>> = {
  codex: {
    background: "#ffffff",
    foreground: "#1a1c1f",
    cursor: "#1a1c1f",
    cursorAccent: "#ffffff",
  },
  claude: {
    background: "#fafafa",
    foreground: "#27272a",
    cursor: "#b85332",
    cursorAccent: "#fafafa",
  },
  cursor: {
    background: "#f8f8fa",
    foreground: "#222430",
    cursor: "#475bbd",
    cursorAccent: "#f8f8fa",
  },
  grok: {
    background: "#ffffff",
    foreground: "#18181b",
    cursor: "#2563eb",
    cursorAccent: "#ffffff",
  },
  opencode: {
    background: "#ffffff",
    foreground: "#1c1d22",
    cursor: "#2563eb",
    cursorAccent: "#ffffff",
  },
  kimi: {
    background: "#f7f9fc",
    foreground: "#1b2230",
    cursor: "#2563eb",
    cursorAccent: "#f7f9fc",
  },
  pi: { background: "#ffffff", foreground: "#42444a", cursor: "#893aa8", cursorAccent: "#ffffff" },
  gemini: {
    background: "#ffffff",
    foreground: "#000000",
    cursor: "#005faf",
    cursorAccent: "#ffffff",
  },
  dsh: { background: "#f6f8fc", foreground: "#1b2333", cursor: "#2f54eb", cursorAccent: "#f6f8fc" },
};

const agentFont = {
  fontSize: 13,
  lineHeight: 1,
  fontFamily: '"Nexting Terminal Mono", "Nexting Terminal Symbols", Menlo, "PingFang SC", monospace',
  drawBoldTextInBrightColors: false,
};
const shellFont = { fontSize: 12, lineHeight: 1.4, fontFamily: "SFMono-Regular, Menlo, Consolas, monospace" };

// Full-screen TUIs can paint their own canvas. Extend that color through
// the fractional cells left by grid fitting, without changing xterm's palette.
function followAgentCanvas(term: Terminal, host: HTMLElement) {
  const stage = host.parentElement!;
  // xterm applies live OSC 11/111 changes here. Mirror the resolved colour into
  // the padding too, without parsing escape sequences or answering queries twice.
  const scroll = host.querySelector<HTMLElement>(".xterm-scrollable-element");
  let previous = "";
  function paint(canvas?: number) {
    const background = canvas === undefined
      ? scroll?.style.backgroundColor || term.options.theme?.background || managedTerminalColors.background
      : "#" + canvas.toString(16).padStart(6, "0");
    if (previous === background) return;
    previous = background;
    stage.style.setProperty("--agent-frame-bg", background);
  }
  paint();
  const render = term.onRender(() => {
    const buffer = term.buffer.active;
    let canvas: number | undefined;
    if (buffer.type === "alternate") {
      const counts = new Map<number, number>();
      for (let y = 0; y < term.rows; y++) {
        const line = buffer.getLine(buffer.viewportY + y);
        const left = line?.getCell(0);
        const right = line?.getCell(term.cols - 1);
        if (!left?.isBgRGB() || !right?.isBgRGB() || left.getBgColor() !== right.getBgColor())
          continue;
        const color = left.getBgColor();
        const count = (counts.get(color) ?? 0) + 1;
        if (count > term.rows / 2) {
          canvas = color;
          break;
        }
        counts.set(color, count);
      }
    }
    paint(canvas);
  });
  return () => {
    render.dispose();
    stage.style.removeProperty("--agent-frame-bg");
  };
}

function isEffectiveDarkTheme(): boolean {
  if (typeof document === "undefined" || !document.documentElement) return false;
  return (
    document.documentElement.getAttribute("data-effective-theme") === "dark" ||
    document.documentElement.getAttribute("data-theme") === "dark"
  );
}

function terminalTheme(host: HTMLElement | null, agent: boolean, engine?: string): ITheme {
  const dark = isEffectiveDarkTheme();
  if (agent) {
    const key = engine === "cc" ? "claude" : (engine ?? "").toLowerCase();
    const base = dark ? AGENT_DARK_BASE : AGENT_LIGHT_BASE;
    const overrides = dark ? AGENT_ENGINE_DARK_OVERRIDES[key] : AGENT_ENGINE_LIGHT_OVERRIDES[key];
    return overrides ? { ...base, ...overrides } : base;
  }
  const hasDom = typeof document !== "undefined" && typeof getComputedStyle === "function";
  const styles =
    hasDom && document.documentElement ? getComputedStyle(document.documentElement) : null;
  const hostBg = hasDom && host ? getComputedStyle(host).backgroundColor : "";
  const rawBg = styles?.getPropertyValue("--nexting-surface-light").trim() || hostBg;
  const bg = rgbToHex(rawBg, dark ? "#17181c" : "#ffffff");
  const fg = rgbToHex(
    styles?.getPropertyValue("--nexting-text") ?? "",
    dark ? "#eceff4" : "#181a1f",
  );
  const muted = rgbToHex(
    styles?.getPropertyValue("--nexting-text-tertiary") ?? "",
    dark ? "#7f8694" : "#57606a",
  );
  const accent = rgbToHex(
    styles?.getPropertyValue("--nexting-link") ?? "",
    dark ? "#7aa2f7" : "#2563eb",
  );
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    selectionBackground: dark ? "rgba(122, 162, 247, 0.28)" : "rgba(37, 99, 235, 0.2)",
    black: dark ? "#2a2d36" : "#1f2328",
    red: dark ? "#f7768e" : "#cf222e",
    green: dark ? "#9ece6a" : "#1a7f37",
    yellow: dark ? "#e0af68" : "#9a6700",
    blue: accent,
    magenta: dark ? "#bb9af7" : "#8250df",
    cyan: dark ? "#7dcfff" : "#1b7c83",
    white: dark ? "#d5d9e2" : "#6e7781",
    brightBlack: muted,
    brightRed: dark ? "#ff899d" : "#d9383a",
    brightGreen: dark ? "#b9ca4a" : "#116329",
    brightYellow: dark ? "#f0c674" : "#825600",
    brightBlue: dark ? "#93c5fd" : "#0969da",
    brightMagenta: dark ? "#d8b4fe" : "#9333ea",
    brightCyan: dark ? "#99e6ff" : "#0e7490",
    brightWhite: dark ? "#fafafa" : "#e4e4e7",
  };
}

function terminalThemeSpec(host: HTMLElement | null, agent: boolean, engine?: string) {
  const dark = isEffectiveDarkTheme();
  const palette = terminalTheme(host, agent, engine);
  const fgRgb = rgbToHex(palette.foreground ?? "", dark ? "#eceff4" : "#181a1f").replace(/^#/, "");
  const bgRgb = rgbToHex(palette.background ?? "", dark ? "#17181c" : "#ffffff").replace(/^#/, "");
  return {
    colorScheme: dark ? ("dark" as const) : ("light" as const),
    fgRgb,
    bgRgb,
  };
}

type BufferMatch = { row: number; col: number; length: number };

const URL_LINK_RE = /https?:\/\/[^\s"'<>()[\]]+/g;
const FILE_LINK_RE =
  /(?:^|[\s(["'])((?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|css|scss|md|py|swift|kt|rs|go|html|yml|yaml|sh|txt))(?::(\d+))?/g;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function measureExactCell(
  term: Terminal | null,
  host: HTMLElement,
  font: typeof shellFont,
): { w: number; h: number } {
  const core = term as unknown as {
    _core?: {
      _renderService?: { dimensions?: { css?: { cell?: { width?: number; height?: number } } } };
    };
  } | null;
  const cell = core?._core?._renderService?.dimensions?.css?.cell;
  if (cell && cell.width && cell.width > 2 && cell.height && cell.height > 4) {
    return { w: cell.width, h: cell.height };
  }
  // Attach runs in parallel with font loading. Until xterm can measure its
  // grid, use the bundled face's 13px metrics from agent-terminal-font.css.
  // Probing the fallback face here requests extra columns on a cold start.
  if (font === agentFont) return { w: 8, h: 17 };

  // Plain shells still use the system monospace font.
  const probe = document.createElement("span");
  probe.textContent = "MMMMMMMMMM";
  probe.style.cssText =
    `position:absolute;visibility:hidden;white-space:pre;font:${font.fontSize}px/${font.lineHeight} ${font.fontFamily};padding:0;margin:0;`;
  host.appendChild(probe);
  const rect = probe.getBoundingClientRect();
  probe.remove();
  const w = rect.width > 10 ? rect.width / 10 : 7.22;
  const h = rect.height > 6 ? rect.height : 16.8;
  return { w, h };
}

function collectBufferMatches(
  term: Terminal,
  query: string,
  caseSensitive: boolean,
): BufferMatch[] {
  if (!query) return [];
  const buf = term.buffer.active;
  const needle = caseSensitive ? query : query.toLowerCase();
  const results: BufferMatch[] = [];
  for (let row = 0; row < buf.length; row += 1) {
    const line = buf.getLine(row)?.translateToString(true) ?? "";
    if (!line) continue;
    const hay = caseSensitive ? line : line.toLowerCase();
    let idx = hay.indexOf(needle);
    while (idx >= 0) {
      results.push({ row, col: idx, length: query.length });
      idx = hay.indexOf(needle, idx + Math.max(1, needle.length));
      if (results.length >= 500) return results;
    }
  }
  return results;
}

type StreamEvent = (
  | WorkspaceTerminalEvent
  | { kind: "disconnected"; id: string; reason?: string }
) & { subscriptionId?: string; oscCleared?: boolean };
export type TerminalControls = { takeover: () => Promise<void> };

type TerminalStatus = "disconnected" | "idle" | "starting" | "running" | "exited" | "error";

export default function WorkspaceTerminalPane({
  cwd,
  visible,
  autoFocus = true,
  language,
  hasSelectedSession,
  grants = [],
  scopeKey = "",
  onPickFolder,
  onOpenFile,
  onOpenUrl,
  onSendSelectionToChat,
  onNewTerminal,
  controlsRef,
  actionsHost,
  hasStopAction,
  onMetaChange,
  onModeChange,
  onStatusChange,
  launch,
  fresh = false,
  hideDefaultExitBanner = false,
  stopOnUnmount = false,
  initialShellId,
}: {
  /** Only reconnect the exact shell the user chose from closed tabs. */
  initialShellId?: string;
  fresh?: boolean;
  hideDefaultExitBanner?: boolean;
  stopOnUnmount?: boolean;
  cwd: string;
  visible: boolean;
  autoFocus?: boolean;
  language: Language;
  hasSelectedSession: boolean;
  grants?: readonly string[];
  /** Optional account/device scope key so plain shell terminals reset cleanly across account switches. */
  scopeKey?: string;
  onPickFolder?: () => void;
  onOpenFile?: (relativePath: string) => void;
  onOpenUrl?: (url: string) => void;
  onSendSelectionToChat?: (text: string) => void;
  onNewTerminal?: () => void;
  controlsRef?: Ref<TerminalControls>;
  actionsHost?: HTMLElement | null;
  hasStopAction?: boolean;
  onMetaChange?: (meta: {
    id: string;
    title?: string;
    oscCleared?: boolean;
    oscState?: WorkspaceTerminalOscState;
    nativeSessionId?: string;
    observedAgent?: WorkspaceObservedAgent;
  }) => void;
  onModeChange?: (meta: {
    id: string;
    mode: WorkspaceTerminalAttachMode;
    controllerId: string | null;
    reason?: string;
  }) => void;
  onStatusChange?: (status: TerminalStatus, ptyId: string | null) => void;
  /** Runs an Agent TUI once, when this terminal is first spawned for that native session. */
  launch?: {
    engine: string;
    session: string;
    meta?: {
      displayTitle?: string;
      conversationId?: string;
      workspaceName?: string;
      workspaceRoot?: string;
      sidebarOrder?: number;
    };
  } & (
    | { input: string; ide?: never; onEnd?: never; onExit?: never }
    | {
        ide: {
          action: "move" | "attach";
          id?: string;
          managed?: { account: string; deviceId: string };
        };
        onEnd?: (failed: boolean) => void;
        onExit?: (info: { id: string; exitCode: number | null; failed: boolean }) => void;
      }
  );
}) {
  const zh = language.toLowerCase().startsWith("zh");
  const [notice, setNotice] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const hasCwd = !!cwd;
  const remoteGrid = useRef<{ cols: number; rows: number }>();
  const subscription = useRef<string>();
  const generation = useRef(0);
  const running = useRef(false);
  const i18n = desktopI18n(language);
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const pendingOutputRef = useRef("");
  const lastOutputTailRef = useRef("");
  const sessionIdRef = useRef<string | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  const localPreview = useLocalPreview(!!launch && visible);
  const previewRef = useRef(localPreview);
  previewRef.current = localPreview;
  const onOpenUrlRef = useRef(onOpenUrl);
  onOpenFileRef.current = onOpenFile;
  onOpenUrlRef.current = onOpenUrl;
  const launchRef = useRef(launch);
  launchRef.current = launch;
  const managedIdentity = launch?.ide?.managed;
  const launchKey = launch
    ? JSON.stringify([
        launch.engine,
        managedIdentity ? (launch.ide?.id ?? launch.session) : launch.session,
        managedIdentity?.account,
        managedIdentity?.deviceId,
      ])
    : "";

  const callbacks = useRef({ onMetaChange, onModeChange, onStatusChange });
  callbacks.current = { onMetaChange, onModeChange, onStatusChange };
  const [status, updateStatus] = useState<TerminalStatus>("idle");
  const setStatus = useCallback((next: TerminalStatus) => {
    running.current = next === "running";
    updateStatus(next);
    callbacks.current.onStatusChange?.(next, sessionIdRef.current);
  }, []);
  const [attachMode, setAttachMode] = useState<WorkspaceTerminalAttachMode>("control");
  const [isPersistent, setIsPersistent] = useState(false);
  const attachModeRef = useRef<WorkspaceTerminalAttachMode>("control");
  const forceNewRef = useRef<boolean>();
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [restartToken, setRestartToken] = useState(0);
  const [hasSelection, setHasSelection] = useState(false);

  // In-terminal search state
  const [findOpen, setFindOpen] = useState(false);
  // Both attach and delayed resize can finish after the user starts editing
  // a tab name. Check the current focus permission, not the captured one.
  const canAutoFocus = useRef(false);
  canAutoFocus.current = visible && autoFocus && !findOpen;
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatches, setFindMatches] = useState<BufferMatch[]>([]);
  const [findIndex, setFindIndex] = useState(0);

  // Context menu & directory switcher
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [dirMenuOpen, setDirMenuOpen] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState(false);

  const sourceDirs = useMemo(() => {
    const set = new Set<string>();
    if (cwd) set.add(cwd);
    for (const g of grants) {
      if (g) set.add(g);
    }
    return Array.from(set).slice(0, 9);
  }, [cwd, grants]);

  const writeTerminal = useCallback((chunk: string) => {
    if (!chunk) return;
    lastOutputTailRef.current = (lastOutputTailRef.current + chunk).slice(-8000);
    if (xtermRef.current) {
      xtermRef.current.write(chunk);
    } else {
      pendingOutputRef.current += chunk;
    }
  }, []);

  const macAgent = !!launch && launch.engine !== "shell" && nativePlatform() === "darwin";
  const agentTheme = useRef<ITheme>(agentTerminalTheme(launch?.engine));
  const agentEngineKey =
    launch && launch.engine !== "shell"
      ? launch.engine === "cc"
        ? "claude"
        : launch.engine.toLowerCase()
      : undefined;
  const font = macAgent ? agentFont : shellFont;
  const measureGrid = useCallback(() => {
    const el = hostRef.current;
    if (!el || !el.clientWidth || !el.clientHeight) return { cols: 64, rows: 18 };
    const { w, h } = measureExactCell(xtermRef.current, el, font);
    // Match `.wrs-terminal-stage[data-agent-terminal] .wrs-terminal-xterm` padding: 12px 16px (32px X, 24px Y)
    const insetX = macAgent ? 32 : 16;
    const insetY = macAgent ? 24 : 16;
    const cols = Math.min(300, Math.max(20, Math.floor((el.clientWidth - insetX - 4) / w)));
    const rows = Math.min(120, Math.max(6, Math.floor((el.clientHeight - insetY) / h)));
    return { cols, rows };
  }, [font, macAgent]);

  const sendInput = useCallback((data: string) => {
    const id = sessionIdRef.current;
    if (!id || !data || attachModeRef.current !== "control") return;
    void invoke("workspace_terminal_input", { id, input: data }).catch(() => undefined);
  }, []);

  const jumpToDir = useCallback(
    (dir: string) => {
      setDirMenuOpen(false);
      sendInput(`cd ${shellQuote(dir)}\r`);
      xtermRef.current?.focus();
    },
    [sendInput],
  );

  // Ordinary retries reuse the mounted host. Only retry the import if xterm itself failed.
  useEffect(() => {
    if (!hasCwd) return;
    let live = true;
    let dispose: (() => void) | undefined;
    // xterm caches canvas metrics on open. Wait for the bundled face before
    // fitting the first grid, including when attaching to an existing session.
    void Promise.all([
      import("@xterm/xterm"),
      macAgent && document.fonts.load('13px "Nexting Terminal Mono"'),
      macAgent && document.fonts.load('bold 13px "Nexting Terminal Mono"'),
      macAgent && document.fonts.load('13px "Nexting Terminal Symbols"', "─"),
    ])
      .then(([{ Terminal }]) => {
        if (!live || !hostRef.current) return;
        const grid = (attachModeRef.current === "observe" && remoteGrid.current) || measureGrid();
        const term = new Terminal({
          cols: grid.cols,
          rows: grid.rows,
          ...font,
          scrollback: 4000,
          cursorBlink: true,
          convertEol: false,
          minimumContrastRatio: macAgent || isEffectiveDarkTheme() ? 1 : 2.5,
          theme: macAgent
            ? agentTheme.current
            : terminalTheme(hostRef.current, !!agentEngineKey, agentEngineKey),
        });
        term.open(hostRef.current);
        const stopFollowingCanvas = macAgent ? followAgentCanvas(term, hostRef.current) : undefined;
        xtermRef.current = term;

        if (pendingOutputRef.current) {
          term.write(pendingOutputRef.current);
          pendingOutputRef.current = "";
        }

        const dataSub = term.onData((raw) => {
          const id = sessionIdRef.current;
          if (!id || attachModeRef.current !== "control") return;
          const data = stripViewerQueryReplies(raw);
          if (!data) return;
          void invoke("workspace_terminal_input", { id, input: data }).catch(() => undefined);
        });

        const selSub = term.onSelectionChange(() => {
          setHasSelection(term.hasSelection());
        });

        // Register clickable URL & workspace relative file path links
        const linkSub = term.registerLinkProvider({
          provideLinks(bufferLineNumber, callback) {
            const buffer = term.buffer.active.getLine(bufferLineNumber - 1);
            const line = buffer?.translateToString(true);
            if (!buffer || !line) {
              callback(undefined);
              return;
            }
            const links: ILink[] = [];
            // JavaScript offsets differ from terminal columns after CJK or emoji.
            const range = (start: number, length: number) => {
              let offset = 0,
                first = 1,
                last = 1;
              for (let x = 0; x < buffer.length && offset < start + length; ++x) {
                const cell = buffer.getCell(x);
                if (!cell || !cell.getWidth()) continue;
                if (offset === start) first = x + 1;
                offset += cell.getChars().length || 1;
                last = x + cell.getWidth();
              }
              return {
                start: { x: first, y: bufferLineNumber },
                end: { x: last, y: bufferLineNumber },
              };
            };
            const local = previewRef.current ? localLinks(line) : [];
            for (const item of local) {
              links.push({
                range: range(item.start, item.text.length),
                text: item.text,
                activate() {
                  previewRef.current?.(item.url);
                },
              });
            }
            URL_LINK_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = URL_LINK_RE.exec(line)) !== null) {
              if (local.some((link) => link.start === m!.index)) continue;
              const url = m[0].replace(/[.,;!?]+$/, "");
              links.push({
                range: range(m.index, url.length),
                text: url,
                activate() {
                  if (onOpenUrlRef.current) {
                    onOpenUrlRef.current(url);
                  } else {
                    window.open(url, "_blank", "noopener,noreferrer");
                  }
                },
              });
            }
            FILE_LINK_RE.lastIndex = 0;
            while ((m = FILE_LINK_RE.exec(line)) !== null) {
              const relPath = m[1];
              const startIdx = m.index + m[0].indexOf(relPath);
              links.push({
                range: range(startIdx, relPath.length),
                text: relPath,
                activate() {
                  onOpenFileRef.current?.(relPath);
                },
              });
            }
            callback(links.length > 0 ? links : undefined);
          },
        });

        // A window theme change must not reset colours chosen by a running TUI.
        const themeObserver = macAgent
          ? undefined
          : new MutationObserver(() => {
              term.options.minimumContrastRatio = isEffectiveDarkTheme() ? 1 : 2.5;
              term.options.theme = terminalTheme(hostRef.current, !!agentEngineKey, agentEngineKey);
            });
        themeObserver?.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-effective-theme"],
        });

        // Refine fit right after fonts/DOM paint
        window.requestAnimationFrame(() => {
          if (!live || !hostRef.current || attachModeRef.current !== "control") return;
          const next = measureGrid();
          term.resize(next.cols, next.rows);
          if (sessionIdRef.current) {
            void invoke("workspace_terminal_resize", {
              id: sessionIdRef.current,
              cols: next.cols,
              rows: next.rows,
            }).catch(() => undefined);
          }
        });

        dispose = () => {
          themeObserver?.disconnect();
          stopFollowingCanvas?.();
          linkSub.dispose();
          selSub.dispose();
          dataSub.dispose();
          term.dispose();
          xtermRef.current = null;
        };
      })
      .catch(() => {
        if (live) {
          setStatus("error");
          setErrorCode("xterm_load_failed");
        }
      });

    return () => {
      live = false;
      dispose?.();
    };
  }, [font, macAgent, agentEngineKey, measureGrid, setStatus, hasCwd, loadAttempt]);

  // Subscribe before invoking attach. Each effect owns exactly its own stream and close.
  useEffect(() => {
    if (!cwd) {
      setStatus("idle");
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let attached: (WorkspaceTerminalSnapshot & { subscriptionId?: string }) | undefined;
    let ended = false;
    let offset = -1;
    const queued: StreamEvent[] = [];
    const close = (snap: NonNullable<typeof attached>) => {
      void invoke("workspace_terminal_close", {
        id: snap.id,
        subscriptionId: snap.subscriptionId,
        ...(stopOnUnmount ? { stop: true } : {}),
      }).catch(() => undefined);
    };
    function apply(payload: StreamEvent) {
      if (
        !attached ||
        ended ||
        payload.id !== attached.id ||
        (payload.subscriptionId && payload.subscriptionId !== attached.subscriptionId)
      )
        return;
      if ("offset" in payload) {
        if (payload.offset < offset || (payload.kind === "data" && payload.offset === offset))
          return;
        offset = payload.offset;
      }
      if ((payload.kind === "paint" || payload.kind === "resize") && payload.cols && payload.rows) {
        remoteGrid.current = { cols: payload.cols, rows: payload.rows };
        if (attachModeRef.current === "observe")
          xtermRef.current?.resize(payload.cols, payload.rows);
      }
      if (payload.kind === "data" || payload.kind === "paint") {
        writeTerminal(payload.data);
      } else if (payload.kind === "meta") {
        callbacks.current.onMetaChange?.(payload);
      } else if (payload.kind === "mode") {
        attachModeRef.current = payload.mode;
        setAttachMode(payload.mode);
        const { id, mode, controllerId, reason } = payload;
        callbacks.current.onModeChange?.({ id, mode, controllerId, reason });
        const size = mode === "observe" ? remoteGrid.current : measureGrid();
        if (size) {
          xtermRef.current?.resize(size.cols, size.rows);
          if (mode === "control")
            void invoke("workspace_terminal_resize", { id, ...size }).catch(() => undefined);
        }
      } else if (payload.kind === "disconnected" || payload.kind === "exit") {
        ended = true;
        attachModeRef.current = "observe";
        setAttachMode("observe");
        if (payload.kind === "disconnected") {
          setStatus("disconnected");
          setErrorCode(payload.reason ?? null);
        } else {
          setStatus("exited");
          setExitCode(payload.exitCode);
          if (launchRef.current?.onExit) {
            launchRef.current.onExit({
              id: attached.id,
              exitCode: payload.exitCode,
              failed: payload.exitCode !== 0,
            });
          } else {
            launchRef.current?.onEnd?.(payload.exitCode !== 0);
          }
        }
      }
    }
    pendingOutputRef.current = "";
    remoteGrid.current = undefined;
    xtermRef.current?.reset();
    setNotice("");
    attachModeRef.current = "observe";
    setStatus("starting");
    setExitCode(null);
    setErrorCode(null);
    lastOutputTailRef.current = "";
    const grid = measureGrid();

    const shell = !launchRef.current && !restartToken ? initialShellId : undefined;
    const forceNew = !shell && (forceNewRef.current ?? fresh);
    forceNewRef.current = undefined;
    const agent = launchRef.current;
    const managed = agent?.ide?.managed;
    void listen<StreamEvent>("workspace-terminal", ({ payload }) => {
      if (cancelled || ended || !payload || (agent?.ide?.id && payload.id !== agent.ide.id)) return;
      if (!attached) queued.push(payload);
      else apply(payload);
    })
      .then((dispose) => {
        if (cancelled) {
          dispose();
          return;
        }
        unlisten = dispose;
        return invoke<WorkspaceTerminalSnapshot & { subscriptionId?: string }>(
          managed ? "workspace_terminal_agent" : "workspace_terminal_start",
          {
            ...(managed ? { ...managed, action: "attach" } : {}),
            cwd,
            cols: grid.cols,
            rows: grid.rows,
            ...(!macAgent && {
              theme: terminalThemeSpec(hostRef.current, !!agentEngineKey, agentEngineKey),
            }),
            ...(forceNew ? { forceNew: true } : {}),
            ...(shell ? { ptyId: shell } : {}),
            ...(agent ? { engine: agent.engine, nativeSessionId: agent.session } : {}),
            ...(agent?.meta ? agent.meta : {}),
            ...(agent?.ide ? { ideAction: agent.ide.action, ptyId: agent.ide.id } : {}),
          },
        );
      })
      .then((snap) => {
        if (!snap) {
          if (cancelled) return;
          throw Error("workspace_terminal_unavailable");
        }
        if (cancelled) {
          close(snap);
          return;
        }
        attached = snap;
        subscription.current = snap.subscriptionId;
        const expectedId = shell ?? (agent?.ide?.action === "attach" ? agent.ide.id : undefined);
        if (expectedId && (snap.created || snap.id !== expectedId)) {
          attached = undefined;
          close(snap);
          throw Error("workspace_terminal_owner_changed");
        }
        if (!snap.persistent) offset = (snap.outputStart ?? 0) + (snap.output?.length ?? 0);
        if (snap.cols && snap.rows) remoteGrid.current = { cols: snap.cols, rows: snap.rows };
        sessionIdRef.current = snap.id;
        const nextMode: WorkspaceTerminalAttachMode = snap.mode ?? "control";
        attachModeRef.current = nextMode;
        setAttachMode(nextMode);
        setIsPersistent(snap.persistent === true);
        if (macAgent) {
          // Attach and lazy xterm loading can finish in either order. Apply the
          // base before replay so the program's own colour changes win.
          agentTheme.current = agentTerminalTheme(agent?.engine, snap.agentAppearance);
          if (xtermRef.current) xtermRef.current.options.theme = agentTheme.current;
        }
        const { id, title, oscState, nativeSessionId, observedAgent } = snap;
        callbacks.current.onMetaChange?.({
          id,
          title,
          oscState,
          nativeSessionId,
          ...(observedAgent ? { observedAgent } : {}),
        });
        callbacks.current.onModeChange?.({
          id,
          mode: nextMode,
          controllerId: snap.controllerId ?? null,
        });
        setStatus(snap.state === "failed" ? "error" : snap.state);
        setExitCode(snap.exitCode);
        if (nextMode === "observe" && snap.cols && snap.rows && xtermRef.current) {
          xtermRef.current.resize(snap.cols, snap.rows);
        }
        if (snap.output) writeTerminal(snap.output);
        // Preserve mode/meta/exit ordering while sorting output slots by host offset.
        const events = queued.filter(
          (e) =>
            e.id === snap.id && (!e.subscriptionId || e.subscriptionId === snap.subscriptionId),
        );
        const chunks = events.filter((e) => "offset" in e).sort((a, b) => a.offset - b.offset);
        let index = 0;
        for (const event of events) {
          if ("offset" in event) apply(chunks[index++]);
          else if (snap.state === "running" || event.kind === "meta") apply(event);
        }
        queued.length = 0;
        if (ended) return;
        if (snap.state !== "running") {
          ended = true;
          attachModeRef.current = "observe";
          const failed = snap.state === "failed" || snap.exitCode !== 0;
          if (launchRef.current?.onExit) {
            launchRef.current.onExit({ id: snap.id, exitCode: snap.exitCode, failed });
          } else {
            launchRef.current?.onEnd?.(failed);
          }
          return;
        }
        if (agent && !agent.ide && snap.created && attachModeRef.current === "control") {
          void invoke("workspace_terminal_input", { id: snap.id, input: agent.input + "\r" }).catch(
            () => undefined,
          );
        }
        if (canAutoFocus.current) xtermRef.current?.focus();
      })
      .catch((err) => {
        if (cancelled) return;
        const code = normalizeTerminalErrorCode(err);
        attachModeRef.current = "observe";
        setAttachMode("observe");
        setStatus("error");
        setErrorCode(code);
        ended = true;
        unlisten?.();
        unlisten = undefined;
        queued.length = 0;
        if (code === "workspace_terminal_owner_changed" && launchRef.current?.ide) {
          if (launchRef.current.onExit) {
            launchRef.current.onExit({
              id: agent?.ide?.id ?? "",
              exitCode: null,
              failed: true,
            });
          } else {
            launchRef.current.onEnd?.(true);
          }
        }
      });

    return () => {
      cancelled = true;
      generation.current++;
      unlisten?.();
      sessionIdRef.current = null;
      subscription.current = undefined;
      if (attached) close(attached);
    };
  }, [
    cwd,
    launchKey,
    scopeKey,
    restartToken,
    macAgent,
    agentEngineKey,
    measureGrid,
    writeTerminal,
    initialShellId,
    fresh,
    stopOnUnmount,
    setStatus,
  ]);

  // Fit terminal & notify PTY on resize or when tab becomes visible.
  useEffect(() => {
    const el = hostRef.current;
    if (!el || !visible) return;
    const syncSize = () => {
      const term = xtermRef.current;
      if (!term || attachModeRef.current !== "control") return;
      const { cols, rows } = measureGrid();
      if (term.cols !== cols || term.rows !== rows) {
        term.resize(cols, rows);
        const id = sessionIdRef.current;
        if (id) {
          void invoke("workspace_terminal_resize", { id, cols, rows }).catch(() => undefined);
        }
      }
    };
    const raf = window.requestAnimationFrame(() => {
      syncSize();
      if (canAutoFocus.current) xtermRef.current?.focus();
    });
    const observer = new ResizeObserver(syncSize);
    observer.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [visible, measureGrid, findOpen, attachMode, status, cwd]);

  // Keyboard shortcuts: Cmd+F search, Opt+1..9 directory switch, Esc close menu/find
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (sourceDirs[idx]) {
          e.preventDefault();
          jumpToDir(sourceDirs[idx]);
        }
        return;
      }
      if (e.key === "Escape") {
        setContextMenu(null);
        setDirMenuOpen(false);
        if (findOpen) {
          setFindOpen(false);
          xtermRef.current?.clearSelection();
          xtermRef.current?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, findOpen, sourceDirs, jumpToDir]);

  // Recompute search matches whenever query / sensitivity changes
  const selectMatch = useCallback((matches: BufferMatch[], idx: number) => {
    const term = xtermRef.current;
    if (!term || matches.length === 0) return;
    const safeIdx = ((idx % matches.length) + matches.length) % matches.length;
    const hit = matches[safeIdx];
    setFindIndex(safeIdx);
    term.scrollToLine(Math.max(0, hit.row - 3));
    term.select(hit.col, hit.row, hit.length);
  }, []);

  useEffect(() => {
    if (!findOpen || !findQuery) {
      setFindMatches([]);
      setFindIndex(0);
      return;
    }
    const term = xtermRef.current;
    if (!term) return;
    const matches = collectBufferMatches(term, findQuery, findCaseSensitive);
    setFindMatches(matches);
    if (matches.length > 0) {
      selectMatch(matches, matches.length - 1);
    } else {
      term.clearSelection();
      setFindIndex(0);
    }
  }, [findOpen, findQuery, findCaseSensitive, selectMatch]);

  const handleClear = useCallback(() => {
    xtermRef.current?.clear();
    xtermRef.current?.focus();
  }, []);

  const agentTerminal = !!launch && (!!launch.ide?.managed || managedEngine(launch.engine));
  async function handleStop() {
    const id = sessionIdRef.current;
    if (!id || attachModeRef.current !== "control") return;
    setNotice("");
    try {
      if (agentTerminal) {
        const ack = await invoke<{ ok: boolean; ptyId?: string }>("workspace_terminal_interrupt", {
          id,
          strategy: "auto",
        });
        if (ack?.ok !== true || (ack.ptyId && ack.ptyId !== id)) throw Error("interrupt");
      } else sendInput("\u0003");
      xtermRef.current?.focus();
    } catch {
      setNotice(desktopI18n(language).t("hub-workspace.interruptUnconfirmedRetry"));
    }
  }

  async function handleRestart() {
    const id = sessionIdRef.current;
    const token = generation.current;
    if (errorCode === "xterm_load_failed") setLoadAttempt((n) => n + 1);
    if (launch?.ide && errorCode === "workspace_terminal_owner_changed") {
      if (launch.onExit) {
        launch.onExit({ id: launch.ide.id ?? "", exitCode: null, failed: true });
      } else {
        launch.onEnd?.(true);
      }
      return;
    }
    const restart = !launch?.ide && status !== "disconnected";
    if (restart && id && isPersistent && status === "running") {
      if (attachModeRef.current !== "control") return;
      try {
        await invoke("workspace_terminal_close", {
          id,
          stop: true,
          subscriptionId: subscription.current,
        });
      } catch {
        setNotice(desktopI18n(language).t("hub-workspace.stopFailedRetry2"));
        return;
      }
    }
    if (token !== generation.current) return;
    forceNewRef.current = restart;
    setRestartToken((n) => n + 1);
  }

  const takeover = useCallback(async () => {
    const id = sessionIdRef.current;
    const token = generation.current;
    if (!id || !running.current) throw Error("disconnected");
    setNotice("");
    const res = await invoke<{ mode: WorkspaceTerminalAttachMode; controllerId?: string }>(
      "workspace_terminal_takeover",
      { id, ...measureGrid() },
    );
    if (
      generation.current !== token ||
      !running.current ||
      sessionIdRef.current !== id ||
      res.mode !== "control"
    )
      throw Error("takeover");
    attachModeRef.current = res.mode;
    setAttachMode(res.mode);
    callbacks.current.onModeChange?.({
      id,
      mode: res.mode,
      controllerId: res.controllerId ?? null,
    });
    const grid = measureGrid();
    xtermRef.current?.resize(grid.cols, grid.rows);
    xtermRef.current?.focus();
  }, [measureGrid]);
  useImperativeHandle(controlsRef, () => ({ takeover }), [takeover]);

  const handleCopySelection = useCallback(() => {
    const sel = xtermRef.current?.getSelection() ?? "";
    if (sel) {
      void navigator.clipboard?.writeText(sel);
    }
    setContextMenu(null);
  }, []);

  async function handlePaste(files?: File[]) {
    setContextMenu(null);
    const id = sessionIdRef.current;
    const token = generation.current;
    const writable = () =>
      generation.current === token &&
      sessionIdRef.current === id &&
      running.current &&
      attachModeRef.current === "control";
    if (!id || !writable()) return;
    setNotice("");
    try {
      if (!files && agentTerminal && navigator.clipboard?.read) {
        const items = await navigator.clipboard.read().catch(() => []);
        files = [];
        for (const item of items) {
          const mime = item.types.find((type) => type.startsWith("image/"));
          if (mime)
            files.push(
              new File([await item.getType(mime)], "clipboard." + mime.split("/")[1], {
                type: mime,
              }),
            );
        }
      }
      if (!files?.length) {
        const text = await navigator.clipboard.readText();
        if (text && writable()) xtermRef.current?.paste(text);
      } else {
        const attachments = [];
        for (const file of files) {
          if (file.size > 5 * 1024 * 1024) {
            setNotice(desktopI18n(language).t("hub-workspace.attachmentsMustBe5MBOrSmaller"));
            return;
          }
          const bytes = new Uint8Array(await file.arrayBuffer());
          let raw = "";
          for (let i = 0; i < bytes.length; i += 16384)
            raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
          if (!writable()) return;
          const result = await invoke<{ path: string }>("workspace_terminal_put_attachment", {
            id,
            filename: file.name,
            mimeType: file.type,
            dataBase64: btoa(raw),
          });
          if (!result?.path) throw Error("attachment");
          attachments.push({ path: result.path });
        }
        if (!writable()) return;
        const ack = await invoke<{ ok: boolean }>("workspace_terminal_send_prompt", {
          id,
          text: "",
          attachments,
          submit: false,
          bracketedPaste: "auto",
        });
        if (!ack?.ok) throw Error("paste");
      }
      xtermRef.current?.focus();
      return true;
    } catch {
      if (writable()) setNotice(desktopI18n(language).t("hub-workspace.pasteFailedRetry"));
    }
  }

  const imageDrop = useTerminalImageDrop(
    language,
    JSON.stringify([scopeKey, launchKey, cwd, restartToken, sessionIdRef.current]),
    !!localPreview &&
      isPersistent &&
      agentTerminal &&
      status === "running" &&
      attachMode === "control",
    handlePaste,
  );

  const handleSendSelection = useCallback(() => {
    const sel = (xtermRef.current?.getSelection() ?? "").trim();
    if (sel && onSendSelectionToChat) {
      onSendSelectionToChat(`\`\`\`\n${sel}\n\`\`\``);
    }
    setContextMenu(null);
  }, [onSendSelectionToChat]);

  const handleCopyError = useCallback(() => {
    const ansiPattern = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[a-zA-Z]`, "g");
    const plain = lastOutputTailRef.current.replace(ansiPattern, "").trim().slice(-2400);
    const payload = plain || errorCode || `Exit code ${exitCode ?? "unknown"}`;
    void navigator.clipboard?.writeText(payload).then(() => {
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 1400);
    });
  }, [errorCode, exitCode]);

  if (!cwd) {
    return (
      <div className="wrs-pane wrs-pane--terminal">
        <div className="wrs-empty">
          <Icon name="terminal" size={24} />
          <p>{i18n.t("workspace.rightSidebar.noFolder")}</p>
          {hasSelectedSession && onPickFolder && (
            <button type="button" className="wrs-primary-btn" onClick={onPickFolder}>
              {i18n.t("workspace.view.selectFolder")}
            </button>
          )}
        </div>
      </div>
    );
  }

  // A top-right overlay obscures native status controls in fullscreen TUIs.
  // The workbench already owns interrupt, stop and the observer takeover bar.
  const dock = macAgent && visible && actionsHost;
  const actions = (
    <div className={dock ? "wrs-terminal-docked-actions" : "wrs-terminal-float-actions"} onClick={(e) => e.stopPropagation()}>
      {!dock && status === "running" && attachMode === "observe" && (
        <button
          type="button"
          className="wrs-mini-pill wrs-mini-pill--accent"
          onClick={() =>
            void takeover().catch(() =>
              setNotice(desktopI18n(language).t("hub-workspace.takeoverFailedRetry")),
            )
          }
        >
          <Icon name="terminal" size={11} />
          <span>{i18n.t("workspace.rightSidebar.terminalTakeControl")}</span>
        </button>
      )}
      {hasSelection && onSendSelectionToChat && (
        <button
          type="button"
          className="wrs-mini-pill wrs-mini-pill--accent"
          onClick={handleSendSelection}
        >
          <Icon name="message-square-plus" size={11} />
          <span>{i18n.t("workspace.rightSidebar.terminalSendSelection")}</span>
        </button>
      )}

      {attachMode === "control" && sourceDirs.length > 1 && (
        <div className="wrs-popover-anchor">
          <IconButton
            compact
            icon="folder-open"
            iconSize={12}
            className={dirMenuOpen ? "is-active" : undefined}
            label={i18n.t("workspace.rightSidebar.terminalSourceDirs")}
            onClick={() => setDirMenuOpen((v) => !v)}
          />
          {dirMenuOpen && (
            <div className="wrs-dropdown-menu" role="menu">
              <div className="wrs-dropdown-section-label">
                {i18n.t("workspace.rightSidebar.terminalSourceDirs")}
              </div>
              {sourceDirs.map((dir, i) => (
                <button
                  key={dir}
                  type="button"
                  className="wrs-dropdown-item"
                  onClick={() => jumpToDir(dir)}
                >
                  <span className="wrs-kbd-badge">⌥{i + 1}</span>
                  <span>{pathBase(dir)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <IconButton
        compact
        icon="search"
        iconSize={12}
        className={findOpen ? "is-active" : undefined}
        label={i18n.t("workspace.rightSidebar.terminalFind")}
        onClick={() => setFindOpen((v) => !v)}
      />
      <IconButton
        compact
        icon="eraser"
        iconSize={12}
        label={i18n.t("workspace.rightSidebar.terminalClear")}
        onClick={handleClear}
      />
      {status === "running" &&
        !(dock && (hasStopAction || attachMode === "observe")) && (
          <IconButton
            compact
            icon="circle-stop"
            iconSize={12}
            label={i18n.t("workspace.rightSidebar.terminalStop")}
            disabled={attachMode !== "control"}
            onClick={handleStop}
          />
        )}
      {!launch?.ide && attachMode === "control" && (
        <IconButton
          compact
          icon="refresh-cw"
          iconSize={12}
          label={i18n.t("workspace.rightSidebar.terminalRestart")}
          onClick={handleRestart}
        />
      )}
      {onNewTerminal && (
        <IconButton
          compact
          icon="plus"
          iconSize={12}
          label={i18n.t("workspace.rightSidebar.newTab")}
          onClick={onNewTerminal}
        />
      )}
    </div>
  );

  return (
    <div
      className="wrs-pane wrs-pane--terminal"
      {...(launch ? imageDrop.handlers : {})}
      onClick={() => {
        if (contextMenu) setContextMenu(null);
      }}
    >
      {/* In-terminal find bar */}
      {findOpen && (
        <div className="wrs-find-bar">
          <Icon name="search" size={12} />
          <input
            type="text"
            autoFocus
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (findMatches.length > 0) {
                  selectMatch(findMatches, findIndex + (e.shiftKey ? -1 : 1));
                }
              } else if (e.key === "Escape") {
                setFindOpen(false);
                xtermRef.current?.clearSelection();
                xtermRef.current?.focus();
              }
            }}
            placeholder={i18n.t("workspace.rightSidebar.terminalFindPlaceholder")}
          />
          <span className="wrs-find-count">
            {findMatches.length > 0 ? `${findIndex + 1}/${findMatches.length}` : "0/0"}
          </span>
          <button
            type="button"
            className={`wrs-mini-pill ${findCaseSensitive ? "is-active" : ""}`}
            title="Match case"
            onClick={() => setFindCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          <IconButton
            compact
            icon="chevron-up"
            iconSize={12}
            label="Previous match"
            disabled={findMatches.length === 0}
            onClick={() => selectMatch(findMatches, findIndex - 1)}
          />
          <IconButton
            compact
            icon="chevron-down"
            iconSize={12}
            label="Next match"
            disabled={findMatches.length === 0}
            onClick={() => selectMatch(findMatches, findIndex + 1)}
          />
          <IconButton
            compact
            icon="x"
            iconSize={12}
            label="Close"
            onClick={() => {
              setFindOpen(false);
              xtermRef.current?.clearSelection();
              xtermRef.current?.focus();
            }}
          />
        </div>
      )}

      {imageDrop.content}
      {notice && <div role="alert">{notice}</div>}
      <div
        className="wrs-terminal-stage"
        data-agent-terminal={macAgent ? attachMode : undefined}
        onPasteCapture={(event) => {
          if (attachMode !== "control" || (agentTerminal && event.clipboardData.files.length)) {
            event.preventDefault();
            event.stopPropagation();
            if (attachMode === "control") void handlePaste(Array.from(event.clipboardData.files));
          }
        }}
        onClick={() => xtermRef.current?.focus()}
        onContextMenu={(e) => {
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          setContextMenu({
            x: Math.max(8, Math.min(rect.width - 180, e.clientX - rect.left)),
            y: Math.max(8, Math.min(rect.height - 150, e.clientY - rect.top)),
          });
        }}
      >
        <div ref={hostRef} className="wrs-terminal-xterm" />
        {status === "error" || status === "disconnected" ? (
          <div
            className="wrs-empty"
            role="alert"
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 2,
              background: "var(--nexting-surface-light)",
            }}
          >
            <Icon name="circle-alert" size={22} />
            <p>
              {status === "disconnected"
                ? desktopI18n(language).t("hub-workspace.terminalDisconnected")
                : errorCode === "workspace_terminal_limit"
                  ? desktopI18n(language).t(
                      "hub-workspace.terminalLimitReachedCloseAnotherTerminalFirst",
                    )
                  : errorCode === "workspace_terminal_not_granted"
                    ? desktopI18n(language).t("hub-workspace.grantAccessToTheWorkingFolder")
                    : i18n.t(terminalErrorMessageKey(errorCode))}
            </p>
            {errorCode && <p className="wrs-empty__sub">{errorCode}</p>}
            <div className="wrs-empty__actions">
              {onPickFolder && isFolderTerminalError(errorCode) && (
                <button type="button" className="wrs-primary-btn" onClick={onPickFolder}>
                  {i18n.t("workspace.view.selectFolder")}
                </button>
              )}
              <button type="button" className="wrs-primary-btn" onClick={handleRestart}>
                {status === "disconnected" || launch?.ide
                  ? desktopI18n(language).t("connected-apps.directory.reconnect")
                  : i18n.t("workspace.rightSidebar.terminalRestart")}
              </button>
              <button type="button" className="wrs-mini-pill" onClick={handleCopyError}>
                <Icon name={copiedNotice ? "check" : "copy"} size={12} />
                <span>{i18n.t("workspace.rightSidebar.terminalCopyError")}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {dock ? createPortal(actions, dock) : actions}
            {contextMenu && (
              <div
                className="wrs-dropdown-menu wrs-context-menu"
                style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="wrs-dropdown-item"
                  disabled={!hasSelection}
                  onClick={handleCopySelection}
                >
                  <Icon name="copy" size={12} />
                  <span>{i18n.t("workspace.rightSidebar.terminalCopySelection")}</span>
                </button>
                <button
                  type="button"
                  className="wrs-dropdown-item"
                  disabled={attachMode !== "control" || status !== "running"}
                  onClick={() => void handlePaste()}
                >
                  <Icon name="clipboard" size={12} />
                  <span>{i18n.t("workspace.rightSidebar.terminalPaste")}</span>
                </button>
                {onSendSelectionToChat && (
                  <button
                    type="button"
                    className="wrs-dropdown-item"
                    disabled={!hasSelection}
                    onClick={handleSendSelection}
                  >
                    <Icon name="message-square-plus" size={12} />
                    <span>{i18n.t("workspace.rightSidebar.terminalSendSelection")}</span>
                  </button>
                )}
                <div className="wrs-dropdown-sep" />
                <button
                  type="button"
                  className="wrs-dropdown-item"
                  onClick={() => {
                    setContextMenu(null);
                    setFindOpen(true);
                  }}
                >
                  <Icon name="search" size={12} />
                  <span>{i18n.t("workspace.rightSidebar.terminalFind")}</span>
                </button>
                <button
                  type="button"
                  className="wrs-dropdown-item"
                  onClick={() => {
                    setContextMenu(null);
                    handleClear();
                  }}
                >
                  <Icon name="eraser" size={12} />
                  <span>{i18n.t("workspace.rightSidebar.terminalClear")}</span>
                </button>
              </div>
            )}
            {status === "exited" && !hideDefaultExitBanner && (
              <div className="wrs-terminal-banner">
                <span>
                  {i18n.t("workspace.rightSidebar.terminalExited", {
                    code: exitCode ?? 0,
                  })}
                </span>
                <div className="wrs-terminal-banner__actions">
                  {exitCode !== null && exitCode !== 0 && (
                    <button type="button" className="wrs-mini-pill" onClick={handleCopyError}>
                      <Icon name={copiedNotice ? "check" : "copy"} size={11} />
                      <span>{i18n.t("workspace.rightSidebar.terminalCopyError")}</span>
                    </button>
                  )}
                  <button type="button" className="wrs-mini-pill" onClick={handleRestart}>
                    {i18n.t("workspace.rightSidebar.terminalRestart")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
