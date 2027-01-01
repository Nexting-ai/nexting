import { useStoredPlaces } from "./sidebar-order";
import { type ClaudeTurns } from "./claude-turns";
import { readDesktopLocale } from "../../lib/preferences";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { createContext, useContext } from "react";
import { type ConsoleRequestAction, type DispatchEngine, type WorkObservation } from "../dispatch-bar/dispatch-policy";
import { type CollaborationCostTier } from "../workspace/collaboration-model";
import { type WorkspaceRename } from "../workspace/personal-events";
import { standaloneChatSpaceId } from "./hub-personal-bridge";
import type { HubActivityItem } from "./next-hub-policy";

export type HubSpaceKind = "workspace" | "chat";

export function derivePromptTitle(prompt: string, fallback = desktopI18n(readDesktopLocale()).t("hub-workspace.newChat2")): string {
  const line = prompt.trim().split(/[\r\n]/, 1)[0];
  const title = line
    .replace(/^[#*>“”‘’"'\s-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return fallback;
  return title.length > 24 ? title.slice(0, 24).trimEnd() + "…" : title;
}

export type HubSpaceState = "active" | "archived" | "pinned";
export type HubFocusLevel = "master" | "subdot" | "subagent";
export type HubSubAgentViewMode = "gui" | "tui";

export type HubModelProviderId =
  | "openai"
  | "claude"
  | "gemini"
  | "deepseek"
  | "grok"
  | "kimi"
  | "zhipu"
  | "qwen";

export type HubModelEffort =
  | "off"
  | "on"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export const HUB_MODEL_EFFORT_ORDER: readonly HubModelEffort[] = [
  "off",
  "on",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

// Per-model / per-provider real effort ladders from ~/.codex/models_cache.json,
// clients/cc-bridge/src/engine/claude-adapter.ts, and the server code.
const CODEX_ASTRA_63_EFFORTS: readonly HubModelEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];
const CODEX_6X_EFFORTS: readonly HubModelEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];
const CODEX_LUNA_EFFORTS: readonly HubModelEffort[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_CLI_EFFORTS: readonly HubModelEffort[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_HAIKU_EFFORTS: readonly HubModelEffort[] = ["low", "medium", "high"];
const HOSTED_4_EFFORTS: readonly HubModelEffort[] = ["off", "low", "high", "max"];
const GLM_53_EFFORTS: readonly HubModelEffort[] = ["low", "high", "max"];
const QWEN_TOGGLE_EFFORTS: readonly HubModelEffort[] = ["off", "on"];

export type HubModelOption = {
  id: string;
  label: string;
  shortLabel: string;
  provider: HubModelProviderId;
  /** Supported reasoning/thinking effort levels (decoupled from model identity). */
  supportedEfforts?: readonly HubModelEffort[];
  defaultEffort?: HubModelEffort;
};

export const AVAILABLE_HUB_MODELS: readonly HubModelOption[] = [
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    shortLabel: "GPT-6.3 Astra",
    provider: "openai",
    supportedEfforts: CODEX_ASTRA_63_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    shortLabel: "GPT-6.2 Astra",
    provider: "openai",
    supportedEfforts: CODEX_6X_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    shortLabel: "GPT-6.2 Sol",
    provider: "openai",
    supportedEfforts: CODEX_6X_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    shortLabel: "Opus 5.5",
    provider: "claude",
    supportedEfforts: CLAUDE_CLI_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    shortLabel: "Sonnet 5.5",
    provider: "claude",
    supportedEfforts: CLAUDE_CLI_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gemini-4-argon",
    label: "Gemini 4 Argon",
    shortLabel: "Gemini 4 Argon",
    provider: "gemini",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    shortLabel: "DeepSeek V4 Pro",
    provider: "deepseek",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "grok-4.7",
    label: "Grok 4.7",
    shortLabel: "Grok 4.7",
    provider: "grok",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
];

export const EXTRA_ENGINE_MODELS: readonly HubModelOption[] = [
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    shortLabel: "GPT-6.1 Terra",
    provider: "openai",
    supportedEfforts: CODEX_6X_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gpt-6.1-sol",
    label: "GPT-6.1 Sol",
    shortLabel: "GPT-6.1 Sol",
    provider: "openai",
    supportedEfforts: CODEX_6X_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    shortLabel: "GPT-6 Luna",
    provider: "openai",
    supportedEfforts: CODEX_LUNA_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    shortLabel: "Fable 5.2",
    provider: "claude",
  },
  {
    id: "claude-opus-4-8",
    label: "Claude Opus 4.8",
    shortLabel: "Opus 4.8",
    provider: "claude",
    supportedEfforts: CLAUDE_CLI_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    shortLabel: "Sonnet 4.6",
    provider: "claude",
    supportedEfforts: CLAUDE_CLI_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    shortLabel: "Haiku 4.5",
    provider: "claude",
    supportedEfforts: CLAUDE_HAIKU_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    shortLabel: "Gemini 4 Hydrogen",
    provider: "gemini",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "gemini-3.6-flash",
    label: "Gemini 3.6 Flash",
    shortLabel: "Gemini 3.6 Flash",
    provider: "gemini",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "gemini-3.5-flash",
    label: "Gemini 3.5 Flash",
    shortLabel: "Gemini 3.5 Flash",
    provider: "gemini",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    shortLabel: "3.5 Flash-Lite",
    provider: "gemini",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "off",
  },
  {
    id: "deepseek-v4-1-flash",
    label: "DeepSeek V4.1 Flash",
    shortLabel: "V4.1 Flash",
    provider: "deepseek",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "grok-4.6",
    label: "Grok 4.6",
    shortLabel: "Grok 4.6",
    provider: "grok",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "grok-4.5",
    label: "Grok 4.5",
    shortLabel: "Grok 4.5",
    provider: "grok",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "kimi-k3.1-pro",
    label: "Kimi K3.1 Pro",
    shortLabel: "Kimi K3.1 Pro",
    provider: "kimi",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "kimi-k3",
    label: "Kimi K3",
    shortLabel: "Kimi K3",
    provider: "kimi",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "kimi-k2.7-code",
    label: "Kimi K2.7 Code",
    shortLabel: "K2.7 Code",
    provider: "kimi",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "kimi-k2.6",
    label: "Kimi K2.6",
    shortLabel: "Kimi K2.6",
    provider: "kimi",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "glm-5.4",
    label: "GLM-5.4",
    shortLabel: "GLM-5.4",
    provider: "zhipu",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "glm-5.3",
    label: "GLM-5.3",
    shortLabel: "GLM-5.3",
    provider: "zhipu",
    supportedEfforts: GLM_53_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "glm-5.2",
    label: "GLM-5.2",
    shortLabel: "GLM-5.2",
    provider: "zhipu",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "glm-5.1",
    label: "GLM-5.1",
    shortLabel: "GLM-5.1",
    provider: "zhipu",
    supportedEfforts: HOSTED_4_EFFORTS,
    defaultEffort: "low",
  },
  {
    id: "qwen3.8-max",
    label: "Qwen 3.8 Max",
    shortLabel: "Qwen 3.8 Max",
    provider: "qwen",
    supportedEfforts: QWEN_TOGGLE_EFFORTS,
    defaultEffort: "on",
  },
  {
    id: "qwen3.8-flash",
    label: "Qwen 3.8 Flash",
    shortLabel: "Qwen 3.8 Flash",
    provider: "qwen",
    supportedEfforts: QWEN_TOGGLE_EFFORTS,
    defaultEffort: "off",
  },
  {
    id: "qwen3.7-max",
    label: "Qwen 3.7 Max",
    shortLabel: "Qwen 3.7 Max",
    provider: "qwen",
    supportedEfforts: QWEN_TOGGLE_EFFORTS,
    defaultEffort: "on",
  },
  {
    id: "qwen3.7-plus",
    label: "Qwen 3.7 Plus",
    shortLabel: "Qwen 3.7 Plus",
    provider: "qwen",
    supportedEfforts: QWEN_TOGGLE_EFFORTS,
    defaultEffort: "off",
  },
];

export const ALL_HUB_MODELS: readonly HubModelOption[] = [
  ...AVAILABLE_HUB_MODELS,
  ...EXTRA_ENGINE_MODELS,
];

const LEGACY_MODEL_ALIASES: Record<string, { id: string; effort?: HubModelEffort }> = {
  "gpt-6.3-astra-low": { id: "gpt-6.3-astra", effort: "low" },
  "gpt-6.3-astra-medium": { id: "gpt-6.3-astra", effort: "medium" },
  "gpt-6.3-astra-high": { id: "gpt-6.3-astra", effort: "high" },
  "gpt-6.3-astra-xhigh": { id: "gpt-6.3-astra", effort: "xhigh" },
  "gpt-6.3-astra-max": { id: "gpt-6.3-astra", effort: "max" },
  "claude-opus-4": { id: "claude-opus-4-8", effort: "high" },
  "claude-opus-4-6": { id: "claude-opus-4-8", effort: "high" },
  "claude-sonnet-4": { id: "claude-sonnet-4-6", effort: "medium" },
  "claude-haiku-4": { id: "claude-haiku-4-5", effort: "low" },
  "claude-fable-5": { id: "claude-fable-5-2" },
  "gemini-3.5-pro": { id: "gemini-4-argon", effort: "high" },
  "deepseek-r2": { id: "deepseek-v4-pro", effort: "high" },
  "deepseek-v3.5": { id: "deepseek-v4-1-flash", effort: "low" },
  "grok-fast": { id: "grok-4.6", effort: "low" },
  "grok-4": { id: "grok-4.7", effort: "high" },
  "kimi-k2.5": { id: "kimi-k3", effort: "high" },
  "kimi-k2-thinking": { id: "kimi-k3.1-pro", effort: "high" },
  "glm-5": { id: "glm-5.4", effort: "high" },
  "glm-4.7-air": { id: "glm-5.1", effort: "low" },
  "qwen-3.5-max": { id: "qwen3.8-max", effort: "on" },
  "qwen-3.5-coder": { id: "qwen3.8-flash", effort: "off" },
};

export function isHubModelEffort(value: unknown): value is HubModelEffort {
  return typeof value === "string" && (HUB_MODEL_EFFORT_ORDER as readonly string[]).includes(value);
}

export function normalizeHubModelEffort(
  model: HubModelOption | null | undefined,
  effort?: string | null,
): HubModelEffort | undefined {
  if (!model?.supportedEfforts?.length) return undefined;
  if (isHubModelEffort(effort) && model.supportedEfforts.includes(effort)) {
    return effort;
  }
  return model.defaultEffort ?? model.supportedEfforts[0];
}

export function resolveHubModelAndEffort(input: {
  modelId?: string | null;
  modelLabel?: string | null;
  modelEffort?: string | null;
  engine?: DispatchEngine | null;
  candidates?: readonly HubModelOption[];
}): { model: HubModelOption | null; effort?: HubModelEffort } {
  const pool = input.candidates ?? (input.engine ? modelsForEngine(input.engine) : ALL_HUB_MODELS);
  const allPool = pool.length > 0 ? pool : ALL_HUB_MODELS;
  const rawId = input.modelId?.trim();
  let explicitEffort: HubModelEffort | undefined = isHubModelEffort(input.modelEffort)
    ? input.modelEffort
    : undefined;

  if (rawId) {
    const direct =
      allPool.find((m) => m.id === rawId) ?? ALL_HUB_MODELS.find((m) => m.id === rawId);
    if (direct) {
      return {
        model: direct,
        effort: normalizeHubModelEffort(direct, explicitEffort),
      };
    }
    const alias = LEGACY_MODEL_ALIASES[rawId.toLowerCase()];
    if (alias) {
      const target =
        allPool.find((m) => m.id === alias.id) ?? ALL_HUB_MODELS.find((m) => m.id === alias.id);
      if (target) {
        return {
          model: target,
          effort: normalizeHubModelEffort(target, explicitEffort ?? alias.effort),
        };
      }
    }
  }

  const rawLabel = input.modelLabel?.trim();
  if (rawLabel) {
    const lower = rawLabel.toLowerCase();
    if (!explicitEffort) {
      const effortMatch = lower.match(
        /(?:·|\s)(persistent|ultra|xhigh|medium|high|low|max|off|on)\b/,
      );
      if (effortMatch && isHubModelEffort(effortMatch[1])) {
        explicitEffort = effortMatch[1];
      }
    }
    const baseLabel = lower.split("·")[0]?.trim() || lower;
    const byExact =
      allPool.find(
        (m) =>
          m.label.toLowerCase() === baseLabel ||
          m.shortLabel.toLowerCase() === baseLabel ||
          lower.includes(m.label.toLowerCase()) ||
          lower.includes(m.shortLabel.toLowerCase()),
      ) ??
      ALL_HUB_MODELS.find(
        (m) => m.label.toLowerCase() === baseLabel || lower.includes(m.label.toLowerCase()),
      );
    if (byExact) {
      return {
        model: byExact,
        effort: normalizeHubModelEffort(byExact, explicitEffort),
      };
    }
    if (lower.includes("opus")) {
      const opus = ALL_HUB_MODELS.find((m) => m.id === "claude-opus-4-8") ?? null;
      return { model: opus, effort: normalizeHubModelEffort(opus, explicitEffort) };
    }
    if (lower.includes("sonnet")) {
      const sonnet = ALL_HUB_MODELS.find((m) => m.id === "claude-sonnet-4-6") ?? null;
      return { model: sonnet, effort: normalizeHubModelEffort(sonnet, explicitEffort) };
    }
    if (lower.includes("haiku")) {
      const haiku = ALL_HUB_MODELS.find((m) => m.id === "claude-haiku-4-5") ?? null;
      return { model: haiku, effort: normalizeHubModelEffort(haiku, explicitEffort) };
    }
    if (lower.includes("fable")) {
      const fable = ALL_HUB_MODELS.find((m) => m.id === "claude-fable-5-2") ?? null;
      return { model: fable, effort: normalizeHubModelEffort(fable, explicitEffort) };
    }
    if (lower.includes("astra")) {
      const astra = ALL_HUB_MODELS.find((m) => m.id === "gpt-6.3-astra") ?? null;
      return { model: astra, effort: normalizeHubModelEffort(astra, explicitEffort) };
    }
  }

  return { model: null, effort: explicitEffort };
}

/** Resolve historical model labels in the context of their engine. */
export function modelsForEngine(engine?: DispatchEngine | null): HubModelOption[] {
  if (!engine || engine === "dsh" || engine === "computer" || engine === "cursor") {
    return [...ALL_HUB_MODELS];
  }
  if (engine === "codex") {
    return ALL_HUB_MODELS.filter((m) => m.provider === "openai");
  }
  if (engine === "claude") {
    return ALL_HUB_MODELS.filter((m) => m.provider === "claude");
  }
  if (engine === "grok") {
    return ALL_HUB_MODELS.filter((m) => m.provider === "grok");
  }
  if (engine === "kimi") {
    return ALL_HUB_MODELS.filter((m) => m.provider === "kimi");
  }
  return [...ALL_HUB_MODELS];
}

export type HubSubAgentActionLog = {
  id: string;
  kind: "thinking" | "read" | "write" | "exec" | "waiting" | "reply";
  toolName?: string;
  target?: string;
  summary: string;
  startedAt: number;
  endedAt: number;
  failed?: boolean;
  running?: boolean;
};

export type HubSubAgentStep = {
  id: string;
  role: string;
  source: string;
  status: "done" | "running" | "needs_approval" | "queued" | "failed";
  summary: string;
  auditLog: string;
  sessionId?: string;
  engine?: DispatchEngine | null;
  workId?: string;
  encrypted?: boolean;
  /** Reported session metadata for the sidebar and collaboration timeline. */
  stageKey?: string;
  stageLabel?: string;
  modelId?: string;
  modelEffort?: HubModelEffort;
  modelLabel?: string;
  routingRationale?: string;
  costTier?: CollaborationCostTier;
  /** L2 Sub-Agent direct view state & messages */
  viewMode?: HubSubAgentViewMode;
  messages?: HubSubBotMessage[];
  dependsOn?: string[];
  startedAt?: number;
  updatedAt?: number;
  /** Fine-grained execution actions (thinking / read / write / exec / wait / reply) rendered in swimlanes & inspector. */
  actions?: HubSubAgentActionLog[];
  attachedSource?: "local_session" | "external_agent" | "auto_spawned";
  /** Only explicit links in legacy activity groups with a bound Next paper. */
  linkNotice?: { main: string; id: string };
  /** Real session / Managed PTY metadata projected from PersonalEvents */
  cwd?: string;
  managedTerminalId?: string;
  createdHere?: boolean;
  memberAlias?: string;
  memberSummary?: string;
  launchSkipApproval?: boolean;
};

export type HubDeliverable = {
  id: string;
  name: string;
  mode: "deliverable" | "pending_action";
  version?: string;
  meta: string;
  body: string;
  effectDesc?: string;
  cancelLabel?: string;
  confirmLabel?: string;
  actionDone?: boolean;
  path?: string;
};

export type HubApprovalPrompt = {
  question: string;
  options: readonly { id: string; label: string; tone: "primary" | "secondary" }[];
  previewDeliverableId?: string;
  resolvedText: string | null;
};

export type HubSubBotMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  at: number;
};

export type HubSpaceRun = {
  id: string;
  label: string;
  timeLabel: string;
  occurredAt: number;
  goal: string;
  status: "running" | "needs_approval" | "needs_input" | "attention" | "unknown" | "done" | "failed";
  errorSummary?: string | null;
  failureCode?: HubActivityItem["failureCode"];
  /** The user has read this failure; it stays in the task but no longer asks for attention. */
  failureRead?: boolean;
  messages?: HubSubBotMessage[];
  subAgents: HubSubAgentStep[];
  deliverables: HubDeliverable[];
  approvalPrompt?: HubApprovalPrompt | null;
  sourceActivityId?: string;
  observation?: WorkObservation;
  workId?: string;
  entryId?: string;
  sessionId?: string;
  engine?: DispatchEngine | null;
  engineLabel?: string;
  encrypted?: boolean;
  requestAction?: ConsoleRequestAction;
  commandText?: string;
};

export type HubTaskSpace = {
  id: string;
  kind?: HubSpaceKind;
  standaloneSessionId?: string;
  title: string;
  subtitle?: string;
  state: HubSpaceState;
  activationCount: number;
  ttlHours: number;
  lastActiveAt: number;
  scheduleLabel?: string | null;
  rules: string[];
  runs: HubSpaceRun[];
  canSplitNew?: boolean;
  /** Optional link to live dispatch work/session IDs */
  linkedWorkIds?: string[];
  linkedSessionIds?: string[];
  /** An explicit rename overrides even a title that resembles an engine placeholder. */
  titleLocked?: boolean;
  /** Bound PersonalEvent.main (`nc-...`) when backed by real PersonalEvents engine */
  personalEventMain?: string;
  personalMark?: string;
  /** One Agent the user opened directly, without a Personal Agent. */
  independent?: boolean;
  /** Local Next chat created on first send in an imported group.
   * run.sessionId always belongs to the source and must not be repurposed. */
  importedMainSessionId?: string;
  renames?: (WorkspaceRename & { main: string })[];
  /** Timestamp set when user explicitly archives this space so in-flight activity never immediately reverts it. */
  manuallyArchivedAt?: number;
};

export type HubMemoryItem = {
  id: string;
  chapter: string;
  title: string;
  source: string;
  editable: boolean;
  createdAt: number;
};

export type HubFocusBuckets = {
  pending: HubTaskSpace[];
  running: HubTaskSpace[];
  standing: HubTaskSpace[];
  archived: HubTaskSpace[];
};

export const TTL_LV1_HOURS = 24;
export const TTL_LV2_HOURS = 168;

export function createWorkspaceSpace(
  spaces: readonly HubTaskSpace[],
  input: {
    title: string;
    goal?: string;
    initialPrompt?: string;
    subtitle?: string;
    initialSubAgents?: HubSubAgentStep[];
    rules?: string[];
  },
  now = Date.now(),
): { spaces: HubTaskSpace[]; spaceId: string; runId: string } {
  const prompt = input.initialPrompt?.trim();
  const cleanTitle = input.title.trim() || desktopI18n(readDesktopLocale()).t("hub-workspace.newWorkspace2");
  const spaceId = `space:ws:${now}:${Math.random().toString(36).slice(2, 6)}`;
  const runId = `run:${now}`;
  const goal = (input.goal ?? cleanTitle).trim();
  const initialAgents = input.initialSubAgents ?? [];

  const created: HubTaskSpace = {
    id: spaceId,
    kind: "workspace",
    title: cleanTitle,
    subtitle: input.subtitle ?? goal.slice(0, 32),
    state: "active",
    activationCount: 1,
    ttlHours: TTL_LV1_HOURS,
    lastActiveAt: now,
    rules: input.rules ?? [],
    runs: [
      {
        id: runId,
        label: desktopI18n(readDesktopLocale()).t("hub-workspace.thisRun"),
        timeLabel: desktopI18n(readDesktopLocale()).t("agents.sessionCatalog.justNow"),
        occurredAt: now,
        goal,
        status: initialAgents.some((agent) => agent.status === "running") ? "running" : "done",
        messages: prompt
          ? [{ id: `msg:user:${now}`, role: "user", text: prompt, at: now }]
          : [],
        subAgents: initialAgents,
        deliverables: [],
      },
    ],
  };
  return { spaces: [created, ...spaces], spaceId, runId };
}

export function createChatSessionSpace(
  spaces: readonly HubTaskSpace[],
  input: { title?: string; initialPrompt?: string; standaloneSessionId?: string },
  now = Date.now(),
): { spaces: HubTaskSpace[]; spaceId: string; runId: string } {
  const sessionId = input.standaloneSessionId;
  const spaceId = sessionId
    ? standaloneChatSpaceId(sessionId)
    : `space:chat:${now}:${Math.random().toString(36).slice(2, 6)}`;
  const existing = spaces.find((space) => space.id === spaceId);
  const first = existing?.runs[0];
  const prompt = input.initialPrompt?.trim();
  const title = input.title?.trim() || derivePromptTitle(prompt ?? "", existing?.title || desktopI18n(readDesktopLocale()).t("hub-workspace.newChat2"));
  const runId = first?.id ?? `run:chat:${sessionId || now}`;
  const messages = first?.messages ?? [];
  const run: HubSpaceRun = {
    label: desktopI18n(readDesktopLocale()).t("hub-workspace.thisRun"),
    timeLabel: desktopI18n(readDesktopLocale()).t("agents.sessionCatalog.justNow"),
    occurredAt: now,
    goal: prompt || title,
    ...first,
    id: runId,
    status: "done",
    messages: prompt
      ? [...messages, { id: `msg:user:${now}`, role: "user", text: prompt, at: now }]
      : messages,
    subAgents: [],
    deliverables: [],
    ...(sessionId ? { sessionId, engine: "computer", engineLabel: "Next" } : {}),
  };
  const chat: HubTaskSpace = {
    state: "active",
    activationCount: 1,
    ttlHours: TTL_LV2_HOURS,
    rules: [],
    ...existing,
    id: spaceId,
    kind: "chat",
    title,
    lastActiveAt: now,
    runs: [run, ...(existing?.runs.slice(1) ?? [])],
    ...(sessionId ? { standaloneSessionId: sessionId, linkedSessionIds: [sessionId] } : {}),
  };
  return { spaces: [chat, ...spaces.filter((space) => space.id !== spaceId)], spaceId, runId };
}

// =========================================================================
// Shared React Context (Syncs DesktopSidebar HubFocusSidebar <-> NextHubView)
// =========================================================================
export type HubSpacesController = {
  sidebarPlaces?: ReturnType<typeof useStoredPlaces>;
  claudeTurns?: ClaudeTurns;
  homeSpace?: HubTaskSpace;
  spaces: HubTaskSpace[];
  buckets: HubFocusBuckets;
  selectedSpaceId: string | null;
  selectedRunId: string | null;
  selectedSubAgentId: string | null;
  selectedToolId: string | null;
  /** The sidebar row the open tool belongs to. Null for the global Next. */
  selectedToolSpaceId: string | null;
  selectTool: (id: string, spaceId: string | null) => void;
  focusLevel: HubFocusLevel;
  expandedSpaceIds: string[];
  memories: HubMemoryItem[];
  selectSpace: (spaceId: string | null, runId?: string | null, subAgentId?: string | null) => void;
  selectSubAgent: (spaceId: string, subAgentId: string, runId?: string | null) => void;
  toggleSpaceExpanded: (spaceId: string) => void;
  setSpaceExpanded: (spaceId: string, expanded: boolean) => void;
  createWorkspace: (
    input: Parameters<typeof createWorkspaceSpace>[1],
    options?: { select?: boolean },
  ) => {
    spaceId: string;
    runId: string;
  };
  createChatSession: (
    input: Parameters<typeof createChatSessionSpace>[1],
    options?: { select?: boolean },
  ) => {
    spaceId: string;
    runId: string;
  };
  promoteChatToWorkspace: (spaceId: string) => void;
  attachSubAgent: (spaceId: string, step: Omit<HubSubAgentStep, "id"> & { id?: string }) => string;
  sendSubAgentMessage: (spaceId: string, runId: string, subAgentId: string, text: string) => void;
  setSubAgentViewMode: (spaceId: string, subAgentId: string, viewMode: HubSubAgentViewMode) => void;
  resolveSpaceApproval: (
    spaceId: string,
    runId: string,
    optionLabel: string,
    resolvedBy?: "subdot" | "master_dot_proxy",
  ) => void;
  restoreSpace: (spaceId: string) => void;
  togglePin: (spaceId: string) => void;
  renameSpace?: (spaceId: string, title: string) => void;
  archiveSpace: (spaceId: string) => void;
  splitRun: (spaceId: string, runId: string) => string | null;
  reviveMatchedSpace: (matched: HubTaskSpace, prompt: string) => void;
  addMemory: (chapter: string, title: string, source?: string) => void;
  removeMemory: (memoryId: string) => void;
  setSpacesDirect?: (updater: (prev: HubTaskSpace[]) => HubTaskSpace[]) => void;
};

export const HubSpacesContext = createContext<HubSpacesController | null>(null);

export function useOptionalHubSpaces(): HubSpacesController | null {
  return useContext(HubSpacesContext);
}
