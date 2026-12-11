import fs from "node:fs";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SKIP_THREAD_IDS = new Set(["empty-state-draft"]);

export type CursorSidebarSurface = "desktop" | "terminal";

export type CursorSidebarRemote = {
  remote: string;
  localPath: string;
};

export type CursorComposerSidebarMeta = {
  cwd?: string;
  workspaceId?: string;
  tracked: boolean;
  /** Current Glass metadata; [] means a known workspace with no repository. */
  repoUrls?: string[];
  lastUpdatedAt?: number;
  archived?: boolean;
  name?: string;
  draft?: boolean;
};

export type CursorSidebarState = {
  pinnedIds: string[];
  sectionOrder: string[];
  remotes: CursorSidebarRemote[];
  composers: Record<string, CursorComposerSidebarMeta>;
};

export type CursorSidebarUnavailableReason =
  | "storage_unavailable"
  | "storage_changed"
  | "query_failed"
  | "native_payload_invalid";

export type CursorSidebarRead =
  | {
      authority: "verified";
      state: CursorSidebarState;
      fingerprint: string;
    }
  | {
      authority: "cached";
      state: CursorSidebarState;
      reason: "native_key_absent";
    }
  | {
      authority: "unavailable";
      reason: CursorSidebarUnavailableReason;
    };

export type CursorSidebarCatalogItem = {
  nativeThreadId: string;
  updatedAt: number;
  cwd?: string;
  projectKey?: string;
  inDesktopList: boolean;
};

export type CursorSidebarRow = {
  nativeThreadId: string;
  pinned: boolean;
  pinnedPosition: number | null;
  archived: boolean;
  repositoryId: string;
  repositoryName: string;
  repositoryPosition: number;
  snapshotPosition: number;
  surface: CursorSidebarSurface;
  cwd?: string;
};

export type CursorDesktopSidebarDependencies = {
  readSidebarState?: () => Promise<CursorSidebarState>;
};

const EMPTY_SIDEBAR: CursorSidebarState = {
  pinnedIds: [],
  sectionOrder: [],
  remotes: [],
  composers: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeCursorThreadId(value: string): string {
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function decodeCursorProjectKey(projectKey: string): string {
  const trimmed = projectKey.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/") || trimmed.includes("://")) return trimmed;
  return trimmed.replace(/-/g, "/").replace(/^Users\//, "/Users/");
}

function remotesForPath(
  fsPath: string,
  remotes: CursorSidebarRemote[],
): CursorSidebarRemote[] {
  const resolved = fsPath.replace(/\/+$/, "");
  if (!resolved) return [];
  let bestLength = -1;
  let best: CursorSidebarRemote[] = [];
  for (const remote of remotes) {
    const local = remote.localPath.replace(/\/+$/, "");
    if (!local) continue;
    if (resolved === local || resolved.startsWith(`${local}/`)) {
      if (local.length > bestLength) {
        bestLength = local.length;
        best = [remote];
      } else if (local.length === bestLength) {
        best.push(remote);
      }
    }
  }
  return best;
}

export function normalizeGitRemoteUrl(url: string): string {
  let value = url.trim();
  if (!value) return "";
  value = value.replace(/\.git$/i, "");
  const scp = /^git@([^:]+):(.+)$/.exec(value);
  if (scp) return `${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
  const ssh = /^ssh:\/\/(?:git@)?([^/]+)\/(.+)$/.exec(value);
  if (ssh) return `${ssh[1]}/${ssh[2].replace(/^\/+/, "")}`;
  try {
    const parsed = new URL(value);
    if (parsed.host) {
      return `${parsed.host}${parsed.pathname}`.replace(/^\/+/, "").replace(/\/+$/, "");
    }
  } catch {
    /* keep host/path form already used by Glass */
  }
  return value.replace(/^\/+/, "").replace(/\/+$/, "");
}

function uniqueRemoteUrls(urls: string[] | undefined): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls ?? []) {
    const value = normalizeGitRemoteUrl(raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

function repositoryFromUrls(urls: string[]): { id: string; name: string } | undefined {
  const unique = uniqueRemoteUrls(urls).slice().sort();
  if (unique.length === 0) return undefined;
  return {
    id: `repo:${unique.join("|")}`,
    name: unique.map((url) => url.split("/").filter(Boolean).pop() ?? url).join(", "),
  };
}

function glassSectionKey(id: string): string {
  if (!id.startsWith("repo:")) return id;
  return repositoryFromUrls(id.slice("repo:".length).split("|"))?.id ?? id;
}

export function assignGlassSidebarRepository(input: {
  folder: string;
  workspaceId?: string;
  trackedUrls?: string[];
  gitRemotes?: string[];
  inheritGitRemotes: boolean;
  sectionOrder: string[];
}): { id: string; name: string } {
  const candidates = new Set(
    uniqueRemoteUrls(
      input.inheritGitRemotes && (input.gitRemotes?.length ?? 0) > 0
        ? input.gitRemotes
        : input.trackedUrls,
    ),
  );
  const matching: Array<{ id: string; urls: string[]; name: string; index: number }> = [];
  for (const [index, id] of input.sectionOrder.entries()) {
    if (!id.startsWith("repo:")) continue;
    const urls = uniqueRemoteUrls(id.slice("repo:".length).split("|"));
    if (urls.length === 0 || urls.some((url) => !candidates.has(url))) continue;
    matching.push({
      id,
      urls,
      name: urls.map((url) => url.split("/").filter(Boolean).pop() ?? url).join(", "),
      index,
    });
  }
  if (matching.length > 0) {
    matching.sort((left, right) => {
      if (right.urls.length !== left.urls.length) return right.urls.length - left.urls.length;
      return left.index - right.index;
    });
    return { id: matching[0]!.id, name: matching[0]!.name };
  }
  const folder = input.folder.trim() || "workspace";
  const workspaceId = input.workspaceId?.trim();
  if (workspaceId) return { id: `workspace:${workspaceId}`, name: folder };
  return { id: `workspace:${folder}`, name: folder };
}

function inspectGitFolder(folder: string): { inherit: boolean; remotes: string[] } {
  if (!folder) return { inherit: false, remotes: [] };
  const gitPath = path.join(folder, ".git");
  try {
    const stat = fs.lstatSync(gitPath);
    if (stat.isFile()) return { inherit: false, remotes: [] };
    if (!stat.isDirectory()) return { inherit: false, remotes: [] };
    const config = fs.readFileSync(path.join(gitPath, "config"), "utf8");
    const remotes: string[] = [];
    const seen = new Set<string>();
    let inRemote = false;
    for (const line of config.split(/\r?\n/)) {
      if (/^\s*\[remote\s+"[^"]+"\]\s*$/.test(line)) {
        inRemote = true;
        continue;
      }
      if (/^\s*\[/.test(line)) {
        inRemote = false;
        continue;
      }
      if (!inRemote) continue;
      const match = /^\s*url\s*=\s*(.+)\s*$/.exec(line);
      if (!match) continue;
      const remote = normalizeGitRemoteUrl(match[1]);
      if (!remote || seen.has(remote)) continue;
      seen.add(remote);
      remotes.push(remote);
    }
    return { inherit: true, remotes };
  } catch {
    return { inherit: false, remotes: [] };
  }
}

function repositoryFromRemotes(matched: CursorSidebarRemote[]): { id: string; name: string } | undefined {
  return repositoryFromUrls(matched.map((remote) => remote.remote));
}

export function repositoryForPath(
  fsPath: string,
  remotes: CursorSidebarRemote[],
  workspaceId?: string,
): { id: string; name: string } {
  return repositoryForComposer({ cwd: fsPath, workspaceId, tracked: true }, remotes);
}

export function repositoryForComposer(
  composer: CursorComposerSidebarMeta & { cwd?: string },
  remotes: CursorSidebarRemote[],
): { id: string; name: string } {
  const resolved = (composer.cwd ?? "").replace(/\/+$/, "");
  const folder = resolved.split("/").filter(Boolean).pop() ?? "workspace";
  if (composer.repoUrls !== undefined) {
    const native = repositoryFromUrls(composer.repoUrls);
    if (native) return native;
  } else if (composer.tracked !== false) {
    const fromRemotes = repositoryFromRemotes(remotesForPath(resolved, remotes));
    if (fromRemotes) return fromRemotes;
  }
  const workspaceId = composer.workspaceId && composer.workspaceId !== "empty-window"
    ? composer.workspaceId
    : "";
  if (workspaceId) return { id: `workspace:${workspaceId}`, name: folder };
  return { id: `workspace:${folder}`, name: folder };
}

function catalogCwd(item: CursorSidebarCatalogItem, state: CursorSidebarState): string {
  const composer = state.composers[normalizeCursorThreadId(item.nativeThreadId)];
  if (composer?.cwd) return composer.cwd;
  if (item.cwd) return item.cwd;
  if (item.projectKey) return decodeCursorProjectKey(item.projectKey);
  return "";
}

function catalogWorkspaceId(
  item: CursorSidebarCatalogItem,
  state: CursorSidebarState,
): string | undefined {
  return state.composers[normalizeCursorThreadId(item.nativeThreadId)]?.workspaceId;
}

export function applyPinnedIds(
  current: string[],
  nativeThreadId: string,
  pinned: boolean,
): string[] {
  const id = normalizeCursorThreadId(nativeThreadId);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const raw of current) {
    const value = normalizeCursorThreadId(raw);
    if (!value || value === id || seen.has(value) || SKIP_THREAD_IDS.has(value)) continue;
    seen.add(value);
    next.push(value);
  }
  if (!id || !pinned) return next;
  return [id, ...next];
}

export function applyComposerHeadersArchive(
  headers: unknown,
  nativeThreadId: string,
  archived: boolean,
): { allComposers: Array<Record<string, unknown>> } | undefined {
  if (!isRecord(headers) || !Array.isArray(headers.allComposers)) return undefined;
  const id = normalizeCursorThreadId(nativeThreadId);
  if (!id) return undefined;
  let found = false;
  const allComposers = headers.allComposers.map((composer) => {
    if (!isRecord(composer) || typeof composer.composerId !== "string") return composer;
    if (normalizeCursorThreadId(composer.composerId) !== id) return composer;
    found = true;
    return { ...composer, isArchived: archived };
  });
  return found ? { ...headers, allComposers } : undefined;
}

export function applySidebarMutation(
  state: { pinnedIds: string[]; headers: unknown },
  nativeThreadId: string,
  change: { pinned?: boolean; archived?: boolean },
): { pinnedIds: string[]; headers: unknown } | undefined {
  let pinnedIds = state.pinnedIds;
  let headers = state.headers;
  if (change.archived === true) {
    const nextHeaders = applyComposerHeadersArchive(headers, nativeThreadId, true);
    if (!nextHeaders) return undefined;
    return { pinnedIds: applyPinnedIds(pinnedIds, nativeThreadId, false), headers: nextHeaders };
  }
  if (change.archived === false) {
    const nextHeaders = applyComposerHeadersArchive(headers, nativeThreadId, false);
    if (!nextHeaders) return undefined;
    headers = nextHeaders;
  }
  if (change.pinned !== undefined) {
    if (change.pinned) {
      const nextHeaders = applyComposerHeadersArchive(headers, nativeThreadId, false);
      if (nextHeaders) headers = nextHeaders;
    }
    pinnedIds = applyPinnedIds(pinnedIds, nativeThreadId, change.pinned);
  }
  return { pinnedIds, headers };
}

function catalogRecency(
  item: CursorSidebarCatalogItem,
  state: CursorSidebarState,
): number {
  const header = state.composers[normalizeCursorThreadId(item.nativeThreadId)]?.lastUpdatedAt;
  // Transcript mtimes can change during export; Glass sorts by the native header.
  return typeof header === "number" && Number.isFinite(header) ? header : item.updatedAt || 0;
}

export function projectCursorSidebar(
  catalog: CursorSidebarCatalogItem[],
  state: CursorSidebarState = EMPTY_SIDEBAR,
): CursorSidebarRow[] {
  const pinnedOrder = new Map<string, number>();
  for (const raw of state.pinnedIds) {
    const id = normalizeCursorThreadId(raw);
    if (!id || pinnedOrder.has(id) || SKIP_THREAD_IDS.has(id)) continue;
    pinnedOrder.set(id, pinnedOrder.size);
  }

  const unique = new Map<string, CursorSidebarCatalogItem>();
  for (const item of catalog) {
    const id = normalizeCursorThreadId(item.nativeThreadId);
    if (!id || SKIP_THREAD_IDS.has(id)) continue;
    const existing = unique.get(id);
    if (!existing || catalogRecency(item, state) > catalogRecency(existing, state)) {
      unique.set(id, { ...item, nativeThreadId: id });
    }
  }

  const rows = [...unique.values()].map((item) => {
    const cwd = catalogCwd(item, state);
    const composer = state.composers[item.nativeThreadId];
    const repo = repositoryForComposer(
      {
        cwd,
        workspaceId: composer?.workspaceId ?? catalogWorkspaceId(item, state),
        tracked: composer?.tracked ?? true,
        repoUrls: composer?.repoUrls,
      },
      state.remotes,
    );
    return {
      item,
      cwd,
      repo,
      recency: catalogRecency(item, state),
      // Glass keeps pinned archived agents visible. Do not rewrite the native
      // archive bit: after unpinning they must return to Archived.
      pinned: pinnedOrder.has(item.nativeThreadId),
      archived: composer?.archived === true,
      surface: (item.inDesktopList || Boolean(composer) ? "desktop" : "terminal") as CursorSidebarSurface,
    };
  });

  const pinned = rows
    .filter((row) => row.pinned)
    .sort((left, right) => {
      if (right.recency !== left.recency) return right.recency - left.recency;
      return left.item.nativeThreadId.localeCompare(right.item.nativeThreadId);
    });
  const archived = rows
    .filter((row) => row.archived && !row.pinned)
    .sort((left, right) => {
      if (right.recency !== left.recency) return right.recency - left.recency;
      return left.item.nativeThreadId.localeCompare(right.item.nativeThreadId);
    });

  const sectionIndex = new Map(state.sectionOrder.map((id, index) => [glassSectionKey(id), index]));
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.pinned || row.archived) continue;
    const list = groups.get(row.repo.id) ?? [];
    list.push(row);
    groups.set(row.repo.id, list);
  }
  for (const list of groups.values()) {
    list.sort((left, right) => {
      if (right.recency !== left.recency) return right.recency - left.recency;
      return left.item.nativeThreadId.localeCompare(right.item.nativeThreadId);
    });
  }

  const restrictToSectionOrder = state.sectionOrder.length > 0;
  const orderedGroupIds = [...groups.keys()]
    .filter((id) =>
      !restrictToSectionOrder
      || sectionIndex.has(id)
      || sectionIndex.has(glassSectionKey(id)),
    )
    .sort((left, right) => {
    const leftIndex = sectionIndex.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = sectionIndex.get(right) ?? Number.MAX_SAFE_INTEGER;
    if (leftIndex !== rightIndex) return leftIndex - rightIndex;
    const leftLatest = groups.get(left)?.[0]?.recency ?? 0;
    const rightLatest = groups.get(right)?.[0]?.recency ?? 0;
    if (rightLatest !== leftLatest) return rightLatest - leftLatest;
    return left.localeCompare(right);
  });

  const painted: CursorSidebarRow[] = [];
  const paint = (
    row: (typeof rows)[number],
    flags: { pinned: boolean; pinnedPosition: number | null; archived: boolean; repositoryPosition: number },
  ): void => {
    painted.push({
      nativeThreadId: row.item.nativeThreadId,
      pinned: flags.pinned,
      pinnedPosition: flags.pinnedPosition,
      archived: flags.archived,
      repositoryId: row.repo.id,
      repositoryName: row.repo.name,
      repositoryPosition: flags.repositoryPosition,
      snapshotPosition: painted.length,
      surface: row.surface,
      ...(row.cwd ? { cwd: row.cwd } : {}),
    });
  };
  pinned.forEach((row, index) => {
    paint(row, { pinned: true, pinnedPosition: index, archived: false, repositoryPosition: 0 });
  });
  orderedGroupIds.forEach((groupId, repositoryPosition) => {
    for (const row of groups.get(groupId) ?? []) {
      paint(row, {
        pinned: false,
        pinnedPosition: null,
        archived: false,
        repositoryPosition: repositoryPosition + 1,
      });
    }
  });
  archived.forEach((row) => {
    paint(row, { pinned: false, pinnedPosition: null, archived: true, repositoryPosition: 0 });
  });
  return painted;
}

function fileUriPath(value: unknown): string {
  if (typeof value === "string") {
    return value.replace(/^file:\/\//, "");
  }
  if (!isRecord(value)) return "";
  if (typeof value.fsPath === "string") return value.fsPath;
  if (typeof value.path === "string") return value.path;
  if (typeof value.external === "string") return value.external.replace(/^file:\/\//, "");
  return "";
}

async function ownedRegularFile(
  file: string,
  ownerUid: number | undefined,
): Promise<fs.Stats | undefined> {
  try {
    const resolved = path.resolve(file);
    const stat = await fsp.lstat(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    if (ownerUid !== undefined && stat.uid !== ownerUid) return undefined;
    return stat;
  } catch {
    return undefined;
  }
}

export async function writeSqliteText(
  storagePath: string,
  key: string,
  value: string,
  options: { sqlitePath?: string; ownerUid?: number } = {},
): Promise<boolean> {
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const before = await ownedRegularFile(storagePath, ownerUid);
  if (!before) return false;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexting-cursor-sidebar-"));
  const payloadPath = path.join(tmpDir, "value");
  const escapedKey = key.replace(/'/g, "''");
  const escapedPath = payloadPath.replace(/'/g, "''");
  const query =
    `PRAGMA busy_timeout=2000; INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('${escapedKey}', readfile('${escapedPath}'));`;
  try {
    await fsp.writeFile(payloadPath, value, "utf8");
    await execFileAsync(
      options.sqlitePath ?? "/usr/bin/sqlite3",
      [storagePath, query],
      { timeout: 3_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
    );
    const after = await fsp.lstat(storagePath);
    return after.isFile() && !after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino;
  } catch {
    return false;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readCursorSidebarWriteState(
  options: {
    globalStoragePath?: string;
    pinnedStoragePath?: string;
    sqlitePath?: string;
    ownerUid?: number;
  } = {},
): Promise<{ pinnedIds: string[]; headers: unknown } | undefined> {
  const home = os.homedir();
  const globalStoragePath =
    options.globalStoragePath ??
    path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  const pinnedStoragePath =
    options.pinnedStoragePath ??
    path.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "workspaceStorage",
      "empty-window",
      "state.vscdb",
    );
  const sqlite = { sqlitePath: options.sqlitePath, ownerUid: options.ownerUid };
  const [pinnedRaw, headersRaw] = await Promise.all([
    readSqliteText(pinnedStoragePath, "cursor/pinnedComposers", sqlite),
    readSqliteText(globalStoragePath, "composer.composerHeaders", sqlite),
  ]);
  const pinnedRead = parseJson(pinnedRaw);
  const headersRead = parseJson(headersRaw);
  if (pinnedRead.kind === "unavailable" || headersRead.kind !== "value") {
    return undefined;
  }
  const pinnedParsed = pinnedRead.kind === "value" ? pinnedRead.value : [];
  const headers = headersRead.value;
  if (!isRecord(headers) || !Array.isArray(headers.allComposers)) return undefined;
  return {
    pinnedIds: Array.isArray(pinnedParsed)
      ? pinnedParsed.filter((value): value is string => typeof value === "string" && value.length <= 128)
      : [],
    headers,
  };
}

export async function writeCursorSidebarMutation(
  state: { pinnedIds: string[]; headers: unknown },
  nativeThreadId: string,
  change: { pinned?: boolean; archived?: boolean },
  options: {
    pinnedStoragePath: string;
    globalStoragePath: string;
    sqlitePath?: string;
    ownerUid?: number;
  },
): Promise<{ ok: boolean; code: string; pinnedIds: string[]; headers: unknown }> {
  const next = applySidebarMutation(state, nativeThreadId, change);
  if (!next) {
    return { ok: false, code: "cursor_sidebar_composer_missing", pinnedIds: state.pinnedIds, headers: state.headers };
  }
  const sqlite = { sqlitePath: options.sqlitePath, ownerUid: options.ownerUid };
  if (change.pinned !== undefined || change.archived === true) {
    const pinnedOk = await writeSqliteText(
      options.pinnedStoragePath,
      "cursor/pinnedComposers",
      JSON.stringify(next.pinnedIds),
      sqlite,
    );
    if (!pinnedOk) {
      return { ok: false, code: "cursor_sidebar_pin_write_failed", pinnedIds: state.pinnedIds, headers: state.headers };
    }
  }
  if (change.archived !== undefined || change.pinned === true) {
    const headersOk = await writeSqliteText(
      options.globalStoragePath,
      "composer.composerHeaders",
      JSON.stringify(next.headers),
      sqlite,
    );
    if (!headersOk) {
      return { ok: false, code: "cursor_sidebar_archive_write_failed", pinnedIds: state.pinnedIds, headers: state.headers };
    }
  }
  return { ok: true, code: "ok", pinnedIds: next.pinnedIds, headers: next.headers };
}

type CursorSqliteTextRead =
  | { kind: "value"; value: string }
  | { kind: "missing" }
  | { kind: "unavailable"; reason: CursorSidebarUnavailableReason };

/** The Cursor Desktop app's own login on this Mac, read-only: its account
 * email and current access token. Undefined when Cursor is not installed,
 * signed out, or its storage cannot be read safely. */
export async function readCursorDesktopLogin(
  options: { globalStoragePath?: string; sqlitePath?: string; ownerUid?: number } = {},
): Promise<{ email: string; accessToken: string } | undefined> {
  if (!options.globalStoragePath && process.platform !== "darwin") return undefined;
  const storage =
    options.globalStoragePath ??
    path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  const sqlite = { sqlitePath: options.sqlitePath, ownerUid: options.ownerUid };
  const [token, email] = await Promise.all([
    readSqliteText(storage, "cursorAuth/accessToken", sqlite),
    readSqliteText(storage, "cursorAuth/cachedEmail", sqlite),
  ]);
  if (token.kind !== "value" || email.kind !== "value") return undefined;
  const accessToken = token.value.trim();
  const account = email.value.trim();
  if (!account || !accessToken || accessToken.length > 8192 || /\s/.test(accessToken)) return undefined;
  return { email: account, accessToken };
}

async function readSqliteText(
  storagePath: string,
  key: string,
  options: { sqlitePath?: string; ownerUid?: number } = {},
): Promise<CursorSqliteTextRead> {
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const before = await ownedRegularFile(storagePath, ownerUid);
  if (!before) return { kind: "unavailable", reason: "storage_unavailable" };
  const query = `SELECT 'nexting-present:' || CAST(value AS TEXT) FROM ItemTable WHERE key = '${key.replace(/'/g, "''")}';`;
  try {
    // Cursor checkpoints/writes while we observe. Wait briefly for its lock,
    // within the subprocess deadline, without changing the user's database.
    const { stdout } = await execFileAsync(
      options.sqlitePath ?? "/usr/bin/sqlite3",
      ["-readonly", "-cmd", ".timeout 1000", "-separator", "\t", storagePath, query],
      { timeout: 2_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
    );
    const after = await fsp.lstat(storagePath);
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      before.dev !== after.dev ||
      before.ino !== after.ino
    ) {
      return { kind: "unavailable", reason: "storage_changed" };
    }
    const text = stdout.replace(/\r?\n$/, "");
    return text.startsWith("nexting-present:")
      ? { kind: "value", value: text.slice("nexting-present:".length) }
      : { kind: "missing" };
  } catch {
    return { kind: "unavailable", reason: "query_failed" };
  }
}

type CursorJsonRead =
  | { kind: "value"; value: unknown }
  | { kind: "missing" }
  | { kind: "unavailable"; reason: CursorSidebarUnavailableReason };

function parseJson(value: CursorSqliteTextRead): CursorJsonRead {
  if (value.kind !== "value") return value;
  try {
    return { kind: "value", value: JSON.parse(value.value) };
  } catch {
    return { kind: "unavailable", reason: "native_payload_invalid" };
  }
}

function composerHeadersTableGateEnabled(value: CursorJsonRead): boolean {
  return value.kind === "value" && (value.value === true || value.value === "true");
}

async function readComposerHeadersTable(
  storagePath: string,
  options: { sqlitePath?: string; ownerUid?: number } = {},
): Promise<CursorJsonRead> {
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const before = await ownedRegularFile(storagePath, ownerUid);
  if (!before) return { kind: "unavailable", reason: "storage_unavailable" };
  try {
    const { stdout } = await execFileAsync(
      options.sqlitePath ?? "/usr/bin/sqlite3",
      [
        "-readonly",
        "-cmd",
        ".timeout 1000",
        "-json",
        storagePath,
        "SELECT value, isArchived, isSubagent FROM composerHeaders LIMIT 4096;",
      ],
      { timeout: 2_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
    );
    const after = await fsp.lstat(storagePath);
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      before.dev !== after.dev ||
      before.ino !== after.ino
    ) {
      return { kind: "unavailable", reason: "storage_changed" };
    }
    const trimmed = stdout.trim();
    if (!trimmed) return { kind: "value", value: { allComposers: [] } };
    const rows = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(rows)) {
      return { kind: "unavailable", reason: "native_payload_invalid" };
    }
    const allComposers: unknown[] = [];
    for (const row of rows.slice(0, 4_096)) {
      if (!isRecord(row)) continue;
      if (row.isSubagent === 1 || row.isSubagent === true) continue;
      let parsed: unknown = row.value;
      if (typeof row.value === "string") {
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
      }
      if (!isRecord(parsed) || parsed.isBestOfNSubcomposer === true) continue;
      allComposers.push(
        row.isArchived === 1 || row.isArchived === true
          ? { ...parsed, isArchived: true }
          : parsed,
      );
    }
    return { kind: "value", value: { allComposers } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("no such table")) return { kind: "missing" };
    return { kind: "unavailable", reason: "query_failed" };
  }
}

type CursorWorkspaceMetadata = {
  workspaceId: string;
  folder: string;
  repoUrls: string[];
  remotes: CursorSidebarRemote[];
};

function parseWorkspaceMetadata(value: unknown): CursorWorkspaceMetadata[] {
  if (!isRecord(value) || !Array.isArray(value.entries)) return [];
  return value.entries.slice(0, 4_096).flatMap((entry): CursorWorkspaceMetadata[] => {
    if (!isRecord(entry) || typeof entry.workspaceId !== "string") return [];
    const tracked = Array.isArray(entry.trackedGitRepos) ? entry.trackedGitRepos : [];
    const remotes = tracked.flatMap((repo): CursorSidebarRemote[] => {
      if (!isRecord(repo) || typeof repo.repoPath !== "string" || typeof repo.repoUrl !== "string" || !repo.repoUrl.trim()) return [];
      return [{ localPath: repo.repoPath, remote: repo.repoUrl }];
    });
    const worktree = isRecord(entry.worktreeInfo) ? entry.worktreeInfo : {};
    const fallback = typeof worktree.cursorManagedWorktreeRepoUrl === "string"
      ? worktree.cursorManagedWorktreeRepoUrl : undefined;
    return [{
      workspaceId: entry.workspaceId,
      folder: fileUriPath(entry.folderUri),
      remotes,
      repoUrls: remotes.length ? remotes.map((repo) => repo.remote)
        : tracked.length === 0 && fallback ? [fallback] : [],
    }];
  });
}

function metadataForComposer(
  composer: Record<string, unknown>,
  workspaces: CursorWorkspaceMetadata[],
): CursorWorkspaceMetadata | undefined {
  const location = isRecord(composer.agentLocation) ? composer.agentLocation : {};
  const temporaryWorktree = location.type === "worktree" && location.retentionPolicy !== "permanent";
  // Glass uses the source environment for temporary worktrees, but their cwd
  // stays the actual worktree. Repository identity must never change execution.
  const identifier = temporaryWorktree && isRecord(location.sourceEnvironment)
    ? location.sourceEnvironment
    : isRecord(composer.workspaceIdentifier) ? composer.workspaceIdentifier : {};
  if (temporaryWorktree && !isRecord(location.sourceEnvironment) && typeof location.sourceRepoRootPath === "string") {
    const source = workspaces.find((entry) => entry.folder === location.sourceRepoRootPath);
    if (source) return source;
  }
  return workspaces.find((entry) => entry.workspaceId === identifier.id)
    ?? workspaces.find((entry) => Boolean(entry.folder) && entry.folder === fileUriPath(identifier.uri));
}

export async function readCursorDesktopSidebarState(
  options: {
    globalStoragePath?: string;
    pinnedStoragePath?: string;
    sqlitePath?: string;
    ownerUid?: number;
  } = {},
): Promise<CursorSidebarRead> {
  const home = os.homedir();
  const globalStoragePath =
    options.globalStoragePath ??
    path.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    );
  const pinnedStoragePath =
    options.pinnedStoragePath ??
    path.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "workspaceStorage",
      "empty-window",
      "state.vscdb",
    );
  const sqlite = {
    sqlitePath: options.sqlitePath,
    ownerUid: options.ownerUid,
  };
  const [pinnedRaw, settingsRaw, remotesRaw, headersRaw, tableGateRaw, metadataRaw] = await Promise.all([
    readSqliteText(pinnedStoragePath, "cursor/pinnedComposers", sqlite),
    readSqliteText(globalStoragePath, "cursor/glassSidebarSettings", sqlite),
    readSqliteText(globalStoragePath, "repositoryTracker.paths", sqlite),
    readSqliteText(globalStoragePath, "composer.composerHeaders", sqlite),
    readSqliteText(globalStoragePath, "composer.composerHeaders.tableGateEnabled", sqlite),
    readSqliteText(globalStoragePath, "workspaceMetadata.entries", sqlite),
  ]);
  const tableGateRead = parseJson(tableGateRaw);
  // An unreadable gate is not evidence that Cursor uses the legacy catalog.
  if (tableGateRead.kind === "unavailable") {
    return { authority: "unavailable", reason: tableGateRead.reason };
  }
  const tableGate = composerHeadersTableGateEnabled(tableGateRead);
  const tableHeaders = tableGate
    ? await readComposerHeadersTable(globalStoragePath, sqlite)
    : undefined;
  if (tableHeaders?.kind === "unavailable") {
    return { authority: "unavailable", reason: tableHeaders.reason };
  }

  const reads = (
    tableGate
      ? [pinnedRaw, settingsRaw, remotesRaw]
      : [pinnedRaw, settingsRaw, remotesRaw, headersRaw]
  ).map(parseJson);
  const unavailable = reads.find((read) => read.kind === "unavailable");
  if (unavailable?.kind === "unavailable") {
    return { authority: "unavailable", reason: unavailable.reason };
  }
  const missingNativeKey = reads.some((read) => read.kind === "missing") ||
    (tableGate && tableHeaders?.kind === "missing");
  const pinnedRead = reads[0];
  const settingsRead = reads[1];
  const remotesRead = reads[2];
  const headersRead = tableGate
    ? tableHeaders?.kind === "value"
      ? tableHeaders
      : { kind: "missing" as const }
    : reads[3];
  const pinnedParsed = pinnedRead?.kind === "value" ? pinnedRead.value : [];
  if (!Array.isArray(pinnedParsed)) {
    return { authority: "unavailable", reason: "native_payload_invalid" };
  }
  const pinnedIds = pinnedParsed.filter(
    (value): value is string => typeof value === "string" && value.length <= 128,
  );

  const settings = settingsRead?.kind === "value" ? settingsRead.value : {};
  if (!isRecord(settings)) {
    return { authority: "unavailable", reason: "native_payload_invalid" };
  }
  const sectionOrder =
    isRecord(settings) && isRecord(settings.sectionOrderByGroupBy)
      ? Array.isArray(settings.sectionOrderByGroupBy.repository)
        ? settings.sectionOrderByGroupBy.repository.filter(
            (value): value is string => typeof value === "string" && value.length <= 512,
          )
        : []
      : [];

  const remotesParsed = remotesRead?.kind === "value" ? remotesRead.value : {};
  if (!isRecord(remotesParsed)) {
    return { authority: "unavailable", reason: "native_payload_invalid" };
  }
  const remotes: CursorSidebarRemote[] = [];
  if (isRecord(remotesParsed)) {
    for (const [remote, value] of Object.entries(remotesParsed).slice(0, 2_048)) {
      if (!isRecord(value)) continue;
      const localPath = fileUriPath(value.localPath);
      if (!remote || !localPath.startsWith("/")) continue;
      remotes.push({ remote, localPath });
    }
  }

  const headers = headersRead?.kind === "value"
    ? headersRead.value
    : { allComposers: [] };
  if (!isRecord(headers) || !Array.isArray(headers.allComposers)) {
    return { authority: "unavailable", reason: "native_payload_invalid" };
  }
  const metadataRead = parseJson(metadataRaw);
  if (metadataRead.kind === "unavailable") return { authority: "unavailable", reason: metadataRead.reason };
  const metadata = metadataRead.kind === "value" ? metadataRead.value : undefined;
  if (metadata !== undefined && (!isRecord(metadata) || !Array.isArray(metadata.entries))) {
    return { authority: "unavailable", reason: "native_payload_invalid" };
  }
  const workspaces = parseWorkspaceMetadata(metadata);
  // Current workspace metadata supersedes historical repositoryTracker aliases.
  const currentRemotes = workspaces.flatMap((entry) => entry.remotes);
  const currentPaths = new Set(currentRemotes.map((remote) => remote.localPath));
  const resolvedRemotes = [...currentRemotes, ...remotes.filter((remote) => !currentPaths.has(remote.localPath))];
  const composers: Record<string, CursorComposerSidebarMeta> = {};
  const allComposers = isRecord(headers) && Array.isArray(headers.allComposers)
    ? headers.allComposers
    : [];
  const gitByFolder = new Map<string, { inherit: boolean; remotes: string[] }>();
  const gitForFolder = (folder: string): { inherit: boolean; remotes: string[] } => {
    const cached = gitByFolder.get(folder);
    if (cached) return cached;
    const inspected = inspectGitFolder(folder);
    gitByFolder.set(folder, inspected);
    return inspected;
  };
  for (const composer of allComposers.slice(0, 4_096)) {
    if (!isRecord(composer) || typeof composer.composerId !== "string") continue;
    if (composer.isSubagent === true || composer.isBestOfNSubcomposer === true) continue;
    const id = normalizeCursorThreadId(composer.composerId);
    const identifier = isRecord(composer.workspaceIdentifier) ? composer.workspaceIdentifier : {};
    const workspace = fileUriPath(identifier.uri);
    const nativeMetadata = metadataForComposer(composer, workspaces);
    const workspaceId = nativeMetadata?.workspaceId ?? (typeof identifier.id === "string" ? identifier.id.slice(0, 128) : "");
    const tracked = Array.isArray(composer.trackedGitRepos)
      ? composer.trackedGitRepos
      : [];
    const repoPath = tracked
      .map((entry) => (isRecord(entry) && typeof entry.repoPath === "string" ? entry.repoPath : ""))
      .find((value) => value.startsWith("/"));
    const cwd = repoPath || workspace || nativeMetadata?.folder || "";
    if (!id) continue;
    const lastUpdatedAt =
      typeof composer.lastUpdatedAt === "number" && Number.isFinite(composer.lastUpdatedAt)
        ? composer.lastUpdatedAt
        : typeof composer.createdAt === "number" && Number.isFinite(composer.createdAt)
          ? composer.createdAt
          : undefined;
    const folder = nativeMetadata?.folder || cwd;
    const git = gitForFolder(folder);
    let repoUrls = nativeMetadata ? nativeMetadata.repoUrls : undefined;
    if (git.inherit && git.remotes.length > 0) {
      const assigned = assignGlassSidebarRepository({
        folder: folder.split("/").filter(Boolean).pop() ?? "workspace",
        workspaceId,
        trackedUrls: nativeMetadata?.repoUrls ?? [],
        gitRemotes: git.remotes,
        inheritGitRemotes: true,
        sectionOrder,
      });
      repoUrls = assigned.id.startsWith("repo:")
        ? uniqueRemoteUrls(assigned.id.slice("repo:".length).split("|"))
        : [];
    }
    const name =
      typeof composer.name === "string"
        ? composer.name.trim().slice(0, 160)
        : typeof composer.title === "string"
          ? composer.title.trim().slice(0, 160)
          : "";
    composers[id] = {
      tracked: tracked.length > 0 || (nativeMetadata?.remotes.length ?? 0) > 0 || (repoUrls?.length ?? 0) > 0,
      ...(repoUrls !== undefined ? { repoUrls } : {}),
      archived: composer.isArchived === true,
      draft: composer.isDraft === true,
      ...(name ? { name } : {}),
      ...(cwd ? { cwd } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    };
  }

  const state = { pinnedIds, sectionOrder, remotes: resolvedRemotes, composers };
  return missingNativeKey
    ? { authority: "cached", state, reason: "native_key_absent" }
    : {
        authority: "verified",
        state,
        fingerprint: cursorSidebarListFingerprint(state),
      };
}

export function cursorSidebarListFingerprint(state: CursorSidebarState): string {
  const composers = Object.entries(state.composers)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, meta]) => [
      id,
      meta.lastUpdatedAt ?? 0,
      meta.archived === true,
      meta.cwd ?? "",
      meta.workspaceId ?? "",
      meta.tracked === true,
      meta.repoUrls ?? null,
    ]);
  const canonical = JSON.stringify({
    pinnedIds: state.pinnedIds,
    sectionOrder: state.sectionOrder,
    remotes: [...state.remotes]
      .map((remote) => [remote.remote, remote.localPath] as const)
      .sort((left, right) => left[0].localeCompare(right[0])),
    composers,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function emptyCursorSidebarState(): CursorSidebarState {
  return {
    pinnedIds: [],
    sectionOrder: [],
    remotes: [],
    composers: {},
  };
}

// Readers (paper follow) touch shm. Catalog only needs writer files.
const SIDEBAR_WATCH_BASENAMES = new Set([
  "state.vscdb",
  "state.vscdb-wal",
]);

export function isCursorSidebarWatchFile(filename: string | null | undefined): boolean {
  if (!filename) return true;
  return SIDEBAR_WATCH_BASENAMES.has(path.basename(filename));
}

export type CursorSidebarWatchClose = () => void;

export function watchCursorDesktopSidebarState(
  onChange: () => void,
  options: {
    globalStoragePath?: string;
    pinnedStoragePath?: string;
    debounceMs?: number;
    watch?: (directory: string, listener: (filename: string | null) => void) => { close: () => void };
  } = {},
): CursorSidebarWatchClose {
  const home = os.homedir();
  const globalStoragePath =
    options.globalStoragePath ??
    path.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    );
  const pinnedStoragePath =
    options.pinnedStoragePath ??
    path.join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "workspaceStorage",
      "empty-window",
      "state.vscdb",
    );
  const debounceMs = Math.max(0, options.debounceMs ?? 400);
  const watch =
    options.watch ??
    ((directory, listener) => fs.watch(directory, (_event, filename) => {
      listener(typeof filename === "string" ? filename : null);
    }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, debounceMs);
  };
  const watchers: Array<{ close: () => void }> = [];
  for (const directory of [
    ...new Set([path.dirname(globalStoragePath), path.dirname(pinnedStoragePath)]),
  ]) {
    try {
      watchers.push(
        watch(directory, (filename) => {
          if (isCursorSidebarWatchFile(filename)) schedule();
        }),
      );
    } catch {
      /* directory may not exist yet */
    }
  }
  return () => {
    if (timer) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
