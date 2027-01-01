import { bridgeStateDir, selfHostedProfileEnabled } from "./bridge-profile.js";
// Codex session-list source — replaces disk scanning with the official
// `thread/list` RPC, fused with the signals thread/list does NOT carry:
//
//   origin   — rollout jsonl first line session_meta.payload.originator
//              (cached per (path, mtime) so we never re-read unchanged files)
//   openIn   — the desktop app's app-server process holds a write FD on every
//              rollout it has open; `lsof -p <pid> -Fn` lists them
//   appChat  — desktop sidebar "对话" (projectless chats) ids live in
//              ~/.codex/.codex-global-state.json `projectless-thread-ids`
//   title    — thread/list `name` ("app-title") → thread/list `preview`
//              ("preview") → ~/.codex/session_index.jsonl thread_name
//              ("app-title", degraded fallback)
//
// The official row carries recency, unread, runtime flags, and git branch when
// queried by the owning Desktop process. List and transcript are separate:
// the sidebar never scans rollout bodies. A clicked session is the only
// file the windowed reader opens. The Desktop follower overlays live flags.
//
// ╔═══════════════════════════════════════════════════════════════════════╗
// ║ HARD CONSTRAINT — READ-ONLY RPC ONLY.                                 ║
// ║ The long-lived query child may ONLY ever send:                        ║
// ║   initialize, thread/list and metadata-only thread/read.              ║
// ║ NEVER thread/start, thread/resume, or turn/* — those CREATE or RESUME ║
// ║ real sessions on the user's machine. Adding any mutating RPC here is  ║
// ║ a bug, full stop.                                                     ║
// ╚═══════════════════════════════════════════════════════════════════════╝
//
// Any failure (spawn failure, RPC timeout, parse failure) makes
// listSessions() return null so the caller keeps the last good picker
// catalog, or an empty picker. Never census every jsonl on disk.

import { execFile, spawn } from "node:child_process";
import { spawnEngine } from "./engine-spawn.js";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import fsSync from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Proc, SessionInfo, SessionOrigin, TitleSource } from "./types.js";
import { encodeProjectDir } from "./discovery.js";
import {
  isCodexDesktopSidebarThread,
  mapOriginator,
  CODEX_CLIENT_NAME,
  parsePsOutput,
  readFirstLine,
} from "./scanner.js";
import { rememberCodexSessionPath } from "./codex-transcript.js";
import { createRolloutTurnReader, type RolloutTurn } from "./engine/codex-rollout-turn.js";
import { resolveCodexCatalogQueryBin } from "./codex-query-bin.js";
import { CODEX_MACOS_APP_SERVER_MARKERS } from "./codex-binary-layout.js";
import type { ChildLike, SpawnFn } from "./session-runner.js";
import type { ManagedRecency } from "./codex-managed-thread-ledger.js";

const execP = promisify(execFile);

/** Our own phone-probe sessions — never shown in the snapshot. */
export const CODEX_PROBE_CWD = "/tmp/codex-probe-cwd";

const RPC_TIMEOUT_MS = 15000;
const PAGE_LIMIT = 100;

/** Rows per official `thread/list` page. */
export const CODEX_SIDEBAR_PAGE_SIZE = PAGE_LIMIT;
/** Deepest active-catalog window a phone may request (pages × page size). */
export const CODEX_SIDEBAR_MAX_PAGES = 20;
/** Archived rows follow the requested depth up to this many pages. */
export const CODEX_SIDEBAR_ARCHIVED_MAX_PAGES = 5;
/** A widened window decays back to one page after this long without a request. */
export const CODEX_SIDEBAR_WINDOW_TTL_MS = 30 * 60_000;
/** Thread ids looked up by id (search/Next) stay in the snapshot this long. */
export const CODEX_SIDEBAR_REACH_TTL_MS = 30 * 60_000;
export const CODEX_SIDEBAR_REACH_LIMIT = 64;
export const CODEX_SIDEBAR_INCLUDE_REQUEST_LIMIT = 10;
/** Managed-activity rows outside the window resolved per catalog read. */
const MANAGED_LIFT_READ_LIMIT = 50;
/** Concurrent per-phone window leases kept by one bridge. */
const CODEX_SIDEBAR_LEASE_LIMIT = 64;
/** Pages 2..n of a widened window are reused for this long; each read still
 * fetches page 1 fresh (every row whose recency moved lands there). */
export const CODEX_SIDEBAR_DEEP_PAGE_TTL_MS = 10 * 60_000;
/** Metadata-only by-id reads are reused for this long. */
const CODEX_SIDEBAR_READ_CACHE_MS = 10 * 60_000;
const REQUESTER_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** app-server's answer for an id it does not have (0.142–0.166: "thread not
 * loaded: <id>"). Any other error is "unavailable", never proof of absence. */
const THREAD_ABSENT_RE = /thread not (?:loaded|found)|no such thread|unknown thread|does not exist/i;

/** Phone request to widen the official window (pages) or resolve ids. */
export type CodexSidebarWindowRequest = {
  pages?: number;
  includeIds?: string[];
  /** Opaque per-phone key from Cloud: one phone's request never shrinks
   * another phone's widened window. */
  requester?: string;
};

/** Plaintext window metadata published beside the snapshot. Ids and counts
 * only: titles, paths and search terms never leave the protected snapshot. */
export type CodexSidebarWindow = {
  version: 1;
  pages: number;
  maxPages: number;
  pageSize: number;
  hasMore: boolean;
  hasMoreActive: boolean;
  hasMoreArchived: boolean;
  /** Requested ids that the official catalog returned. */
  found: string[];
  /** Requested ids the catalog proved absent. */
  missing: string[];
};

const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Validate the Cloud-relayed window request. Unknown/invalid -> null. */
export function parseCodexSidebarWindowRequest(
  value: unknown,
): CodexSidebarWindowRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const out: CodexSidebarWindowRequest = {};
  if (raw.pages !== undefined) {
    if (
      !Number.isInteger(raw.pages) ||
      (raw.pages as number) < 1 ||
      (raw.pages as number) > CODEX_SIDEBAR_MAX_PAGES
    ) {
      return null;
    }
    out.pages = raw.pages as number;
  }
  if (raw.includeIds !== undefined) {
    if (
      !Array.isArray(raw.includeIds) ||
      raw.includeIds.length > CODEX_SIDEBAR_INCLUDE_REQUEST_LIMIT ||
      !raw.includeIds.every(
        (id) => typeof id === "string" && THREAD_ID_RE.test(id),
      )
    ) {
      return null;
    }
    out.includeIds = [...new Set(raw.includeIds.map((id) => (id as string).toLowerCase()))];
  }
  if (raw.requester !== undefined) {
    if (typeof raw.requester !== "string" || !REQUESTER_RE.test(raw.requester)) return null;
    out.requester = raw.requester;
  }
  return out;
}

function threadRecencySeconds(thread: Pick<CodexThread, "recencyAt" | "updatedAt">): number {
  const raw = thread.recencyAt ?? thread.updatedAt ?? 0;
  if (!Number.isFinite(raw)) return 0;
  return raw > 100_000_000_000 ? raw / 1000 : raw;
}

/** A thread/read row does not carry `archived`; Codex keeps archived rollouts
 * under `archived_sessions/`. */
export function threadPathIsArchived(file: string | null | undefined): boolean {
  return typeof file === "string" && /[\\/]archived_sessions[\\/]/.test(file);
}

/** Order the active official rows by effective recency: the Desktop catalog's
 * own `recency_at`, raised by later phone activity recorded in the managed
 * app-server home. Rows without newer phone activity keep their exact official
 * relative order; lifted rows and `extras` (rows resolved outside the page
 * window) are inserted before the first official row they are newer than. */
export function mergeCodexSidebarRecency(input: {
  active: CodexThread[];
  extras?: CodexThread[];
  managed?: ManagedRecency;
}): CodexThread[] {
  const managed = input.managed ?? new Map();
  const effective = (thread: CodexThread): number =>
    Math.max(threadRecencySeconds(thread), managed.get(thread.id.toLowerCase())?.recencyAt ?? 0);
  const base: CodexThread[] = [];
  const moved: CodexThread[] = [];
  const raise = (thread: CodexThread): CodexThread => {
    const at = effective(thread);
    return at > threadRecencySeconds(thread) ? { ...thread, recencyAt: at } : thread;
  };
  for (const thread of input.active) {
    if (effective(thread) > threadRecencySeconds(thread)) moved.push(raise(thread));
    else base.push(thread);
  }
  for (const thread of input.extras ?? []) moved.push(raise(thread));
  if (moved.length === 0) return base;
  moved.sort((a, b) => threadRecencySeconds(b) - threadRecencySeconds(a));
  const out: CodexThread[] = [];
  let next = 0;
  for (const thread of base) {
    while (next < moved.length && threadRecencySeconds(moved[next]) > threadRecencySeconds(thread)) {
      out.push(moved[next++]);
    }
    out.push(thread);
  }
  return [...out, ...moved.slice(next)];
}
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

type LowLevelSpawn = typeof spawnEngine;

const spawnDesktopStateChild: LowLevelSpawn = (command, args, options) =>
  process.platform === "win32" && path.win32.isAbsolute(command) && /\.exe$/i.test(command)
    ? spawn(command, args, { ...options, windowsHide: true })
    : spawnEngine(command, args, options);

function codexQueryRuntimeCwd(home: string): string {
  // thread/list carries every workspace explicitly. Keep this long-lived
  // background child out of $HOME so relative discovery cannot scan Music,
  // Documents, iCloud, or another macOS-protected folder by default.
  const cwd = path.join(bridgeStateDir(home), "codex-app-server-cwd");
  fsSync.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const metadata = fsSync.lstatSync(cwd);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("codex_query_runtime_cwd_unsafe");
  }
  fsSync.chmodSync(cwd, 0o700);
  return cwd;
}

/** Spawn read/write Desktop-state sidecars against the user's real ~/.codex.
 * Execution daemons may set an isolated CODEX_HOME, but thread discovery and
 * sidebar mutations must explicitly remove it while retaining proxy/locale env. */
export function createCodexDesktopStateSpawn(
  engineEnv: NodeJS.ProcessEnv = {},
  lowLevelSpawn: LowLevelSpawn = spawnDesktopStateChild,
): SpawnFn {
  const env: NodeJS.ProcessEnv = { ...process.env, ...engineEnv };
  delete env.CODEX_HOME;
  // engineEnv is allowed to carry proxy/locale settings, never an alternate
  // account home. Keep every Desktop-state path rooted in this user's real home.
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
  return (command, args, opts) => {
    const child = lowLevelSpawn(command, args, {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    // A sidecar that exits before reading stdin turns the next request write
    // into an async EPIPE 'error' on the pipe; unhandled, that is an uncaught
    // exception in the bridge. The child's exit already fails pending requests.
    child.stdin?.on?.("error", () => {});
    return child as unknown as ChildLike;
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** The thread/list Thread shape (the slice we read; verified against the
 * 0.138.0 schema /tmp/codex-schema/v2/ThreadListResponse.json + a live call). */
export type CodexThread = {
  id: string;
  cwd?: string | null;
  name?: string | null;
  preview?: string | null;
  status?: { type?: string; activeFlags?: string[] | null } | null;
  path?: string | null; // [UNSTABLE] rollout path on disk — used as a hint only
  createdAt?: number | null; // unix seconds
  updatedAt?: number | null; // unix seconds
  archived?: boolean;
  /** Official Codex sidebar ordering timestamp (unix seconds). */
  recencyAt?: number | null;
  /** Official desktop notification state. */
  hasUnreadTurn?: boolean | null;
  gitInfo?: { branch?: string | null } | null;
};

const ROLLOUT_UUID_RE =
  /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;

/** Extract the session uuid from a rollout filename
 * (rollout-<timestamp>-<uuid>.jsonl — the timestamp also contains dashes). */
export function uuidFromRolloutPath(p: string): string | null {
  const m = p.match(ROLLOUT_UUID_RE);
  return m ? m[1].toLowerCase() : null;
}

/** Find DESKTOP app-server processes in a process list. Exact path prefix
 * match (Codex.app / ChatGPT.app Contents/Resources/) keeps the
 * npm-installed codex out; `--analytics-default-enabled` + no `--listen`
 * keeps out the stdio helper children the same app spawns. Newer releases
 * ship the codex desktop inside ChatGPT.app instead of Codex.app.
 *
 * During a desktop restart, the old app-server can remain briefly while the
 * new one starts. Callers must inspect every matching process so an empty
 * orphan cannot hide sessions owned by the live process.
 */
const DESKTOP_APP_BIN_MARKERS = CODEX_MACOS_APP_SERVER_MARKERS;

export function findDesktopAppServerPids(procs: Proc[]): number[] {
  return procs
    .filter((p) => {
      const c = p.command;
      if (!DESKTOP_APP_BIN_MARKERS.some((m) => c.includes(m))) return false;
      if (!/\bapp-server\b/.test(c)) return false;
      if (!c.includes("--analytics-default-enabled")) return false;
      if (c.includes("--listen")) return false;
      return true;
    })
    .map((p) => p.pid);
}

export function findDesktopAppServerPid(procs: Proc[]): number | null {
  return findDesktopAppServerPids(procs)[0] ?? null;
}

/** Parse `lsof -p <pid> -Fn` output into the set of session uuids whose
 * rollout files the process holds open. */
export function parseLsofSessionUuids(raw: string): Set<string> {
  const uuids = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line.startsWith("n")) continue;
    const file = line.slice(1);
    if (!file.includes(".codex/sessions")) continue;
    const id = uuidFromRolloutPath(file);
    if (id) uuids.add(id);
  }
  return uuids;
}

/** Parse ~/.codex/.codex-global-state.json → projectless thread-id set.
 * Tolerant: Electron writes the file atomically so it may briefly not exist
 * or be mid-replace — any failure yields an empty set, never an error. */
export function parseProjectlessThreadIds(jsonText: string): Set<string> {
  return parseCodexGlobalState(jsonText).projectlessThreadIds;
}

export type CodexLocalProject = {
  id: string;
  rootPaths: string[];
};

export type CodexGlobalState = {
  projectlessThreadIds: Set<string>;
  pinnedThreadIds: Set<string>;
  pinnedThreadOrder: string[];
  /** Fallback for Codex versions whose thread/list row omits hasUnreadTurn. */
  unreadThreadIds: Set<string>;
  pinnedProjectIds: Set<string>;
  pinnedProjectOrder: string[];
  /** Resolved local-project root paths for the pinned project IDs above. */
  pinnedProjectPaths: Set<string>;
  localProjects: CodexLocalProject[];
  /** Desktop's explicit thread → local project assignment
   * (`thread-project-assignments`), keyed by lowercase thread id. Codex Desktop
   * groups a thread by this before falling back to cwd, so a thread whose cwd is
   * a Codex-managed worktree (`~/.codex/worktrees/<name>/<repo>`) still sits under
   * its source project. Values are local-project ids, with app-server project ids
   * already mapped back through `app-server-project-id-by-legacy-project-id-by-host`. */
  threadProjectAssignments?: Map<string, string>;
};

function stringArray(value: unknown, opts: { lowercase: boolean }): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((x): x is string => typeof x === "string")
    .map((s) => (opts.lowercase ? s.toLowerCase() : s))
    .filter((s) => s.trim().length > 0);
}

function stringSet(value: unknown, opts: { lowercase: boolean }): Set<string> {
  return new Set(stringArray(value, opts));
}

export function parseCodexGlobalState(
  jsonText: string,
  platform: NodeJS.Platform = process.platform,
): CodexGlobalState {
  try {
    const obj = JSON.parse(jsonText);
    const persisted = obj?.["electron-persisted-atom-state"];
    const unreadByHost = persisted?.["unread-thread-ids-by-host-v1"];
    const unifiedOrder = stringArray(
      persisted?.["unified-sidebar-pinned-order-v1"],
      { lowercase: false },
    );
    const orderedPins = (ids: string[], prefix: string): string[] => {
      const selected = new Set(ids);
      const ordered = unifiedOrder
        .filter(id => id.startsWith(prefix))
        .map(id => id.slice(prefix.length));
      return [...new Set([...ordered.filter(id => selected.has(id)), ...ids])];
    };
    const pinnedThreadOrder = orderedPins(stringArray(obj?.["pinned-thread-ids"], {
      lowercase: true,
    }), "codex:thread:local:");
    const pinnedProjectOrder = orderedPins(stringArray(obj?.["pinned-project-ids"], {
      lowercase: false,
    }), "codex:project:");
    const pinnedProjectIds = new Set(pinnedProjectOrder);
    const localProjects: CodexLocalProject[] = [];
    const rawProjects = obj?.["local-projects"];
    if (rawProjects && typeof rawProjects === "object") {
      for (const [id, value] of Object.entries(rawProjects)) {
        const rootPaths = stringArray(
          (value as { rootPaths?: unknown })?.rootPaths,
          { lowercase: false },
        );
        if (rootPaths.length > 0) localProjects.push({ id, rootPaths });
      }
    }
    const threadProjectAssignments = parseThreadProjectAssignments(obj);
    const pinnedProjectPaths = new Set<string>();
    for (const projectId of pinnedProjectIds) {
      // Current Codex stores local project IDs here; older versions stored the
      // root path directly. Accept both shapes so a bridge upgrade never loses
      // an existing project pin.
      const pathApi = platform === "win32" ? path.win32 : path.posix;
      if (pathApi.isAbsolute(projectId)) {
        pinnedProjectPaths.add(projectId);
        continue;
      }
      const rootPaths = obj?.["local-projects"]?.[projectId]?.rootPaths;
      if (Array.isArray(rootPaths)) {
        for (const rootPath of rootPaths) {
          if (typeof rootPath === "string" && rootPath.trim()) {
            pinnedProjectPaths.add(rootPath);
          }
        }
      }
    }
    return {
      projectlessThreadIds: stringSet(obj?.["projectless-thread-ids"], {
        lowercase: true,
      }),
      pinnedThreadIds: new Set(pinnedThreadOrder),
      pinnedThreadOrder,
      unreadThreadIds: stringSet(unreadByHost?.local, { lowercase: true }),
      pinnedProjectIds,
      pinnedProjectOrder,
      pinnedProjectPaths,
      localProjects,
      threadProjectAssignments,
    };
  } catch {
    return emptyCodexGlobalState();
  }
}

function emptyCodexGlobalState(): CodexGlobalState {
  return {
    projectlessThreadIds: new Set(),
    pinnedThreadIds: new Set(),
    pinnedThreadOrder: [],
    unreadThreadIds: new Set(),
    pinnedProjectIds: new Set(),
    pinnedProjectOrder: [],
    pinnedProjectPaths: new Set(),
    localProjects: [],
    threadProjectAssignments: new Map(),
  };
}

/** `thread-project-assignments` → lowercase thread id → local project id.
 * Only `projectKind: "local"` entries are usable here; remote/unknown kinds and
 * malformed entries are skipped so the row keeps its cwd classification. */
function parseThreadProjectAssignments(obj: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!obj || typeof obj !== "object") return out;
  const record = obj as Record<string, unknown>;
  const raw = record["thread-project-assignments"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const legacyByAppServerId = new Map<string, string>();
  const byHost = record["app-server-project-id-by-legacy-project-id-by-host"];
  if (byHost && typeof byHost === "object" && !Array.isArray(byHost)) {
    for (const [host, mapping] of Object.entries(byHost)) {
      if (!host.startsWith("local")) continue;
      if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) continue;
      for (const [legacyId, appServerId] of Object.entries(mapping)) {
        if (typeof appServerId === "string" && appServerId.trim()) {
          legacyByAppServerId.set(appServerId, legacyId);
        }
      }
    }
  }
  const rawProjects = record["local-projects"];
  const localIds = new Set(
    rawProjects && typeof rawProjects === "object" && !Array.isArray(rawProjects)
      ? Object.keys(rawProjects)
      : [],
  );
  for (const [threadId, value] of Object.entries(raw)) {
    if (!threadId.trim() || !value || typeof value !== "object") continue;
    const { projectKind, projectId } = value as {
      projectKind?: unknown;
      projectId?: unknown;
    };
    if (projectKind !== undefined && projectKind !== "local") continue;
    if (typeof projectId !== "string" || !projectId.trim()) continue;
    const resolved = localIds.has(projectId)
      ? projectId
      : (legacyByAppServerId.get(projectId) ?? projectId);
    out.set(threadId.toLowerCase(), resolved);
  }
  return out;
}

/** Read the desktop sidebar state for both the RPC and disk-scan paths. */
export async function readCodexGlobalState(
  home = os.homedir(),
  requireValid = false,
): Promise<CodexGlobalState> {
  try {
    const raw = await fsp.readFile(
      path.join(home, ".codex", ".codex-global-state.json"),
      "utf8",
    );
    if (requireValid) {
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("codex_sidebar_state_invalid");
      }
    }
    return parseCodexGlobalState(raw);
  } catch (error) {
    if (requireValid) throw error;
    return emptyCodexGlobalState();
  }
}

type CanonicalProject = { id: string; root: string };

type SidebarProjection = {
  normalizePath: (value: string) => string;
  projects: CanonicalProject[];
  /** Project id → its roots in Desktop's declared order. */
  rootsById: Map<string, string[]>;
  pinnedThreadPositions: Map<string, number>;
  pinnedProjectPositions: Map<string, number>;
  pinnedProjectRoots: Set<string>;
};

function createSidebarProjection(
  state: CodexGlobalState,
  platform: NodeJS.Platform,
): SidebarProjection {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalizePath = (value: string): string => {
    const resolved = pathApi.resolve(value || pathApi.sep);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const projects: CanonicalProject[] = [];
  const rootsById = new Map<string, string[]>();
  const seen = new Set<string>();
  const appendProject = (id: string, rootPath: string) => {
    const root = normalizePath(rootPath);
    const key = `${id}\0${root}`;
    if (seen.has(key)) return;
    seen.add(key);
    projects.push({ id, root });
    const roots = rootsById.get(id);
    if (roots) roots.push(root);
    else rootsById.set(id, [root]);
  };
  for (const project of state.localProjects) {
    for (const rootPath of project.rootPaths)
      appendProject(project.id, rootPath);
  }
  // Older Desktop builds persisted the root path itself as the project ID. It is
  // still canonical authority and must classify every descendant, not just an
  // exact-cwd row.
  for (const projectId of state.pinnedProjectOrder) {
    if (pathApi.isAbsolute(projectId)) appendProject(projectId, projectId);
  }
  projects.sort((a, b) => b.root.length - a.root.length);
  return {
    normalizePath,
    projects,
    rootsById,
    pinnedThreadPositions: new Map(
      state.pinnedThreadOrder.map((id, index) => [id, index]),
    ),
    pinnedProjectPositions: new Map(
      state.pinnedProjectOrder.map((id, index) => [id, index]),
    ),
    pinnedProjectRoots: new Set(
      [...state.pinnedProjectPaths].map(normalizePath),
    ),
  };
}

function isAtOrUnder(
  normalizedCwd: string,
  root: string,
  platform: NodeJS.Platform,
): boolean {
  const separator = platform === "win32" ? path.win32.sep : path.posix.sep;
  const descendantPrefix = root.endsWith(separator) ? root : `${root}${separator}`;
  return normalizedCwd === root || normalizedCwd.startsWith(descendantPrefix);
}

function canonicalProjectFor(
  normalizedCwd: string,
  projection: SidebarProjection,
  platform: NodeJS.Platform,
): CanonicalProject | null {
  return (
    projection.projects.find(({ root }) =>
      isAtOrUnder(normalizedCwd, root, platform),
    ) ?? null
  );
}

/** Desktop sidebar order: projectless threads stay out of assignments; an
 * explicit thread → project assignment to a known local project wins (a
 * Codex-managed worktree cwd never matches the source root by prefix); an
 * unknown assigned id falls back to the cwd-prefix classification. */
function sidebarProjectFor(
  sessionId: string,
  normalizedCwd: string,
  state: CodexGlobalState,
  projection: SidebarProjection,
  platform: NodeJS.Platform,
): CanonicalProject | null {
  const assignedId = state.projectlessThreadIds.has(sessionId)
    ? undefined
    : state.threadProjectAssignments?.get(sessionId);
  const roots = assignedId ? projection.rootsById.get(assignedId) : undefined;
  if (assignedId && roots && roots.length > 0) {
    const root =
      roots.find((candidate) => isAtOrUnder(normalizedCwd, candidate, platform)) ??
      roots[0];
    return { id: assignedId, root };
  }
  return canonicalProjectFor(normalizedCwd, projection, platform);
}

/** Reapply Codex App sidebar metadata to a degraded disk-scan snapshot. */
export function applyCodexSidebarState(
  sessions: SessionInfo[],
  state: CodexGlobalState,
  platform: NodeJS.Platform = process.platform,
): SessionInfo[] {
  const projection = createSidebarProjection(state, platform);
  return sessions.map((session) => {
    const sessionId = session.sessionId.toLowerCase();
    const cwd = session.cwd.trim();
    const normalizedCwd = projection.normalizePath(cwd);
    const project = sidebarProjectFor(
      sessionId,
      normalizedCwd,
      state,
      projection,
      platform,
    );
    const pinnedPosition = projection.pinnedThreadPositions.get(sessionId);
    const projectPosition = project
      ? projection.pinnedProjectPositions.get(project.id)
      : undefined;
    return {
      ...session,
      appChat: state.projectlessThreadIds.has(sessionId),
      pinned: state.pinnedThreadIds.has(sessionId),
      pinnedPosition: pinnedPosition ?? null,
      hasUnreadTurn:
        session.hasUnreadTurn ?? state.unreadThreadIds.has(sessionId),
      projectId: project?.id ?? null,
      projectRoot: project?.root ?? null,
      projectPosition: projectPosition ?? null,
      projectPinned:
        projectPosition !== undefined ||
        projection.pinnedProjectRoots.has(project?.root ?? normalizedCwd),
    };
  });
}

/** Parse ~/.codex/session_index.jsonl lines ({id, thread_name, ...}) into an
 * id → thread_name map. Bad lines are skipped. */
export function parseSessionIndexLines(lines: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (typeof o?.id === "string" && typeof o?.thread_name === "string") {
        map.set(o.id.toLowerCase(), o.thread_name);
      }
    } catch {
      /* skip bad line */
    }
  }
  return map;
}

/** Title resolution: thread/list name ("app-title") → complete preview
 * ("preview") → session_index thread_name ("app-title", degraded fallback) →
 * none. This matches the Codex App sidebar: rows with no generated name still
 * display the complete official thread/list preview. */
export function pickThreadTitle(
  thread: Pick<CodexThread, "name" | "preview">,
  indexName: string | undefined,
): { title: string | null; nameSource: TitleSource | null } {
  const name = thread.name?.trim();
  if (name) return { title: name, nameSource: "app-title" };
  const preview = thread.preview?.trim();
  if (preview) return { title: preview, nameSource: "preview" };
  const idx = indexName?.trim();
  if (idx) return { title: idx, nameSource: "app-title" };
  return { title: null, nameSource: null };
}

/** Thread.status → SessionInfo.status: only `active` means running. */
export function threadStatusToSessionStatus(
  status: CodexThread["status"],
): "running" | "idle" {
  return status?.type === "active" ? "running" : "idle";
}

/** Desktop `thread/list` stays idle during a managed/stdio turn. Overlay the
 * attach-manager in-flight ids so the phone working row can light up. */
export function overlayManagedRunning<
  T extends { sessionId: string; status: SessionInfo["status"] },
>(
  sessions: T[],
  runningIds: Iterable<string>,
  missing?: (id: string) => T | undefined,
): T[] {
  const live = [...runningIds]
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const liveLower = new Set(live.map((id) => id.toLowerCase()));
  if (liveLower.size === 0) return sessions;
  const overlaid = sessions.map((session) =>
    liveLower.has(session.sessionId.toLowerCase()) &&
    session.status !== "running"
      ? { ...session, status: "running" as const }
      : session,
  );
  if (!missing) return overlaid;
  const have = new Set(overlaid.map((session) => session.sessionId.toLowerCase()));
  const extra: T[] = [];
  for (const id of live) {
    if (have.has(id.toLowerCase())) continue;
    const row = missing(id);
    if (!row) continue;
    extra.push({ ...row, sessionId: id, status: "running" as const });
    have.add(id.toLowerCase());
  }
  return extra.length > 0 ? [...extra, ...overlaid] : overlaid;
}

/** Exact on-disk turn boundary used when the read-only app-server reports every
 * Desktop-owned thread as `notLoaded`. Scan from the end so commentary/tool
 * rows after `task_started` do not hide the live turn. */
export function rolloutRuntimeStatus(
  rawTail: string,
): "running" | "idle" | undefined {
  const lines = rawTail.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value?.type !== "event_msg") continue;
      if (value?.payload?.type === "task_started") return "running";
      if (value?.payload?.type === "task_complete") return "idle";
    } catch {
      // A tail may begin halfway through a JSONL row; keep scanning older rows.
    }
  }
  return undefined;
}

/** Desktop runtime bootstrap from the rollout. Scans back to the latest turn
 * boundary: a fixed tail misses `task_started` once a turn appends large tool
 * outputs (150–450 KB image rows flipped a running turn to idle). */
export function createRolloutRuntimeReader(
  read: (file: string) => Promise<RolloutTurn | undefined> = createRolloutTurnReader(),
): (file: string) => Promise<"running" | "idle" | undefined> {
  return async (file) => {
    const turn = await read(file);
    return turn ? (turn.status === "running" ? "running" : "idle") : undefined;
  };
}

/** Desktop-open rows need a live follower even when the read-only query child
 * reports `notLoaded`; independently proven running rows remain candidates. */
export function codexSidebarFollowIds(
  sessions: Array<Pick<SessionInfo, "sessionId" | "openIn" | "status">>,
): string[] {
  return sessions
    .filter(
      (session) =>
        session.openIn === "desktop-app" || session.status === "running",
    )
    .map((session) => session.sessionId);
}

export type ThreadExtras = {
  origin: SessionOrigin | null;
  openIn: "desktop-app" | null;
  appChat: boolean;
  pinned: boolean;
  projectPinned: boolean;
  unread?: boolean;
};

function unixTimestampIso(value: number): string {
  // Codex currently emits seconds; tolerate a future millisecond schema without
  // turning valid dates into the year 58000.
  return new Date(value < 100_000_000_000 ? value * 1000 : value).toISOString();
}

/** Fuse a thread/list row + side-channel signals into the wire SessionInfo. */
export function threadToSessionInfo(
  t: CodexThread,
  extras: ThreadExtras,
): SessionInfo {
  // title/nameSource are filled by the caller via pickThreadTitle (it also
  // needs the session_index map, which this pure mapper doesn't see).
  const cwd = t.cwd ?? "";
  return {
    sessionId: t.id,
    projectPath: encodeProjectDir(cwd),
    cwd,
    status: threadStatusToSessionStatus(t.status),
    source: "codex",
    title: null,
    nameSource: null,
    summary: null,
    lastActiveAt: t.updatedAt
      ? new Date(t.updatedAt * 1000).toISOString()
      : null,
    recencyAt: t.recencyAt
      ? unixTimestampIso(t.recencyAt)
      : t.updatedAt
        ? new Date(t.updatedAt * 1000).toISOString()
        : null,
    firstMessageAt: t.createdAt
      ? new Date(t.createdAt * 1000).toISOString()
      : null,
    lastAgentMessageAt: null,
    recentMessages: [],
    totalMessages: 0,
    controllable: false, // stampControllable overwrites for bridge-attached ids
    origin: extras.origin,
    openIn: extras.openIn,
    appChat: extras.appChat,
    pinned: extras.pinned,
    projectPinned: extras.projectPinned,
    archived: t.archived === true,
    hasUnreadTurn: t.hasUnreadTurn ?? extras.unread === true,
    activeFlags: t.status?.activeFlags ?? [],
    gitBranch: t.gitInfo?.branch ?? null,
  };
}

// ---------------------------------------------------------------------------
// Long-lived read-only query child
// ---------------------------------------------------------------------------

type ExecFn = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

/** Read-only query argv. A live managed control socket is multiplexed via
 * `app-server proxy --sock` so thread/list does not spawn a second daemon. */
export function codexAppServerQueryArgs(
  controlSocketPath?: string | null,
): string[] {
  // A selfhost query may observe the real native catalog, but must never join
  // a managed daemon that can restore interrupted turns before initialize.
  if (selfHostedProfileEnabled()) return ["app-server", "--stdio"];
  const sock =
    typeof controlSocketPath === "string" ? controlSocketPath.trim() : "";
  if (sock) return ["app-server", "proxy", "--sock", sock];
  return ["app-server"];
}

/** Sidebar discovery must read the real Desktop catalog. The isolated
 * CODEX_HOME control socket belongs to the send daemon and currently never
 * completes initialize, so proxying it turns every snapshot into a disk dump. */
export function controlSocketForCodexSidebarQuery(
  socketPath?: string | null,
  isolatedCodexHome?: string | null,
): string | undefined {
  const sock = typeof socketPath === "string" ? socketPath.trim() : "";
  if (!sock) return undefined;
  const isolated =
    typeof isolatedCodexHome === "string" ? isolatedCodexHome.trim() : "";
  if (isolated) {
    const prefix = isolated.endsWith(path.sep)
      ? isolated
      : `${isolated}${path.sep}`;
    if (sock === isolated || sock.startsWith(prefix)) return undefined;
  }
  return sock;
}

export type CodexThreadSourceOpts = {
  codexBin?: string;
  resolveQueryBin?: () => Promise<string>;
  spawn?: SpawnFn;
  /** Managed daemon control socket. When set, thread/list uses `proxy --sock`. */
  controlSocketPath?: string;
  /** Injectable exec for ps/lsof (tests). */
  exec?: ExecFn;
  homedir?: string;
  log?: (line: string) => void;
  rpcTimeoutMs?: number;
  /** Read-only phone-activity recency from the managed app-server home. */
  readManagedRecency?: () => Promise<ManagedRecency>;
  /** Picker visibility for a managed-only cwd (tmp/probe/canary stay out). */
  isPickerVisibleCwd?: (cwd: string) => boolean;
  now?: () => number;
};

export type CodexThreadSource = {
  /** thread/list-backed session list, or null when the caller must fall back
   * to the disk scan (spawn/RPC/parse failure or respawn backoff window). */
  listSessions: () => Promise<SessionInfo[] | null>;
  rolloutObservedAtFor?: (sessions: SessionInfo[]) => ReadonlyMap<string, number> | undefined;
  rolloutRunningFor?: (sessions: SessionInfo[]) => ReadonlyMap<string, number> | undefined;
  catalogOnlyFor?: (sessions: SessionInfo[]) => ReadonlySet<string> | undefined;
  observationsFor?: (sessions: SessionInfo[]) => ReadonlyMap<string, number> | undefined;
  /** Widen the next official read (pages) and/or resolve ids by thread/read. */
  requestWindow: (request: CodexSidebarWindowRequest) => void;
  /** Window metadata of the last successful official read (null after a
   * failed read, so stale found/missing is never re-published). */
  window: () => CodexSidebarWindow | null;
  /** An id requested by id: the snapshot must always deliver it. */
  isReached: (id: string) => boolean;
  /** Drop cached deep pages and by-id reads (after a native archive /
   * unarchive / rename, or an observed Desktop state change). */
  invalidate: () => void;
  readTitle: (id: string) => Promise<import("./codex-session-title-sync.js").CodexObservedTitle | null>;
  stop: () => void;
};

export function createCodexThreadSource(
  opts: CodexThreadSourceOpts = {},
): CodexThreadSource {
  const log = opts.log ?? (() => {});
  const home = opts.homedir ?? os.homedir();
  const rpcTimeout = opts.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const exec: ExecFn =
    opts.exec ??
    (async (cmd, args) => {
      const { stdout } = await execP(cmd, args, {
        maxBuffer: 16 * 1024 * 1024,
      });
      return { stdout };
    });
  const spawnFn: SpawnFn = opts.spawn ?? createCodexDesktopStateSpawn();
  const now = opts.now ?? Date.now;
  // Object identity survives cache hits, page expansion and demotion from the first page.
  const fetched = new WeakMap<CodexThread, number>();
  const rolloutObservedAt = new WeakMap<SessionInfo[], ReadonlyMap<string, number>>();
  const rolloutRunning = new WeakMap<SessionInfo[], ReadonlyMap<string, number>>();
  const catalogOnly = new WeakMap<SessionInfo[], ReadonlySet<string>>();
  const observations = new WeakMap<SessionInfo[], ReadonlyMap<string, number>>();
  const pickerVisible = opts.isPickerVisibleCwd ?? (() => true);

  // Requested depth decays to one page; reach ids expire independently.
  // Per-requester leases: the window is the deepest unexpired lease, so one
  // phone's pages:1 never shrinks another phone's widened list.
  const leases = new Map<string, { pages: number; until: number }>();
  const reach = new Map<string, number>(); // id -> expiresAt
  let lastWindow: CodexSidebarWindow | null = null;
  // Metadata-only by-id results. `managedAt` keys phone-activity lifts: they
  // are re-read only when that managed recency changes.
  const readCache = new Map<string, { thread: CodexThread | null; at: number; managedAt?: number }>();
  type PageCache = {
    pages: number;
    /** Rows after page 1, newest first (may include rows that shifted out of
     * an earlier page 1). */
    deep: CodexThread[];
    lastTop: CodexThread[];
    tailCursor: string | null;
    hasMore: boolean;
    fetchedAt: number;
  };
  const pageCaches = new Map<boolean, PageCache>();

  function requestWindow(request: CodexSidebarWindowRequest): void {
    const at = now();
    if (request.pages !== undefined) {
      const pages = Math.min(Math.max(1, Math.floor(request.pages)), CODEX_SIDEBAR_MAX_PAGES);
      const key = request.requester ?? "default";
      leases.delete(key);
      if (pages > 1) leases.set(key, { pages, until: at + CODEX_SIDEBAR_WINDOW_TTL_MS });
      while (leases.size > CODEX_SIDEBAR_LEASE_LIMIT) {
        const oldest = leases.keys().next().value;
        if (oldest === undefined) break;
        leases.delete(oldest);
      }
    }
    for (const id of request.includeIds ?? []) {
      reach.delete(id);
      reach.set(id, at + CODEX_SIDEBAR_REACH_TTL_MS);
      // An explicit by-id request always gets a fresh answer.
      readCache.delete(id);
    }
    while (reach.size > CODEX_SIDEBAR_REACH_LIMIT) {
      const oldest = reach.keys().next().value;
      if (oldest === undefined) break;
      reach.delete(oldest);
    }
  }

  function currentPages(): number {
    const at = now();
    let pages = 1;
    for (const [key, lease] of leases) {
      if (lease.until <= at) leases.delete(key);
      else pages = Math.max(pages, lease.pages);
    }
    return pages;
  }

  function isReached(id: string): boolean {
    const until = reach.get(id.toLowerCase());
    return until !== undefined && until > now();
  }

  function currentReachIds(): string[] {
    const at = now();
    for (const [id, until] of reach) if (until <= at) reach.delete(id);
    return [...reach.keys()];
  }

  let stopped = false;
  let child: ChildLike | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 0;
  const pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  // Exponential-backoff respawn gate: listSessions() runs on the snapshot
  // interval, so the "timer" is lazy — within the backoff window we return
  // null (→ disk-scan fallback) without touching the child.
  let backoffMs = 0;
  let nextSpawnAllowedAt = 0;

  function failAllPending(err: Error) {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function noteChildDown(
    reason: string,
    opts: { kill?: boolean; force?: boolean } = {},
  ) {
    if (stopped) return;
    const c = child;
    const hadState = c != null || ready != null || pending.size > 0;
    if (!hadState && !opts.force) return;
    if (c) log(`codex-thread-source: child down (${reason})`);
    child = null;
    ready = null;
    failAllPending(new Error(`app-server child down: ${reason}`));
    if (opts.kill && c) {
      try {
        c.kill();
      } catch {
        /* already gone */
      }
    }
    backoffMs = backoffMs
      ? Math.min(backoffMs * 2, BACKOFF_MAX_MS)
      : BACKOFF_MIN_MS;
    nextSpawnAllowedAt = Date.now() + backoffMs;
  }

  function request<T>(method: string, params: unknown): Promise<T> {
    const c = child;
    if (!c) return Promise.reject(new Error("no app-server child"));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new Error(`${method} timed out after ${rpcTimeout}ms`);
        reject(err);
        noteChildDown(err.message, { kill: true });
      }, rpcTimeout);
      pending.set(id, { resolve, reject, timer });
      try {
        c.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e as Error);
      }
    });
  }

  function ensureReady(): Promise<void> {
    if (stopped) return Promise.reject(new Error("stopped"));
    if (ready) return ready;
    if (Date.now() < nextSpawnAllowedAt) {
      return Promise.reject(
        new Error(`respawn backoff (${backoffMs}ms) in effect`),
      );
    }
    ready = openQueryTransport().catch(error => {
      noteChildDown(`query unavailable: ${(error as Error).message}`);
      throw error;
    });
    return ready;
  }

  async function openQueryTransport(): Promise<void> {
    const bin = opts.codexBin ?? await (opts.resolveQueryBin ?? resolveCodexCatalogQueryBin)();
    if (stopped) throw new Error("stopped");
    log(`codex-thread-source: opening query app-server transport (${bin})`);
    let c: ChildLike;
    try {
      c = spawnFn(bin, codexAppServerQueryArgs(opts.controlSocketPath), {
        cwd: codexQueryRuntimeCwd(home),
      });
    } catch (e) {
      noteChildDown(`spawn failed: ${(e as Error).message}`, { force: true });
      return Promise.reject(e as Error);
    }
    child = c;

    // StringDecoder buffers split multi-byte UTF-8 (CJK thread names/previews
    // arrive in these RPC results) so a chunk boundary mid-character never
    // becomes U+FFFD garbage in the session-list titles.
    const decoder = new StringDecoder("utf8");
    let buf = "";
    c.stdout.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        // Route responses to their pending request; ignore notifications and
        // server_requests (a read-only client never has anything to approve).
        if (typeof o?.id === "number" && ("result" in o || "error" in o)) {
          const p = pending.get(o.id);
          if (!p) continue;
          pending.delete(o.id);
          clearTimeout(p.timer);
          if (o.error) {
            p.reject(
              new Error(`rpc error ${o.error.code}: ${o.error.message}`),
            );
          } else {
            p.resolve(o.result);
          }
        }
      }
    });
    c.on("error", (e: Error) => noteChildDown(`error: ${e.message}`));
    c.on("exit", (code: number | null, signal: string | null) =>
      noteChildDown(`exit code=${code} signal=${signal}`),
    );

    // Handshake: initialize only. Current app-server clients do not send the
    // legacy MCP-style `initialized` notification. READ-ONLY: after this, only
    // thread/list is sent (see file-top constraint).
    await request("initialize", {
      clientInfo: {
        name: CODEX_CLIENT_NAME,
        title: "Nexting Agent Control",
        version: "0.6.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
  }

  type ListedThreads = { times: ReadonlyMap<string, number>; threads: CodexThread[]; window: CodexSidebarWindow };

  /** The bounded official window: `pages` recency pages of active threads
   * (one by default) plus up to five archived pages, every pin, ids requested
   * by id, and threads with newer phone activity. Never the whole catalog;
   * paging only happens on an explicit phone request. */
  async function listThreads(
    pinnedIds: string[],
    pages: number,
    reachIds: string[],
    managed: ManagedRecency,
  ): Promise<ListedThreads> {
    const fetchPages = async (
      archived: boolean,
      startCursor: string | null,
      count: number,
    ): Promise<{ rows: CodexThread[]; cursor: string | null; hasMore: boolean }> => {
      const rows: CodexThread[] = [];
      let cursor = startCursor;
      for (let page = 0; page < count; page += 1) {
        const res: { data?: CodexThread[]; nextCursor?: string | null } =
          await request("thread/list", {
            archived,
            useStateDbOnly: true,
            sortKey: "recency_at",
            sortDirection: "desc",
            limit: PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          });
        const data = Array.isArray(res?.data) ? res.data : [];
        const observedAt = now();
        for (const row of data) {
          const thread = { ...row, archived };
          fetched.set(thread, observedAt);
          rows.push(thread);
        }
        const next =
          typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
        if (!next || next === cursor || data.length === 0) {
          return { rows, cursor: null, hasMore: false };
        }
        cursor = next;
      }
      return { rows, cursor, hasMore: true };
    };
    /** Page 1 is always fresh. Pages 2..n of a widened window come from a
     * keyset-cursor cache (the official cursor is `recency|id`, stable across
     * reads) and are fully revalidated every CODEX_SIDEBAR_DEEP_PAGE_TTL_MS. */
    const listPages = async (
      archived: boolean,
      maxPages: number,
    ): Promise<{ rows: CodexThread[]; hasMore: boolean; fresh: number }> => {
      const top = await fetchPages(archived, null, 1);
      if (maxPages <= 1 || !top.hasMore) {
        pageCaches.delete(archived);
        return { rows: top.rows, hasMore: top.hasMore, fresh: top.rows.length };
      }
      const at = now();
      let cache = pageCaches.get(archived);
      let refreshedDeep = false;
      if (!cache || cache.pages > maxPages || at - cache.fetchedAt >= CODEX_SIDEBAR_DEEP_PAGE_TTL_MS) {
        const deep = await fetchPages(archived, top.cursor, maxPages - 1);
        refreshedDeep = true;
        cache = {
          pages: maxPages,
          deep: deep.rows,
          lastTop: top.rows,
          tailCursor: deep.cursor,
          hasMore: deep.hasMore,
          fetchedAt: at,
        };
      } else {
        if (cache.pages < maxPages && cache.hasMore && cache.tailCursor) {
          const more = await fetchPages(archived, cache.tailCursor, maxPages - cache.pages);
          cache = { ...cache, deep: [...cache.deep, ...more.rows], tailCursor: more.cursor, hasMore: more.hasMore };
        }
        // Rows that were on the previous page 1 but not on this one moved
        // down (newer threads arrived); keep them until revalidation.
        const topIds = new Set(top.rows.map((row) => row.id.toLowerCase()));
        const seenDeep = new Set<string>();
        const merged = [...cache.lastTop, ...cache.deep].filter((row) => {
          const id = row.id.toLowerCase();
          if (topIds.has(id) || seenDeep.has(id)) return false;
          seenDeep.add(id);
          return true;
        });
        merged.sort((a, b) => threadRecencySeconds(b) - threadRecencySeconds(a));
        cache = { ...cache, pages: maxPages, deep: merged, lastTop: top.rows };
      }
      pageCaches.set(archived, cache);
      const topIds = new Set(top.rows.map((row) => row.id.toLowerCase()));
      let deep = cache.deep.filter((row) => !topIds.has(row.id.toLowerCase()));
      let hasMore = cache.hasMore;
      const budget = (maxPages - 1) * PAGE_LIMIT;
      if (deep.length > budget) {
        deep = deep.slice(0, budget);
        hasMore = true;
      }
      // Fully refetched deep pages are fresh too; cached ones are not.
      // Two reads can share a clock tick without sharing a deep-page fetch.
      const fresh = refreshedDeep ? top.rows.length + deep.length : top.rows.length;
      return { rows: [...top.rows, ...deep], hasMore, fresh };
    };
    const active = await listPages(false, pages);
    const archived = await listPages(
      true,
      Math.min(pages, CODEX_SIDEBAR_ARCHIVED_MAX_PAGES),
    );
    const seen = new Set<string>();
    const dedupe = (thread: CodexThread): boolean => {
      const id = thread.id.toLowerCase();
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    };
    // Freshly read rows win over cached deep rows: a thread archived (or
    // unarchived) since the deep cache was filled must not bounce back into
    // its old section. A cached row whose id is now freshly in the other list
    // is dropped before the cross-list dedupe below.
    const freshArchivedIds = new Set(archived.rows.slice(0, archived.fresh).map((row) => row.id.toLowerCase()));
    const freshActiveIds = new Set(active.rows.slice(0, active.fresh).map((row) => row.id.toLowerCase()));
    const activeRows = active.rows
      .filter((row, index) => index < active.fresh || !freshArchivedIds.has(row.id.toLowerCase()))
      .filter(dedupe);
    const archivedRows = archived.rows
      .filter((row, index) => index < archived.fresh || !freshActiveIds.has(row.id.toLowerCase()))
      .filter(dedupe);
    // A page is bounded by recency, pins are not. Read only missing pin metadata;
    // never paginate the entire catalog or resume execution to discover a row.
    const pinnedRows: CodexThread[] = [];
    const missing = pinnedIds.filter(id => !seen.has(id));
    for (let offset = 0; offset < missing.length; offset += 4) {
      const pinned = await Promise.all(missing.slice(offset, offset + 4).map(async id => {
        let result: { thread?: CodexThread };
        try {
          result = await request<{ thread?: CodexThread }>("thread/read", {
            threadId: id,
            includeTurns: false,
          });
        } catch (error) {
          // Desktop can retain a pin after its thread was deleted. The same
          // explicit absence used by by-id reads must not poison every list.
          // Transport/permission errors still reject the complete snapshot.
          if (child && THREAD_ABSENT_RE.test((error as Error).message)) return null;
          throw error;
        }
        if (result.thread?.id?.toLowerCase() !== id) {
          throw new Error("codex_pinned_thread_unavailable");
        }
        fetched.set(result.thread, now());
        return result.thread;
      }));
      for (const thread of pinned) {
        if (!thread) continue;
        seen.add(thread.id.toLowerCase());
        pinnedRows.push(thread);
      }
    }
    // Metadata-only reads for rows outside the page window. A failed or empty
    // read proves nothing about other rows; it only excludes that id.
    // `null` = proven absent; `undefined` (not in the map) = unavailable.
    const readOutside = async (
      ids: string[],
      managedAtFor?: (id: string) => number,
    ): Promise<Map<string, CodexThread | null>> => {
      const out = new Map<string, CodexThread | null>();
      const at = now();
      const toRead = ids.filter((id) => {
        const cached = readCache.get(id);
        const managedAt = managedAtFor?.(id);
        if (
          cached &&
          at - cached.at < CODEX_SIDEBAR_READ_CACHE_MS &&
          (managedAt === undefined || cached.managedAt === managedAt)
        ) {
          out.set(id, cached.thread);
          return false;
        }
        return true;
      });
      for (let offset = 0; offset < toRead.length; offset += 4) {
        await Promise.all(toRead.slice(offset, offset + 4).map(async (id) => {
          let thread: CodexThread | null;
          try {
            const result = await request<{ thread?: CodexThread }>("thread/read", {
              threadId: id,
              includeTurns: false,
            });
            const row = result?.thread;
            thread = row?.id?.toLowerCase() === id
              ? { ...row, archived: threadPathIsArchived(row.path) }
              : null;
          } catch (error) {
            // A dead child (timeout) already failed every pending request and
            // rejects the whole official read. Only the app-server's explicit
            // "no such thread" answer is proof of absence.
            if (!child) throw error;
            if (!THREAD_ABSENT_RE.test((error as Error).message)) return;
            thread = null;
          }
          out.set(id, thread);
          if (readCache.size >= 2048) readCache.clear();
          const readAt = now();
          if (thread) fetched.set(thread, readAt);
          readCache.set(id, { thread, at: readAt, ...(managedAtFor ? { managedAt: managedAtFor(id) } : {}) });
        }));
      }
      return out;
    };
    const found: string[] = [];
    const missingIds: string[] = [];
    const extrasActive: CodexThread[] = [];
    const extrasArchived: CodexThread[] = [];
    for (const id of reachIds) if (seen.has(id)) found.push(id);
    const reachReads = await readOutside(reachIds.filter((id) => !seen.has(id)));
    for (const [id, thread] of reachReads) {
      if (!thread) {
        missingIds.push(id);
        reach.delete(id);
        readCache.delete(id);
        continue;
      }
      found.push(id);
      seen.add(id);
      (thread.archived ? extrasArchived : extrasActive).push(thread);
    }
    // Phone activity on a thread that sank below the official page: resolve it
    // so it re-enters at its real (phone) recency. Only when the window is cut
    // short — a complete active catalog already contains every active row.
    if (active.hasMore) {
      const oldest = activeRows.reduce(
        (min, thread) => Math.min(min, threadRecencySeconds(thread)),
        Number.POSITIVE_INFINITY,
      );
      const candidates = [...managed.entries()]
        .filter(([id, entry]) =>
          !seen.has(id) &&
          entry.recencyAt > oldest &&
          pickerVisible(entry.cwd))
        .sort(([, a], [, b]) => b.recencyAt - a.recencyAt)
        .slice(0, MANAGED_LIFT_READ_LIMIT)
        .map(([id]) => id);
      // Cached per managed recency: unchanged phone activity is not re-read.
      const liftReads = await readOutside(candidates, (id) => managed.get(id)?.recencyAt ?? 0);
      for (const [, thread] of liftReads) {
        // Archived on the Desktop, or managed-only (the ledger owns those).
        if (!thread || thread.archived) continue;
        const id = thread.id.toLowerCase();
        seen.add(id);
        extrasActive.push(thread);
      }
    }
    // Recency projection may clone a thread. Capture the winning row before projection.
    const times = new Map<string, number>();
    for (const row of [...activeRows, ...archivedRows, ...extrasActive, ...extrasArchived, ...pinnedRows]) {
      times.set(row.id.toLowerCase(), fetched.get(row) ?? 0);
    }
    const orderedActive = mergeCodexSidebarRecency({
      active: activeRows,
      extras: extrasActive,
      managed,
    });
    const orderedArchived = mergeCodexSidebarRecency({
      active: archivedRows,
      extras: extrasArchived,
    });
    return {
      times,
      threads: [
        ...orderedActive,
        ...pinnedRows.filter((thread) => !thread.archived),
        ...orderedArchived,
        ...pinnedRows.filter((thread) => thread.archived),
      ],
      window: {
        version: 1,
        pages,
        maxPages: CODEX_SIDEBAR_MAX_PAGES,
        pageSize: CODEX_SIDEBAR_PAGE_SIZE,
        hasMore: active.hasMore || archived.hasMore,
        hasMoreActive: active.hasMore,
        hasMoreArchived: archived.hasMore,
        found,
        missing: missingIds,
      },
    };
  }

  const readRolloutTurn = createRolloutTurnReader(undefined, { now });

  // --- first-line origin cache: per (path, mtime). List and content are
  // separate — opening a session reads that rollout; the sidebar must not
  // scan bodies or walk the tree to invent paths.
  type FileMeta = {
    mtimeMs: number;
    origin: SessionOrigin | null;
    sidebarThread: boolean;
  };
  const metaCache = new Map<string, FileMeta>();

  async function fileMetaFor(t: CodexThread): Promise<{
    origin: SessionOrigin | null;
    sidebarThread: boolean;
  }> {
    const file = typeof t.path === "string" && t.path.length > 0 ? t.path : null;
    if (!file) return { origin: null, sidebarThread: true };
    let stat: Awaited<ReturnType<typeof fsp.stat>>;
    try {
      stat = await fsp.stat(file);
    } catch {
      return { origin: null, sidebarThread: true };
    }
    const mtimeMs = stat.mtimeMs;
    const cached = metaCache.get(file);
    if (cached && cached.mtimeMs === mtimeMs) return cached;
    let origin: SessionOrigin | null = null;
    let sidebarThread = true;
    try {
      const obj = JSON.parse(await readFirstLine(file));
      if (obj?.type === "session_meta") {
        origin = mapOriginator(obj?.payload?.originator);
        sidebarThread = isCodexDesktopSidebarThread(obj?.payload);
      }
    } catch {
      /* unreadable/garbled first line → null */
    }
    const meta: FileMeta = { mtimeMs, origin, sidebarThread };
    metaCache.set(file, meta);
    return meta;
  }

  // --- session_index.jsonl cache (by mtime)
  let indexCache: { mtimeMs: number; map: Map<string, string> } | null = null;

  async function sessionIndexMap(): Promise<Map<string, string>> {
    const file = path.join(home, ".codex", "session_index.jsonl");
    let mtimeMs: number;
    try {
      mtimeMs = (await fsp.stat(file)).mtimeMs;
    } catch {
      return new Map();
    }
    if (indexCache && indexCache.mtimeMs === mtimeMs) return indexCache.map;
    try {
      const raw = await fsp.readFile(file, "utf8");
      indexCache = { mtimeMs, map: parseSessionIndexLines(raw.split("\n")) };
      return indexCache.map;
    } catch {
      return indexCache?.map ?? new Map();
    }
  }

  /** Desktop-app open-session uuids: ps → all app-server pids → lsof.
   * App not running / lsof failed → empty set, never an error. Runs once per
   * listSessions call (the snapshot loop is already throttled). */
  async function desktopOpenUuids(): Promise<Set<string>> {
    try {
      const { stdout } = await exec("ps", ["-axww", "-o", "pid,ppid,command"]);
      const pids = findDesktopAppServerPids(parsePsOutput(stdout));
      if (pids.length === 0) return new Set();
      const perProcess = await Promise.all(
        pids.map(async (pid) => {
          try {
            const { stdout: lsofOut } = await exec("lsof", [
              "-p",
              String(pid),
              "-Fn",
            ]);
            return parseLsofSessionUuids(lsofOut);
          } catch {
            // A stale process can disappear while lsof runs. Keep sessions
            // reported by the other matching app-server.
            return new Set<string>();
          }
        }),
      );
      return new Set(perProcess.flatMap((ids) => [...ids]));
    } catch {
      return new Set();
    }
  }

  let sawDesktopState = false;
  async function globalState(): Promise<CodexGlobalState> {
    // A self-hosted CLI profile may never have run the Codex desktop UI.
    // Pins are optional in that case. The actual thread/list RPC is still
    // mandatory, including for an empty catalog. Once the preferences exist,
    // never publish a replacement catalog on a failed or partial read.
    if (!sawDesktopState && selfHostedProfileEnabled()) {
      try {
        await fsp.lstat(path.join(home, ".codex", ".codex-global-state.json"));
        sawDesktopState = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyCodexGlobalState();
        throw error;
      }
    }
    return readCodexGlobalState(home, true);
  }

  async function listSessions(): Promise<SessionInfo[] | null> {
    try {
      await ensureReady();
      const appState = await globalState();
      const managed = (await opts.readManagedRecency?.().catch(() => undefined)) ?? new Map();
      const listed = await listThreads(
        appState.pinnedThreadOrder,
        currentPages(),
        currentReachIds(),
        managed,
      );
      const threads = listed.threads;
      // Success resets the respawn backoff.
      backoffMs = 0;
      nextSpawnAllowedAt = 0;

      const [openSet, indexMap] = await Promise.all([
        desktopOpenUuids(),
        sessionIndexMap(),
      ]);

      const sessions: SessionInfo[] = [];
      const unloaded = new Set<string>();
      const runningAt = new Map<string, number>();
      const observedAt = new Map<string, number>();
      for (const t of threads) {
        if (!t?.id) continue;
        if (t.cwd === CODEX_PROBE_CWD) continue; // our own probe sessions
        const idLc = t.id.toLowerCase();
        if (typeof t.path === "string" && t.path.length > 0) {
          rememberCodexSessionPath(t.id, t.path);
        }
        const meta = await fileMetaFor(t);
        if (!meta.sidebarThread) continue;
        if (t.status?.type === "notLoaded") unloaded.add(idLc);
        const info = threadToSessionInfo(t, {
          origin: meta.origin,
          openIn: openSet.has(idLc) ? "desktop-app" : null,
          appChat: appState.projectlessThreadIds.has(idLc),
          pinned: appState.pinnedThreadIds.has(idLc),
          unread: appState.unreadThreadIds.has(idLc),
          projectPinned:
            typeof t.cwd === "string" &&
            (appState.pinnedProjectPaths.has(t.cwd) ||
              appState.pinnedProjectIds.has(t.cwd)),
        });
        if (
          t.status?.type === "notLoaded" &&
          openSet.has(idLc) &&
          typeof t.path === "string" &&
          uuidFromRolloutPath(t.path) === idLc
        ) {
          const turn = await readRolloutTurn(t.path);
          if (turn?.observedAt !== undefined) {
            info.status = turn.status === "running" ? "running" : "idle";
            observedAt.set(idLc, turn.observedAt);
            if (info.status === "running") {
              unloaded.delete(idLc);
              runningAt.set(idLc, turn.observedAt);
            }
          }
        }
        const { title, nameSource } = pickThreadTitle(t, indexMap.get(idLc));
        info.title = title;
        info.nameSource = nameSource;
        sessions.push(info);
      }
      lastWindow = listed.window;
      const result = applyCodexSidebarState(sessions, appState);
      rolloutObservedAt.set(result, observedAt);
      rolloutRunning.set(result, runningAt);
      catalogOnly.set(result, unloaded);
      observations.set(result, listed.times);
      return result;
    } catch (e) {
      // Never let a later publication reuse found/missing from an older read.
      lastWindow = null;
      log(
        `codex-thread-source: official sidebar unavailable: ${(e as Error).message}`,
      );
      return null;
    }
  }

  async function readTitle(id: string): Promise<import("./codex-session-title-sync.js").CodexObservedTitle | null> {
    try {
      await ensureReady();
      const result: { thread?: CodexThread } = await request("thread/read", {
        threadId: id,
        includeTurns: false,
      });
      if (result.thread?.id?.toLowerCase() !== id.toLowerCase()) return null;
      const { title, nameSource } = pickThreadTitle(result.thread, undefined);
      return title && (nameSource === "app-title" || nameSource === "preview")
        ? { title, nameSource } : null;
    } catch (error) {
      log(`codex title read failed ${id.slice(0, 8)}: ${(error as Error).message}`);
      return null;
    }
  }

  return {
    listSessions,
    rolloutObservedAtFor: sessions => rolloutObservedAt.get(sessions),
    rolloutRunningFor: sessions => rolloutRunning.get(sessions),
    catalogOnlyFor: sessions => catalogOnly.get(sessions),
    observationsFor: sessions => observations.get(sessions),
    readTitle,
    requestWindow,
    window: () => lastWindow,
    isReached,
    invalidate: () => {
      pageCaches.clear();
      readCache.clear();
    },
    stop: () => {
      stopped = true;
      failAllPending(new Error("stopped"));
      try {
        child?.kill();
      } catch {
        /* already gone */
      }
      child = null;
      ready = null;
    },
  };
}
