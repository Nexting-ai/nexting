import { readDesktopLocale } from "../../lib/preferences";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { DispatchEngine } from "../dispatch-bar/dispatch-policy";
import { resolveHubModelAndEffort, type HubModelProviderId } from "./next-hub-spaces";

export type HubSubAgentSurfaceId =
  | "codex-gui"
  | "claude-tui"
  | "gemini-tui"
  | "deepseek-tui"
  | "grok-tui"
  | "kimi-tui"
  | "cursor-tui"
  | "antigravity-tui"
  | "qwen-tui"
  | "glm-tui"
  | "opencode-tui"
  | "pi-tui";

export type HubSubAgentSurfaceMode = "gui" | "tui";

export type HubSubAgentSurfaceProfile = {
  id: HubSubAgentSurfaceId;
  mode: HubSubAgentSurfaceMode;
  cliName: string;
  cliCommand: string;
  promptGlyph: string;
  assistantGlyph: string;
  placeholderZh: string;
  placeholderEn: string;
  /** Static brand ASCII/pixel mark rendered at the top of TUI transcript views. */
  asciiBanner?: readonly string[];
};

const CLAUDE_PIXEL_MASCOT: readonly string[] = [" ▐▛███▜▌ ", "▝▜█████▛▘", "  ▘▘ ▝▝  "];

const GEMINI_COMPACT_ASCII: readonly string[] = [
  "▟▛▀▀█▖▜█▀▀▜▝██▙▗██▛▝█▛▝██▙ ▜█▘▜█▘",
  "▐█     ▐█▄▌  █▌▜█▘█▌ █▌ █▌▜▙▐█ ▐█ ",
  "▝█▖ ▜█▘▐█ ▘▗ █▌   █▌ █▌ █▌ ▜██ ▐█ ",
  " ▝▀▀▀▀ ▀▀▀▀▀▝▀▀  ▝▀▀▝▀▀▝▀▀  ▀▀▘▀▀▘",
];

// Official `QwenLM/qwen-code` `packages/cli/src/ui/components/AsciiArt.ts` shortAsciiLogo
const QWEN_COMPACT_ASCII: readonly string[] = [
  " ▄▄▄▄▄▄  ▄▄     ▄▄ ▄▄▄▄▄▄▄ ▄▄▄    ▄▄",
  "██╔═══██╗██║    ██║██╔════╝████╗  ██║",
  "██║   ██║██║ █╗ ██║█████╗  ██╔██╗ ██║",
  "██║▄▄ ██║██║███╗██║██╔══╝  ██║╚██╗██║",
  "╚██████╔╝╚███╔███╔╝███████╗██║ ╚████║",
  " ╚══▀▀═╝  ╚══╝╚══╝ ╚══════╝╚═╝  ╚═══╝",
];

// Official `MoonshotAI/kimi-code` welcome box blue pixel mascot
const KIMI_PIXEL_MASCOT: readonly string[] = ["█████████", "██ ▀ ▀ ██", "█████████"];

// Official `superagent-ai/grok-cli` `src/ui/app.tsx` HERO_ROWS starfield
const GROK_STARFIELD_ASCII: readonly string[] = [
  "·            *       ·            ·",
  "   *       ·     ·       *         ",
  "      ·     ·  ·  ·     ·          ",
  "  ·       ·  G r o k  ·       ·    ",
  "      ·     ·  ·  ·     ·          ",
  "   *       ·     ·       *         ",
];

export type HubSubAgentSurfaceInput = {
  engine?: DispatchEngine | "cc" | string | null;
  modelId?: string | null;
  modelLabel?: string | null;
  source?: string | null;
  provider?: HubModelProviderId | null;
};

export const SUBAGENT_SURFACE_PROFILES: Readonly<
  Record<HubSubAgentSurfaceId, HubSubAgentSurfaceProfile>
> = {
  "codex-gui": {
    id: "codex-gui",
    mode: "gui",
    cliName: "Codex",
    cliCommand: "codex",
    promptGlyph: "",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.askCodexForFollowUpChanges"),
    placeholderEn: "Ask for follow-up changes…",
  },
  "claude-tui": {
    id: "claude-tui",
    mode: "tui",
    cliName: "Claude Code",
    cliCommand: "claude",
    promptGlyph: "❯",
    assistantGlyph: "●",
    placeholderZh: desktopI18n(readDesktopLocale()).t(
      "hub-workspace.typeAnInstructionOrEnterHelpForCommands",
    ),
    placeholderEn: 'Try "refactor <file>" or /help…',
    asciiBanner: CLAUDE_PIXEL_MASCOT,
  },
  "gemini-tui": {
    id: "gemini-tui",
    mode: "tui",
    cliName: "Gemini CLI",
    cliCommand: "gemini",
    promptGlyph: ">",
    assistantGlyph: "✦",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.typeAMessageOrPathToFile"),
    placeholderEn: "Type your message or @path/to/file",
    asciiBanner: GEMINI_COMPACT_ASCII,
  },
  "deepseek-tui": {
    id: "deepseek-tui",
    mode: "tui",
    cliName: "DeepSeek Harness",
    cliCommand: "dsh",
    promptGlyph: "λ",
    assistantGlyph: "◆",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.enterACommandFilePlanUndo"),
    placeholderEn: "Type instructions (@file, /plan, /undo)…",
  },
  "grok-tui": {
    id: "grok-tui",
    mode: "tui",
    cliName: "Grok CLI",
    cliCommand: "grok",
    promptGlyph: "❯",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.askGrokOrSearchXAndTheWeb"),
    placeholderEn: "Message Grok…",
    asciiBanner: GROK_STARFIELD_ASCII,
  },
  "kimi-tui": {
    id: "kimi-tui",
    mode: "tui",
    cliName: "Kimi Code",
    cliCommand: "kimi",
    promptGlyph: "✨",
    assistantGlyph: "●",
    placeholderZh: desktopI18n(readDesktopLocale()).t(
      "hub-workspace.giveKimiCodeInstructionsOrTypeForCommands",
    ),
    placeholderEn: "Type a message or / for commands…",
    asciiBanner: KIMI_PIXEL_MASCOT,
  },
  "antigravity-tui": {
    id: "antigravity-tui",
    mode: "tui",
    cliName: "Antigravity CLI",
    cliCommand: "agy",
    promptGlyph: ">",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.enterInstructionsOrACommand"),
    placeholderEn: "Type a message…",
  },
  "cursor-tui": {
    id: "cursor-tui",
    mode: "tui",
    cliName: "Cursor Agent",
    cliCommand: "cursor-agent",
    promptGlyph: "→",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t(
      "hub-workspace.askAFollowUpForFilesForCommands",
    ),
    placeholderEn: "Add a follow-up (@files, /commands)…",
  },
  "qwen-tui": {
    id: "qwen-tui",
    mode: "tui",
    cliName: "Qwen Code",
    cliCommand: "qwen",
    promptGlyph: ">",
    assistantGlyph: "✦",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.typeAMessageOrPathToFile"),
    placeholderEn: "Type your message or @path/to/file",
    asciiBanner: QWEN_COMPACT_ASCII,
  },
  "glm-tui": {
    id: "glm-tui",
    mode: "tui",
    cliName: "GLM Code",
    cliCommand: "glm",
    promptGlyph: "❯",
    assistantGlyph: "◇",
    placeholderZh: desktopI18n(readDesktopLocale()).t(
      "hub-workspace.enterATaskOrFileToFollowProgress",
    ),
    placeholderEn: "Enter prompt or @file…",
  },
  "opencode-tui": {
    id: "opencode-tui",
    mode: "tui",
    cliName: "OpenCode",
    cliCommand: "opencode",
    promptGlyph: "",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t(
      "hub-workspace.typeAnInstructionToFindFilesForShell",
    ),
    placeholderEn: "Ask anything… (@ files, ! shell)",
  },
  "pi-tui": {
    id: "pi-tui",
    mode: "tui",
    cliName: "Pi",
    cliCommand: "pi",
    promptGlyph: "",
    assistantGlyph: "",
    placeholderZh: desktopI18n(readDesktopLocale()).t("hub-workspace.enterInstructionsOrACommand"),
    placeholderEn: "Enter prompt or /command…",
  },
};

function providerToSurfaceId(provider: HubModelProviderId): HubSubAgentSurfaceId {
  switch (provider) {
    case "openai":
      return "codex-gui";
    case "claude":
      return "claude-tui";
    case "gemini":
      return "gemini-tui";
    case "deepseek":
      return "deepseek-tui";
    case "grok":
      return "grok-tui";
    case "kimi":
      return "kimi-tui";
    case "zhipu":
      return "glm-tui";
    case "qwen":
      return "qwen-tui";
  }
}

function explicitEngineToSurfaceId(engine: string): HubSubAgentSurfaceId | null {
  switch (engine) {
    case "codex":
      return "codex-gui";
    case "claude":
    case "cc":
      return "claude-tui";
    case "gemini":
      return "gemini-tui";
    case "grok":
      return "grok-tui";
    case "kimi":
      return "kimi-tui";
    case "cursor":
      return "cursor-tui";
    case "antigravity":
      return "antigravity-tui";
    case "opencode":
      return "opencode-tui";
    case "pi":
      return "pi-tui";
    default:
      return null;
  }
}

export function resolveHubSubAgentSurface(
  input: HubSubAgentSurfaceInput,
): HubSubAgentSurfaceProfile {
  // The CLI controls its own interface, even when it runs another provider's
  // model. Only model-driven hosts and unknown sources need provider inference.
  const engine = explicitEngineToSurfaceId(input.engine?.toLowerCase() ?? "");
  if (engine) return SUBAGENT_SURFACE_PROFILES[engine];
  if (input.provider) return SUBAGENT_SURFACE_PROFILES[providerToSurfaceId(input.provider)];

  if (input.modelId?.trim()) {
    const { model } = resolveHubModelAndEffort({
      modelId: input.modelId,
      engine: input.engine && input.engine !== "cc" ? (input.engine as DispatchEngine) : undefined,
    });
    if (model) {
      return SUBAGENT_SURFACE_PROFILES[providerToSurfaceId(model.provider)];
    }
  }

  const { model } = resolveHubModelAndEffort({
    modelId: input.modelId,
    modelLabel: input.modelLabel || input.source,
    engine: input.engine && input.engine !== "cc" ? (input.engine as DispatchEngine) : undefined,
  });
  if (model) {
    return SUBAGENT_SURFACE_PROFILES[providerToSurfaceId(model.provider)];
  }

  const raw =
    `${input.modelId ?? ""} ${input.modelLabel ?? ""} ${input.source ?? ""}`.toLowerCase();
  if (/\b(gpt|codex|chatgpt|astra|o1|o3|o4)\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["codex-gui"];
  }
  if (/\b(claude|opus|sonnet|haiku|fable)\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["claude-tui"];
  }
  if (/\bgemini\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["gemini-tui"];
  }
  if (/\bqwen\b|通义/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["qwen-tui"];
  }
  if (/\b(glm|zhipu|z\.ai)\b|智谱/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["glm-tui"];
  }
  if (/\b(kimi|moonshot)\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["kimi-tui"];
  }
  if (/\bgrok\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["grok-tui"];
  }
  if (/\bcursor\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["cursor-tui"];
  }
  if (/\bopencode\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["opencode-tui"];
  }
  if (/\bdeepseek\b|\bdsh\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["deepseek-tui"];
  }
  if (/\bpi\b/.test(raw)) {
    return SUBAGENT_SURFACE_PROFILES["pi-tui"];
  }

  return SUBAGENT_SURFACE_PROFILES["deepseek-tui"];
}
