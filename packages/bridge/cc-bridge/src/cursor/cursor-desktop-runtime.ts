import { resolveCliForLaunch } from "../cli-paths.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import { promisify } from "node:util";
import { cursorDesktopHistoryErrorKind, readCursorNativeHistory, withCursorDesktopHistoryRetry } from "./cursor-native-history.js";
import { cursorNativeFollowPage, type CursorNativeFollowSnapshot } from "./cursor-native-follow.js";
import { newestCursorHistoryCut } from "./cursor-history-media.js";
import {
  discoverCursorDesktopInstances,
  listCursorDesktopThreads,
  readCursorDesktopBridgeConfiguration,
  sendCursorDesktopMessage,
  type CursorDesktopBridgeConfiguration,
  type CursorDesktopInstance,
  type CursorDesktopSendResult,
  type CursorDesktopThread,
} from "./cursor-desktop-bridge.js";
import {
  cursorDesktopOpenWindowCursor,
  cursorDesktopOpenWindowStart,
  discoverCursorDesktopTranscripts,
  locateCursorDesktopTranscript,
  readCursorDesktopTranscript,
  type CursorDesktopHistoryCursor,
  type CursorDesktopHistoryPage,
  type CursorDesktopTranscriptEntry,
} from "./cursor-desktop-transcript.js";
import {
  cursorDesktopFileEndCursor,
  cursorDesktopFollowStartCursor,
  cursorFollowCursorStorePath,
  cursorFollowPollErrorPage,
  followCursorDesktopTranscript,
  loadCursorFollowCursorStore,
  saveCursorFollowCursorStore,
  type CursorDesktopFollow,
  type CursorDesktopLiveTrigger,
} from "./cursor-live-ports.js";
import {
  cursorWritableTwinStorePath,
  loadCursorWritableTwinStore,
  rememberWritableTwin,
  resolveWritableTwin,
  saveCursorWritableTwinStore,
} from "./cursor-writable-twin.js";
import {
  cursorCreatedTerminalStorePath,
  loadCursorCreatedTerminalStore,
  rememberCreatedTerminal,
  saveCursorCreatedTerminalStore,
} from "./cursor-created-terminals.js";
import {
  cursorDesktopUnsupportedCapabilities,
  type CursorDesktopCapabilitySnapshot,
} from "./cursor-bridge-contract.js";
import { defaultInjectCursorTui } from "./cursor-host-tui.js";
import { createCursorAcpClient } from "./acp-client.js";
import {
  egressGatedSpawn,
  type EngineEgressPolicy,
  type EngineEgressResolver,
} from "../engine-egress.js";
import { homedir } from "node:os";
import { stripMarkdownImageMarkup } from "../image-refs.js";
import {
  emptyCursorSidebarState,
  projectCursorSidebar,
  readCursorDesktopSidebarState,
  readCursorSidebarWriteState,
  writeCursorSidebarMutation,
  type CursorSidebarRead,
  type CursorSidebarState,
  type CursorSidebarSurface,
  type CursorSidebarUnavailableReason,
} from "./cursor-desktop-sidebar.js";

const execFileAsync = promisify(execFile);
const MAX_INTENT_CACHE = 2_048;
const MAX_PROMPT_BYTES = 200 * 1024;
/** Desktop history only reads bounded windows/pages (never from byte 0), so a
 * long transcript keeps its readable newest window instead of failing. */
const WINDOWED_JSONL = { maxFileBytes: Number.MAX_SAFE_INTEGER };

function jsonlLineOffset(event: CursorDesktopHistoryPage["events"][number] | undefined): number | undefined {
  if (!event || event.kind !== "content" || typeof event.block !== "object" || event.block === null) return undefined;
  const block = event.block as Record<string, unknown>;
  const desktop = block.cursorDesktop as { lineByteOffset?: unknown } | undefined;
  if (Number.isSafeInteger(desktop?.lineByteOffset)) return Number(desktop?.lineByteOffset);
  const id = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : "";
  const match = /^cursor-desktop:(\d+):/.exec(id);
  return match ? Number(match[1]) : undefined;
}

/** Keep the newest whole-record suffix within the protected window budget; the
 * returned boundary is the older-page cursor for everything before it. */
function newestJsonlWindow(
  events: CursorDesktopHistoryPage["events"],
  start: CursorDesktopHistoryCursor,
  budget?: number,
): { events: CursorDesktopHistoryPage["events"]; before: CursorDesktopHistoryCursor | null } {
  const cut = newestCursorHistoryCut(events, (index) => {
    const offset = jsonlLineOffset(events[index]);
    return offset !== undefined && offset > start.offset && jsonlLineOffset(events[index - 1]) !== offset;
  }, budget);
  if (cut === 0) return { events, before: start.offset > 0 ? start : null };
  return { events: events.slice(cut), before: { inode: start.inode, offset: jsonlLineOffset(events[cut])! } };
}

export type CursorDesktopSession = CursorDesktopCapabilitySnapshot & {
  sessionId: string;
  nativeThreadId: string;
  runtimeKind: "desktop";
  protocol: "desktop_bridge";
  historyKind: "cursor_desktop";
  sourceDeviceId: string;
  title: string;
  source: "local" | "cloud" | "draft" | "claude-code" | "transcript";
  status: "idle" | "running" | "completed" | "error" | "unknown";
  updatedAt: number;
  transcriptPath?: string;
  projectKey?: string;
  cwd?: string;
  pinned: boolean;
  pinnedPosition: number | null;
  repositoryId: string;
  repositoryName: string;
  repositoryPosition: number;
  snapshotPosition: number;
  surface: CursorSidebarSurface;
  archived: boolean;
};

export type CursorDesktopPublicSession = Omit<
  CursorDesktopSession,
  "nativeThreadId" | "transcriptPath" | "projectKey"
>;

export type CursorDesktopOperationResult = {
  accepted: boolean;
  code: string;
  safeToRetry: boolean;
  sessionId?: string;
  replyText?: string;
};

export type CursorDesktopRuntimeDependencies = {
  discoverInstances: () => Promise<CursorDesktopInstance[]>;
  listThreads: (instances: CursorDesktopInstance[]) => Promise<CursorDesktopThread[]>;
  discoverTranscripts: () => Promise<CursorDesktopTranscriptEntry[]>;
  readConfiguration: () => Promise<CursorDesktopBridgeConfiguration | undefined>;
  readSidebarState: () => Promise<CursorSidebarRead>;
  sendMessage: (
    thread: CursorDesktopThread,
    text: string,
    force: boolean,
  ) => Promise<CursorDesktopSendResult>;
  launchCursor: (workspace?: string) => Promise<void>;
  injectPrompt: (input: {
    threadId: string;
    text: string;
    workspace?: string;
    model?: string;
    images?: Array<{ data: string; mimeType: string }>;
    onHandoff?: () => void;
  }) => Promise<{ ok: boolean; error?: string; text?: string }>;
  createSession: (input: {
    cwd: string;
    text: string;
    model?: string;
    images?: Array<{ data: string; mimeType: string }>;
    beforePrompt?: (sessionId: string) => Promise<boolean>;
    onHandoff?: () => void;
  }) => Promise<{ ok: boolean; error?: string; sessionId?: string }>;
  injectTui: (input: {
    threadId: string;
    text: string;
    workspace?: string;
    model?: string;
    transcriptPath?: string;
  }) => Promise<{ ok: boolean; typed?: boolean }>;
  sleep: (milliseconds: number) => Promise<void>;
  realpath: (value: string) => Promise<string>;
  statDirectory: (value: string) => Promise<boolean>;
};

export type CursorDesktopRuntimeOptions = {
  sourceDeviceId: string;
  cursorCliPath: string;
  discoveryRoot?: string;
  projectsRoot?: string;
  nativeHistoryPath?: string;
  /** Protected history window budget; tests may lower the contract default. */
  historyWindowBytes?: number;
  launchPollAttempts?: number;
  launchPollIntervalMs?: number;
  createPreviouslyVerified?: boolean;
  writableTwinStorePath?: string;
  createdTerminalStorePath?: string;
  dependencies?: Partial<CursorDesktopRuntimeDependencies>;
  /** cursor-agent egress (engine-egress.ts); absent = live probe, no config. */
  egress?: { policy?: EngineEgressPolicy; resolve?: EngineEgressResolver };
};

export type CursorDesktopRuntimeHealth = {
  /** Live managed ACP execution; independent of the native Desktop endpoint. */
  acpExecutionReady?: boolean;
  configured: boolean;
  connected: boolean;
  supported: boolean;
  canList: boolean;
  canSend: boolean;
  canCreate: boolean;
  desktopVersion?: string;
  capabilityRevision: string;
};

export const CURSOR_DESKTOP_CAPABILITY_REVISION =
  "105da0ed0704d815e3f1fe33dba4ab0f34df1c83ff0d2c07f4c70b4360c04471";

export function canonicalCursorDesktopSessionId(
  sourceDeviceId: string,
  nativeThreadId: string,
): string {
  if (!sourceDeviceId || sourceDeviceId.length > 256) {
    throw new Error("cursor_desktop_source_device_invalid");
  }
  if (!nativeThreadId || nativeThreadId.length > 512) {
    throw new Error("cursor_desktop_thread_id_invalid");
  }
  const digest = createHash("sha256").update(nativeThreadId).digest("hex");
  return `desktop:${sourceDeviceId}:${digest}`;
}

async function cursorAgentPath(): Promise<string | undefined> {
  const agent = resolveCliForLaunch("cursor");
  try {
    await fsp.access(agent);
    return agent;
  } catch {
    return undefined;
  }
}

async function assertWorkspace(cwd: string | undefined): Promise<string | undefined> {
  if (!cwd) return undefined;
  try {
    if ((await fsp.stat(cwd)).isDirectory()) return cwd;
  } catch {
    return undefined;
  }
  return undefined;
}

function acpPromptBlocks(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (text.trim()) blocks.push({ type: "text", text });
  for (const image of images ?? []) {
    if (!image.data || !image.mimeType) continue;
    blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return blocks;
}

async function promptUntilHandoff(
  client: ReturnType<typeof createCursorAcpClient>,
  threadId: string,
  blocks: Array<Record<string, unknown>>,
  onHandoff?: () => void,
): Promise<void> {
  const intentId = `acp:${threadId.slice(0, 8)}:${Date.now()}`;
  const off = client.onEvent((event) => {
    if (
      event.kind === "delivery" &&
      event.intentId === intentId &&
      event.state === "acceptedByACP"
    ) {
      onHandoff?.();
    }
  });
  try {
    await client.prompt(threadId, blocks, intentId);
  } finally {
    off();
  }
}

type CursorAgentSpawn = ReturnType<typeof egressGatedSpawn>;

async function defaultInjectPrompt(input: {
  threadId: string;
  text: string;
  workspace?: string;
  model?: string;
  images?: Array<{ data: string; mimeType: string }>;
  onHandoff?: () => void;
}, spawn?: CursorAgentSpawn): Promise<{ ok: boolean; error?: string; text?: string }> {
  const agent = await cursorAgentPath();
  if (!agent) return { ok: false, error: "cursor_agent_missing" };
  const cwd = await assertWorkspace(input.workspace);
  if (!cwd) return { ok: false, error: "cursor_desktop_workspace_invalid" };
  const blocks = acpPromptBlocks(input.text, input.images);
  if (!blocks.length) return { ok: false, error: "cursor_desktop_prompt_invalid" };
  const client = createCursorAcpClient({
    args: ["acp"],
    cwd,
    spawn,
  });
  try {
    await client.initialize();
    try {
      await client.resumeSession({ sessionId: input.threadId, cwd });
    } catch {
      await client.loadSession({ sessionId: input.threadId, cwd });
    }
    await promptUntilHandoff(client, input.threadId, blocks, input.onHandoff);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message.slice(0, 4_096) };
  } finally {
    await client.stop("cursor desktop acp send complete").catch(() => undefined);
  }
}

async function defaultCreateSession(input: {
  cwd: string;
  text: string;
  model?: string;
  images?: Array<{ data: string; mimeType: string }>;
  beforePrompt?: (sessionId: string) => Promise<boolean>;
  onHandoff?: () => void;
}, spawn?: CursorAgentSpawn): Promise<{ ok: boolean; error?: string; sessionId?: string }> {
  const agent = await cursorAgentPath();
  if (!agent) return { ok: false, error: "cursor_agent_missing" };
  const cwd = await assertWorkspace(input.cwd);
  if (!cwd) return { ok: false, error: "cursor_desktop_workspace_invalid" };
  const blocks = acpPromptBlocks(input.text, input.images);
  if (!blocks.length) return { ok: false, error: "cursor_desktop_prompt_invalid" };
  const client = createCursorAcpClient({
    args: ["acp"],
    cwd,
    spawn,
  });
  try {
    await client.initialize();
    const opened = await client.newSession({ cwd });
    if (input.beforePrompt && !(await input.beforePrompt(opened.sessionId))) {
      return { ok: false, error: "cursor_desktop_create_unavailable" };
    }
    await promptUntilHandoff(client, opened.sessionId, blocks, input.onHandoff);
    return { ok: true, sessionId: opened.sessionId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message.slice(0, 4_096) };
  } finally {
    await client.stop("cursor desktop acp create complete").catch(() => undefined);
  }
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function result(
  accepted: boolean,
  code: string,
  safeToRetry: boolean,
  sessionId?: string,
): CursorDesktopOperationResult {
  return { accepted, code, safeToRetry, ...(sessionId ? { sessionId } : {}) };
}

export class CursorDesktopRuntime {
  private readonly dependencies: CursorDesktopRuntimeDependencies;
  private readonly launchPollAttempts: number;
  private readonly launchPollIntervalMs: number;
  private readonly sessions = new Map<string, CursorDesktopSession>();
  private readonly threads = new Map<string, CursorDesktopThread>();
  private readonly intentCache = new Map<string, Promise<CursorDesktopOperationResult>>();
  private lastInstances: CursorDesktopInstance[] = [];
  private createTail: Promise<void> = Promise.resolve();
  private readonly sendTails = new Map<string, Promise<void>>();
  private readonly follows = new Map<string, CursorDesktopFollow>();
  private readonly nativeHistorySessions = new Set<string>();
  private readonly lastFollowCursors = new Map<string, CursorDesktopHistoryCursor>();
  private readonly followCursorStorePath = cursorFollowCursorStorePath();
  private createVerified: boolean;
  private configuredObserved: boolean;
  private supportedObserved: boolean;
  private lastSidebarRead: CursorSidebarRead = {
    authority: "unavailable",
    reason: "storage_unavailable",
  };
  private lastUsableSidebarState: CursorSidebarState | undefined;
  private writableTwins: Record<string, string>;
  private readonly writableTwinStorePath: string;
  private createdTerminals: Record<string, { cwd: string }>;
  private readonly createdTerminalStorePath: string;

  constructor(private readonly options: CursorDesktopRuntimeOptions) {
    if (!options.sourceDeviceId) throw new Error("cursor_desktop_source_device_invalid");
    if (!options.cursorCliPath) throw new Error("cursor_desktop_cli_path_invalid");
    const launchCursor = async (workspace?: string): Promise<void> => {
      if (workspace) {
        await execFileAsync(options.cursorCliPath, ["--chat", workspace], {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
        });
        return;
      }
      await execFileAsync("/usr/bin/open", ["-a", "Cursor"], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      });
    };
    const agentSpawn = egressGatedSpawn("cursor", options.egress?.policy ?? {}, {
      resolve: options.egress?.resolve,
    });
    this.dependencies = {
      discoverInstances: () =>
        discoverCursorDesktopInstances({ discoveryRoot: options.discoveryRoot }),
      listThreads: listCursorDesktopThreads,
      discoverTranscripts: () =>
        discoverCursorDesktopTranscripts({ projectsRoot: options.projectsRoot }),
      readConfiguration: () => readCursorDesktopBridgeConfiguration(),
      readSidebarState: () => readCursorDesktopSidebarState(),
      sendMessage: sendCursorDesktopMessage,
      launchCursor,
      injectPrompt: (input) => defaultInjectPrompt(input, agentSpawn),
      createSession: (input) => defaultCreateSession(input, agentSpawn),
      injectTui: (input) =>
        defaultInjectCursorTui({ ...input, egress: options.egress }),
      sleep: defaultSleep,
      realpath: fsp.realpath,
      statDirectory: async (value) => (await fsp.stat(value)).isDirectory(),
      ...options.dependencies,
    };
    this.launchPollAttempts = Math.max(1, Math.min(options.launchPollAttempts ?? 20, 60));
    this.launchPollIntervalMs = Math.max(
      0,
      Math.min(options.launchPollIntervalMs ?? 500, 5_000),
    );
    this.createVerified = options.createPreviouslyVerified === true;
    this.configuredObserved = options.createPreviouslyVerified === true;
    this.supportedObserved = options.createPreviouslyVerified === true;
    this.writableTwinStorePath =
      options.writableTwinStorePath ?? cursorWritableTwinStorePath();
    this.writableTwins = loadCursorWritableTwinStore(this.writableTwinStorePath);
    this.createdTerminalStorePath =
      options.createdTerminalStorePath ?? cursorCreatedTerminalStorePath();
    this.createdTerminals = loadCursorCreatedTerminalStore(
      this.createdTerminalStorePath,
    );
    for (const [sessionId, cursor] of loadCursorFollowCursorStore(this.followCursorStorePath)) {
      this.lastFollowCursors.set(sessionId, cursor);
    }
  }

  async refresh(): Promise<CursorDesktopSession[]> {
    const [instances, configuredSetting, sidebarRead] = await Promise.all([
      this.dependencies.discoverInstances(),
      this.dependencies.readConfiguration().catch(() => undefined),
      this.dependencies.readSidebarState().catch(
        (): CursorSidebarRead => ({
          authority: "unavailable",
          reason: "query_failed",
        }),
      ),
    ]);
    this.lastSidebarRead = sidebarRead;
    if (sidebarRead.authority !== "unavailable") {
      this.lastUsableSidebarState = sidebarRead.state;
    }
    const sidebarState = sidebarRead.authority === "unavailable"
      ? this.lastUsableSidebarState ?? emptyCursorSidebarState()
      : sidebarRead.state;
    const glassList = sidebarRead.authority === "verified";
    const transcripts = await this.dependencies.discoverTranscripts();
    const threads = instances.length > 0
      ? await this.dependencies.listThreads(instances)
      : [];
    this.lastInstances = instances;
    if (configuredSetting !== undefined) {
      this.supportedObserved = configuredSetting.supported;
      this.configuredObserved = configuredSetting.configured;
    }
    if (instances.length > 0) {
      this.supportedObserved = true;
      this.configuredObserved = true;
    }
    this.threads.clear();
    for (const thread of threads) this.threads.set(thread.id, thread);

    const transcriptById = new Map(
      transcripts.map((entry) => [entry.nativeThreadId, entry] as const),
    );
    const nativeIds = new Set<string>();
    if (glassList) {
      const pinned = new Set(sidebarState.pinnedIds);
      for (const pinnedId of pinned) nativeIds.add(pinnedId);
      for (const [composerId, composer] of Object.entries(sidebarState.composers)) {
        if (composer.draft && !pinned.has(composerId)) continue;
        nativeIds.add(composerId);
      }
    } else {
      for (const thread of threads) nativeIds.add(thread.id);
    }
    const hiddenTwinIds = new Set(Object.values(this.writableTwins));
    for (const entry of transcripts) {
      if (hiddenTwinIds.has(entry.nativeThreadId)) continue;
      nativeIds.add(entry.nativeThreadId);
    }
    for (const createdId of Object.keys(this.createdTerminals)) {
      if (hiddenTwinIds.has(createdId)) continue;
      nativeIds.add(createdId);
    }
    const nextSessions = new Map<string, CursorDesktopSession>();
    for (const nativeThreadId of nativeIds) {
      const thread = this.threads.get(nativeThreadId);
      const transcript = transcriptById.get(nativeThreadId);
      const composer = sidebarState.composers[nativeThreadId];
      const session = this.buildSession(
        nativeThreadId,
        thread,
        transcript,
        instances.length > 0 || Boolean(transcript) || Boolean(composer),
        instances.length > 0 || this.configuredObserved || Boolean(composer),
      );
      nextSessions.set(session.sessionId, session);
    }
    const painted = projectCursorSidebar(
      [...nextSessions.values()].map((session) => ({
        nativeThreadId: session.nativeThreadId,
        updatedAt: session.updatedAt,
        cwd: session.cwd,
        projectKey: session.projectKey,
        inDesktopList: this.threads.has(session.nativeThreadId),
      })),
      sidebarState,
    );
    this.sessions.clear();
    for (const row of painted) {
      const session = [...nextSessions.values()].find(
        (candidate) => candidate.nativeThreadId === row.nativeThreadId,
      );
      if (!session) continue;
      this.sessions.set(session.sessionId, {
        ...session,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        updatedAt: sidebarState.composers[row.nativeThreadId]?.lastUpdatedAt ?? session.updatedAt,
        pinned: row.pinned,
        pinnedPosition: row.pinnedPosition,
        repositoryId: row.repositoryId,
        repositoryName: row.repositoryName,
        repositoryPosition: row.repositoryPosition,
        snapshotPosition: row.snapshotPosition,
        surface: row.surface,
        archived: row.archived,
      });
    }
    return this.localSessions();
  }

  sidebarSnapshot():
    | { authority: "verified"; fingerprint: string }
    | { authority: "cached"; reason: "native_key_absent" }
    | { authority: "unavailable"; reason: CursorSidebarUnavailableReason } {
    if (this.lastSidebarRead.authority === "verified") {
      return {
        authority: "verified",
        fingerprint: this.lastSidebarRead.fingerprint,
      };
    }
    return { ...this.lastSidebarRead };
  }

  localSessions(): CursorDesktopSession[] {
    return [...this.sessions.values()].sort(
      (left, right) =>
        left.snapshotPosition - right.snapshotPosition ||
        left.sessionId.localeCompare(right.sessionId),
    );
  }

  async mutateSidebar(
    nativeThreadId: string,
    change: { pinned?: boolean; archived?: boolean },
  ): Promise<{ ok: boolean; code: string }> {
    const current = await readCursorSidebarWriteState();
    if (!current) return { ok: false, code: "cursor_sidebar_unavailable" };
    const home = homedir();
    const written = await writeCursorSidebarMutation(current, nativeThreadId, change, {
      pinnedStoragePath: `${home}/Library/Application Support/Cursor/User/workspaceStorage/empty-window/state.vscdb`,
      globalStoragePath: `${home}/Library/Application Support/Cursor/User/globalStorage/state.vscdb`,
    });
    return { ok: written.ok, code: written.code };
  }

  publicSessions(): CursorDesktopPublicSession[] {
    return this.localSessions().map((session) => {
      const { nativeThreadId: _native, transcriptPath: _path, projectKey: _project, ...publicSession } = session;
      return publicSession;
    });
  }

  capabilitySnapshot(): CursorDesktopRuntimeHealth {
    const connected = this.lastInstances.length > 0;
    const supported = connected || this.supportedObserved;
    const configured = connected || this.configuredObserved;
    const version = this.lastInstances[0]?.appVersion;
    return {
      configured,
      connected,
      supported,
      canList: connected || this.sessions.size > 0,
      canSend: connected || configured || this.sessions.size > 0,
      canCreate: this.createVerified,
      ...(version ? { desktopVersion: version } : {}),
      capabilityRevision: CURSOR_DESKTOP_CAPABILITY_REVISION,
    };
  }

  async ensureTranscriptPath(sessionId: string): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("cursor_desktop_history_unavailable");
    if (session.transcriptPath) return session.transcriptPath;
    const found = await locateCursorDesktopTranscript(session.nativeThreadId, {
      projectsRoot: this.options.projectsRoot,
    });
    if (!found) throw new Error("cursor_desktop_history_unavailable");
    session.transcriptPath = found.transcriptPath;
    session.projectKey = found.projectKey;
    return found.transcriptPath;
  }

  async readContinuationSettings(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("cursor_source_settings_unavailable");
    const { readCursorContinuationSettings } = await import("./cursor-continuation-settings.js");
    try {
      return readCursorContinuationSettings(session.nativeThreadId, this.options.nativeHistoryPath);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("cursor_source_settings_")) throw error;
      throw new Error("cursor_source_settings_unavailable", { cause: error });
    }
  }

  async readContinuationContext(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("cursor_context_unavailable");
    // The legacy map has no account/intent evidence. Do not silently create a
    // second continuation or adopt that execution into the current account.
    if (this.writableTwins[session.nativeThreadId]) {
      throw new Error("cursor_legacy_binding_unverified");
    }
    if (session.status === "running") throw new Error("cursor_context_source_running");
    const { readCursorNativeContinuationContext } = await import("./cursor-native-continuation.js");
    try {
      return await readCursorNativeContinuationContext(session.nativeThreadId, this.options.nativeHistoryPath);
    } catch (error) {
      // Only a transcript-only legacy source may use JSONL. An incomplete
      // native source must never silently fall back to an older export.
      const missing = error instanceof Error && error.cause instanceof Error &&
        ["cursor_desktop_history_missing", "no such table: cursorDiskKV"].includes(error.cause.message);
      if (!missing || !session.transcriptPath || this.nativeHistorySessions.has(sessionId) ||
          this.lastUsableSidebarState?.composers[session.nativeThreadId]) throw error;
    }
    const { readCursorContinuationContext } = await import("./cursor-continuation-context.js");
    return readCursorContinuationContext(session.transcriptPath);
  }

  async readHistory(
    sessionId: string,
    cursor: CursorDesktopHistoryCursor,
  ): Promise<CursorDesktopHistoryPage> {
    const file = await this.ensureTranscriptPath(sessionId);
    const page = await readCursorDesktopTranscript(file, cursor, WINDOWED_JSONL);
    if (!page.reset) return page;
    const start = cursorDesktopOpenWindowStart(file, WINDOWED_JSONL);
    const replacement = await readCursorDesktopTranscript(file, start, WINDOWED_JSONL);
    return { ...replacement, reset: true, windowStart: start };
  }

  async historyWindowStart(sessionId: string): Promise<CursorDesktopHistoryCursor> {
    const file = await this.ensureTranscriptPath(sessionId);
    return cursorDesktopOpenWindowStart(file, WINDOWED_JSONL);
  }

  async readOlderHistory(sessionId: string, before: CursorDesktopHistoryCursor) {
    if (before.inode?.startsWith("sqlite:")) {
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error("cursor_desktop_history_unavailable");
      return readCursorNativeHistory(session.nativeThreadId, { file: this.options.nativeHistoryPath, before, windowBytes: this.options.historyWindowBytes });
    }
    const file = await this.ensureTranscriptPath(sessionId);
    let start: CursorDesktopHistoryCursor | undefined;
    try {
      start = cursorDesktopOpenWindowStart(file, { ...WINDOWED_JSONL, endOffset: before.offset, olderPage: true });
    } catch (error) {
      // An older record too large for one page is explicit; others are stale.
      if (cursorDesktopHistoryErrorKind(error) === "too_large") throw error;
    }
    if (!start || start.inode !== before.inode || start.offset >= before.offset) {
      throw new Error("cursor_desktop_history_cursor_stale");
    }
    const events: CursorDesktopHistoryPage["events"] = [];
    let cursor = start;
    for (let count = 0; count < 8; count++) {
      const page = await readCursorDesktopTranscript(file, cursor, { ...WINDOWED_JSONL, endOffset: before.offset });
      if (page.reset || page.inode !== before.inode) throw new Error("cursor_desktop_history_cursor_stale");
      events.push(...page.events);
      if (page.eof) return { events, before: start.offset > 0 ? start : null, cursor: { inode: page.inode, offset: page.nextOffset } };
      cursor = { inode: page.inode, offset: page.nextOffset };
    }
    throw new Error("cursor_desktop_history_page_too_large");
  }

  hasFollow(sessionId: string): boolean {
    return this.follows.has(sessionId);
  }

  async readHistorySnapshot(
    sessionId: string,
    options: { nativeFollowFrom?: CursorDesktopHistoryCursor | null } = {},
  ): Promise<{ events: CursorDesktopHistoryPage["events"]; before: CursorDesktopHistoryCursor | null; cursor?: CursorDesktopHistoryCursor }> {
    // Resolve the conversation once per read: an unreadable catalog is one
    // refresh and one explicit failure, never a refresh per retry attempt.
    let session = this.sessions.get(sessionId);
    if (!session) {
      await this.refresh();
      session = this.sessions.get(sessionId);
    }
    // Absence from a catalog that could not be read proves nothing about
    // this conversation. Only a readable catalog may report it missing.
    if (!session) {
      throw new Error(this.lastSidebarRead.authority === "unavailable"
        ? "cursor_desktop_history_unavailable" : "cursor_desktop_history_missing");
    }
    const resolved = session;
    const native = { file: this.options.nativeHistoryPath, windowBytes: this.options.historyWindowBytes,
      ...(options.nativeFollowFrom !== undefined ? { followFrom: options.nativeFollowFrom } : {}) };
    return withCursorDesktopHistoryRetry(async () => {
      if (this.nativeHistorySessions.has(sessionId)) {
        return readCursorNativeHistory(resolved.nativeThreadId, native);
      }
      if (!resolved.transcriptPath) {
        const found = await locateCursorDesktopTranscript(resolved.nativeThreadId, { projectsRoot: this.options.projectsRoot });
        if (found) resolved.transcriptPath = found.transcriptPath;
        else {
          const snapshot = await readCursorNativeHistory(resolved.nativeThreadId, native);
          this.nativeHistorySessions.add(sessionId);
          return snapshot;
        }
      }
      const start = await this.historyWindowStart(sessionId);
      const events: CursorDesktopHistoryPage["events"] = [];
      let cursor = start;
      for (let count = 0; count < 32; count++) {
        const page = await this.readHistory(sessionId, cursor);
        if (page.reset) throw new Error("cursor_desktop_history_changed");
        events.push(...page.events);
        if (page.eof) {
          return { ...newestJsonlWindow(events, start, this.options.historyWindowBytes), cursor: { inode: page.inode, offset: page.nextOffset } };
        }
        cursor = { inode: page.inode, offset: page.nextOffset };
      }
      throw new Error("cursor_desktop_history_incomplete");
    });
  }

  private startNativeFollow(
    sessionId: string,
    onPage: (page: CursorDesktopHistoryPage) => void,
    publishedSnapshot?: CursorNativeFollowSnapshot,
  ): CursorDesktopFollow {
    let stopped = false;
    let inFlight: Promise<void> | undefined;
    let previous: CursorNativeFollowSnapshot | null = publishedSnapshot ?? null;
    let delivered = false;
    let reportedTooLarge = false;
    const tick = () => {
      if (stopped) return Promise.resolve();
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          // Keep the published window start while it still fits, so steady
          // growth is an incremental page rather than a full window per tick.
          const snapshot = await this.readHistorySnapshot(sessionId,
            previous ? { nativeFollowFrom: previous.before } : {});
          if (stopped) return;
          const page = cursorNativeFollowPage(previous, snapshot);
          previous = snapshot;
          if (page) onPage(page);
          delivered = true;
          reportedTooLarge = false;
        } catch (error) {
          if (stopped) return;
          // A newest bubble that outgrew the window is deterministic: say so
          // once (not every tick) instead of a generic unavailable.
          if (cursorDesktopHistoryErrorKind(error) === "too_large") {
            if (!reportedTooLarge) {
              reportedTooLarge = true;
              onPage({ ...cursorFollowPollErrorPage(false)!, historyErrorCode: "cursor_desktop_history_too_large" });
            }
            return;
          }
          const page = cursorFollowPollErrorPage(delivered);
          if (page) onPage(page);
        }
      })().finally(() => { inFlight = undefined; });
      return inFlight;
    };
    // Poll only the observed conversation, never the catalog or every body.
    const timer = setInterval(() => { void tick(); }, 2_000);
    timer.unref?.();
    const follow = { tick, stop: () => { stopped = true; clearInterval(timer); previous = null; }, cursor: () => ({ inode: "0:0", offset: 0 }) };
    this.follows.set(sessionId, follow);
    return follow;
  }

  startFollow(
    sessionId: string,
    onPage: (page: CursorDesktopHistoryPage) => void,
    options: {
      initialCursor?: CursorDesktopHistoryCursor;
      trigger?: CursorDesktopLiveTrigger;
      publishedSnapshot?: CursorNativeFollowSnapshot;
    } = {},
  ): CursorDesktopFollow {
    const trigger = options.trigger ?? "follow";
    const existing = this.follows.get(sessionId);
    if (existing && trigger === "follow" && !options.initialCursor) return existing;
    if (existing) {
      this.lastFollowCursors.set(sessionId, existing.cursor());
      existing.stop();
    }
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("cursor_desktop_history_unavailable");
    if (this.nativeHistorySessions.has(sessionId) || !session.transcriptPath) {
      return this.startNativeFollow(sessionId, onPage, options.publishedSnapshot);
    }
    const file = session.transcriptPath;
    let delivered = false;
    const follow = followCursorDesktopTranscript({
      readPage: (cursor) => this.readHistory(sessionId, cursor),
      onPage: (page) => {
        if (!page.historyError) delivered = true;
        this.rememberFollowCursor(sessionId, {
          inode: page.inode,
          offset: page.nextOffset,
        });
        onPage(page);
      },
      onError: () => {
        const page = cursorFollowPollErrorPage(delivered);
        if (page) onPage(page);
      },
      watchPath: file,
      initialCursor: cursorDesktopFollowStartCursor({
        trigger,
        stored: options.initialCursor ?? this.lastFollowCursors.get(sessionId),
        fileEnd: cursorDesktopFileEndCursor(file),
        openWindow:
          trigger === "refresh" ? cursorDesktopOpenWindowCursor(file, WINDOWED_JSONL) : undefined,
      }),
    });
    this.follows.set(sessionId, follow);
    follow.ready = follow.tick();
    return follow;
  }

  stopFollow(sessionId: string): void {
    const follow = this.follows.get(sessionId);
    if (follow) this.rememberFollowCursor(sessionId, follow.cursor());
    follow?.stop();
    this.follows.delete(sessionId);
  }

  stopAllFollows(): void {
    for (const [sessionId, follow] of this.follows) {
      this.rememberFollowCursor(sessionId, follow.cursor());
      follow.stop();
    }
    this.follows.clear();
  }

  private rememberFollowCursor(
    sessionId: string,
    cursor: CursorDesktopHistoryCursor,
  ): void {
    if (!cursor.inode) return;
    this.lastFollowCursors.set(sessionId, cursor);
    saveCursorFollowCursorStore(this.followCursorStorePath, this.lastFollowCursors);
  }

  async send(
    sessionId: string,
    text: string,
    intentId: string,
    _force = false,
    model?: string,
    images?: Array<{ data: string; mimeType: string }>,
  ): Promise<CursorDesktopOperationResult> {
    return this.idempotent(`send:${intentId}`, async () => {
      if (!intentId || !text || Buffer.byteLength(text) > MAX_PROMPT_BYTES) {
        return result(false, "cursor_desktop_prompt_invalid", true);
      }
      let session = this.sessions.get(sessionId);
      if (!session) {
        await this.refresh();
        session = this.sessions.get(sessionId);
      }
      if (!session) return result(false, "cursor_desktop_thread_unknown", true);
      const resolved = resolveWritableTwin({
        surface: session.surface,
        nativeThreadId: session.nativeThreadId,
        twinNativeId: this.writableTwins[session.nativeThreadId],
      });
      if (resolved.action === "spawn") {
        if (!session.cwd) {
          return result(false, "cursor_desktop_workspace_invalid", true);
        }
        const created = await this.dependencies.createSession({
          cwd: session.cwd,
          text,
          ...(model ? { model } : {}),
          ...(images?.length ? { images } : {}),
        });
        if (!created.ok || !created.sessionId) {
          return result(false, "cursor_desktop_create_unavailable", true);
        }
        this.writableTwins = rememberWritableTwin(
          this.writableTwins,
          session.nativeThreadId,
          created.sessionId,
        );
        saveCursorWritableTwinStore(this.writableTwinStorePath, this.writableTwins);
        this.markCreateVerified();
        try {
          await this.refresh();
        } catch {
          /* catalog refresh is best-effort; the ACP id is the write proof */
        }
        return {
          ...result(true, "cursor_desktop_injected", false),
          sessionId: canonicalCursorDesktopSessionId(
            this.options.sourceDeviceId,
            created.sessionId,
          ),
        };
      }
      return this.sendThroughAcp(
        resolved.nativeThreadId,
        text,
        session.transcriptPath,
        model,
        session.cwd,
        images,
      );
    });
  }

  async create(
    workspace: string,
    firstPrompt: string,
    intentId: string,
    hooks: {
      beforeSend?: (sessionId: string) => Promise<boolean>;
    } = {},
    model?: string,
    images?: Array<{ data: string; mimeType: string }>,
  ): Promise<CursorDesktopOperationResult> {
    return this.idempotent(`create:${intentId}`, () =>
      this.serializeCreate(async () => {
        if (!intentId || !firstPrompt || Buffer.byteLength(firstPrompt) > MAX_PROMPT_BYTES) {
          return result(false, "cursor_desktop_prompt_invalid", true);
        }
        let resolvedWorkspace: string;
        try {
          resolvedWorkspace = await this.dependencies.realpath(workspace);
          if (!pathIsAbsolute(resolvedWorkspace) ||
              !(await this.dependencies.statDirectory(resolvedWorkspace))) {
            return result(false, "cursor_desktop_workspace_invalid", true);
          }
        } catch {
          return result(false, "cursor_desktop_workspace_invalid", true);
        }

        const created = await this.dependencies.createSession({
          cwd: resolvedWorkspace,
          text: firstPrompt,
          ...(model ? { model } : {}),
          ...(images?.length ? { images } : {}),
          beforePrompt: hooks.beforeSend
            ? async (nativeThreadId) =>
                hooks.beforeSend!(
                  canonicalCursorDesktopSessionId(
                    this.options.sourceDeviceId,
                    nativeThreadId,
                  ),
                )
            : undefined,
        });
        if (!created.ok || !created.sessionId) {
          return result(false, "cursor_desktop_create_unavailable", true);
        }
        this.markCreateVerified();
        this.createdTerminals = rememberCreatedTerminal(
          this.createdTerminals,
          created.sessionId,
          resolvedWorkspace,
        );
        saveCursorCreatedTerminalStore(
          this.createdTerminalStorePath,
          this.createdTerminals,
        );
        try {
          await this.refresh();
        } catch {
          // Catalog refresh is best-effort; the ACP session id is the write proof.
        }
        return {
          ...result(true, "cursor_desktop_injected", false),
          sessionId: canonicalCursorDesktopSessionId(
            this.options.sourceDeviceId,
            created.sessionId,
          ),
        };
      }),
    );
  }

  private buildSession(
    nativeThreadId: string,
    thread: CursorDesktopThread | undefined,
    transcript: CursorDesktopTranscriptEntry | undefined,
    canList: boolean,
    configured: boolean,
  ): CursorDesktopSession {
    const liveSendable = thread?.source === "local" || thread?.source === "cloud";
    const composer = this.lastUsableSidebarState?.composers[nativeThreadId];
    const created = this.createdTerminals[nativeThreadId];
    const canSend = liveSendable || Boolean(transcript) || configured || Boolean(composer) || Boolean(created);
    const transcriptTimestamp = transcript ? Date.parse(transcript.updatedAt) : 0;
    const cwd = composer?.cwd || transcript?.cwd || created?.cwd;
    return {
      sessionId: canonicalCursorDesktopSessionId(this.options.sourceDeviceId, nativeThreadId),
      nativeThreadId,
      runtimeKind: "desktop",
      protocol: "desktop_bridge",
      historyKind: "cursor_desktop",
      sourceDeviceId: this.options.sourceDeviceId,
      title: composer?.name || thread?.title || transcript?.title || "Cursor task",
      source: thread?.source ?? (composer ? "local" : "transcript"),
      status: thread?.status ?? "unknown",
      updatedAt: Math.max(thread?.lastUpdatedAt ?? 0, Number.isFinite(transcriptTimestamp) ? transcriptTimestamp : 0),
      ...(transcript?.transcriptPath ? { transcriptPath: transcript.transcriptPath } : {}),
      ...(transcript?.projectKey ? { projectKey: transcript.projectKey } : {}),
      ...(cwd ? { cwd } : {}),
      pinned: false,
      pinnedPosition: null,
      repositoryId: "",
      repositoryName: "",
      repositoryPosition: 0,
      snapshotPosition: 0,
      surface: thread ? "desktop" : "terminal",
      archived: false,
      desktopCanList: canList,
      desktopCanSend: canSend,
      desktopCanCreate: this.createVerified,
      desktopCanCancel: true,
      ...cursorDesktopUnsupportedCapabilities,
    };
  }

  private async sendThroughAcp(
    threadId: string,
    text: string,
    transcriptPath?: string,
    model?: string,
    workspace?: string,
    images?: Array<{ data: string; mimeType: string }>,
  ): Promise<CursorDesktopOperationResult> {
    const previous = this.sendTails.get(threadId) ?? Promise.resolve();
    let finished: Promise<void> = Promise.resolve();
    const receipt = previous.then(
      () => {
        const run = this.startAcpSend(
          threadId,
          text,
          transcriptPath,
          model,
          workspace,
          images,
        );
        finished = run.finished;
        return run.receipt;
      },
      () => {
        const run = this.startAcpSend(
          threadId,
          text,
          transcriptPath,
          model,
          workspace,
          images,
        );
        finished = run.finished;
        return run.receipt;
      },
    );
    this.sendTails.set(
      threadId,
      receipt.then(
        () => finished,
        () => finished,
      ).then(
        () => undefined,
        () => undefined,
      ),
    );
    return receipt;
  }

  private startAcpSend(
    threadId: string,
    text: string,
    _transcriptPath?: string,
    model?: string,
    workspace?: string,
    images?: Array<{ data: string; mimeType: string }>,
  ): {
    receipt: Promise<CursorDesktopOperationResult>;
    finished: Promise<void>;
  } {
    let settled = false;
    let settle!: (value: CursorDesktopOperationResult) => void;
    const receipt = new Promise<CursorDesktopOperationResult>((resolve) => {
      settle = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
    });
    const acpText = images?.length ? stripMarkdownImageMarkup(text) : text;
    const finished = this.dependencies
      .injectPrompt({
        threadId,
        text: acpText,
        ...(workspace ? { workspace } : {}),
        ...(model ? { model } : {}),
        ...(images?.length ? { images } : {}),
        onHandoff: () => {
          settle(result(true, "cursor_desktop_injected", false));
        },
      })
      .then((injected) => {
        if (injected.ok) {
          settle({
            ...result(true, "cursor_desktop_injected", false),
            ...(injected.text ? { replyText: injected.text } : {}),
          });
          return;
        }
        settle(result(false, "cursor_desktop_thread_not_sendable", true));
      })
      .then(
        () => undefined,
        () => {
          settle(result(false, "cursor_desktop_thread_not_sendable", true));
        },
      );
    return { receipt, finished };
  }

  private markCreateVerified(): void {
    this.createVerified = true;
    for (const session of this.sessions.values()) session.desktopCanCreate = true;
  }

  private idempotent(
    key: string,
    operation: () => Promise<CursorDesktopOperationResult>,
  ): Promise<CursorDesktopOperationResult> {
    const existing = this.intentCache.get(key);
    if (existing) return existing;
    const pending = operation();
    this.intentCache.set(key, pending);
    if (this.intentCache.size > MAX_INTENT_CACHE) {
      const oldest = this.intentCache.keys().next().value as string | undefined;
      if (oldest && oldest !== key) this.intentCache.delete(oldest);
    }
    return pending;
  }

  private serializeCreate(
    operation: () => Promise<CursorDesktopOperationResult>,
  ): Promise<CursorDesktopOperationResult> {
    const pending = this.createTail.then(operation, operation);
    this.createTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

}

function pathIsAbsolute(value: string): boolean {
  return value.startsWith("/");
}
