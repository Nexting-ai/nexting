import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Proc, SessionInfo, DirEntry, DirListing } from "./types.js";
import {
  applyExactLiveIds,
  computeProjectStatuses,
  encodeProjectDir,
  isSessionFile,
  rootClaudePids,
  sessionIdFromCommand,
} from "./discovery.js";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import {
  summarize,
  combineSummaries,
  parseTranscript,
  userTitleFromLine,
} from "./transcript.js";
import {
  defaultCCSubagentRegistry,
  type CCSubagentRegistry,
} from "./cc-subagent-registry.js";
import type { TranscriptEntry } from "./types.js";

const exec = promisify(execFile);

const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 128 * 1024;

// ---- pure parsers (unit-tested) ----

export function parsePsOutput(raw: string): Proc[] {
  const procs: Proc[] = [];
  const lines = raw.split("\n");
  for (const line of lines.slice(1)) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/);
    if (!m) continue;
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return procs;
}

export function parseLsofCwd(raw: string): string | null {
  for (const line of raw.split("\n")) {
    if (line.startsWith("n")) return line.slice(1);
  }
  return null;
}

/** Split a tail byte-window into whole JSONL lines, dropping the partial first line. */
export function linesFromTail(buf: string, cleanStart = false): string[] {
  const parts = buf.split("\n");
  if (!cleanStart) parts.shift(); // first line is partial
  return parts.filter((l) => l.trim().length > 0);
}

/** Filter raw dirents to visible subdirectories, sorted, with absolute paths. */
export function dirEntriesFrom(
  dirents: import("node:fs").Dirent[],
  basePath: string,
): DirEntry[] {
  return dirents
    .filter((d) => d.isDirectory())
    .filter((d) => !d.name.startsWith("."))
    .map((d) => ({ name: d.name, path: path.join(basePath, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- IO glue (verified by integration run) ----

export function projectsDir(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

/** List one directory level for the folder browser. Empty/missing input → home. */
export async function listDir(inputPath?: string): Promise<DirListing> {
  const target =
    inputPath && inputPath.trim().length > 0 ? inputPath : os.homedir();
  try {
    const dirents = await fsp.readdir(target, { withFileTypes: true });
    return {
      path: target,
      parent: path.dirname(target),
      entries: dirEntriesFrom(dirents, target),
    };
  } catch (e) {
    return {
      path: target,
      parent: path.dirname(target),
      entries: [],
      error: (e as NodeJS.ErrnoException).code ?? "read_failed",
    };
  }
}

async function listProcs(): Promise<Proc[]> {
  try {
    const { stdout } = await exec("ps", ["-axww", "-o", "pid,ppid,command"], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return parsePsOutput(stdout);
  } catch {
    return [];
  }
}

async function pidCwd(pid: number): Promise<string | null> {
  try {
    const { stdout } = await exec("lsof", [
      "-a",
      "-p",
      String(pid),
      "-d",
      "cwd",
      "-Fn",
    ]);
    return parseLsofCwd(stdout);
  } catch {
    return null;
  }
}

/** Split live (root) Claude CLI procs into exact session-id claims and
 * heuristic procs. Procs started with `--session-id` (every wrapper-run
 * session) bind pid↔session exactly; only bare procs without it fall back to
 * the per-cwd mtime heuristic — and they're kept OUT of each other's counts
 * so an exact proc can't double-mark a neighbour jsonl as running. */
async function liveClaudeProcs(): Promise<{
  exactIds: Set<string>;
  byCwd: Map<string, number[]>;
}> {
  const roots = rootClaudePids(await listProcs());
  const livePidSet = new Set(roots.map((p) => p.pid));
  const fromFiles = loadLiveHarnessSessions(defaultHarnessSessionsDir(), (pid) =>
    livePidSet.has(pid),
  );
  const pidsClaimedByFile = new Set(fromFiles.map((rec) => rec.pid));
  const exactIds = new Set(fromFiles.map((rec) => rec.sessionId));
  const heuristic: Proc[] = [];
  for (const p of roots) {
    const id = sessionIdFromCommand(p.command);
    if (id) exactIds.add(id);
    else if (!pidsClaimedByFile.has(p.pid)) heuristic.push(p);
  }
  const byCwd = new Map<string, number[]>();
  await Promise.all(
    heuristic.map(async (p) => {
      const cwd = await pidCwd(p.pid);
      if (!cwd) return;
      const arr = byCwd.get(cwd) ?? [];
      arr.push(p.pid);
      byCwd.set(cwd, arr);
    }),
  );
  return { exactIds, byCwd };
}

async function readHeadTail(
  file: string,
  headBytes = HEAD_BYTES,
  tailBytes = TAIL_BYTES,
): Promise<{ head: string; tail: string; clean: boolean; size: number }> {
  const fh = await fsp.open(file, "r");
  try {
    const { size } = await fh.stat();
    const headLen = Math.min(headBytes, size);
    const headBuf = Buffer.alloc(headLen);
    await fh.read(headBuf, 0, headLen, 0);

    let tail = "";
    let clean = true;
    if (size > headBytes) {
      const tailLen = Math.min(tailBytes, size);
      const start = size - tailLen;
      clean = start === 0;
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, start);
      tail = tailBuf.toString("utf8");
    }
    return { head: headBuf.toString("utf8"), tail, clean, size };
  } finally {
    await fh.close();
  }
}

type OpeningTitle = { title: string; source: "command" | "user-text" };

/** Bytes scanned for an opening turn the head window missed. A pasted
 * screenshot is a few hundred KB per image; this bounds a pathological file. */
const OPENING_TITLE_SCAN_BYTES = 32 * 1024 * 1024;
const OPENING_TITLE_CACHE_CAP = 4096;
/** file → opening title (immutable once written) or the size a miss saw. */
const openingTitleCache = new Map<string, OpeningTitle | { missAtSize: number }>();

/** Stream lines until the first real user turn. Claude Code now writes
 * ~12 KB of metadata before it, so an opening message carrying a screenshot
 * ends past HEAD_BYTES and the head window has no title at all. */
export async function findOpeningUserTitle(
  file: string,
  size: number,
  maxBytes = OPENING_TITLE_SCAN_BYTES,
): Promise<OpeningTitle | null> {
  const cached = openingTitleCache.get(file);
  if (cached && "title" in cached) return cached;
  if (cached && cached.missAtSize === size) return null;

  let found: OpeningTitle | null = null;
  let complete = false;
  const stream = fs.createReadStream(file, { end: Math.min(size, maxBytes) - 1 });
  try {
    let pending: Buffer[] = [];
    let consumed = 0;
    outer: for await (const raw of stream) {
      let chunk = raw as Buffer;
      consumed += chunk.length;
      let nl = chunk.indexOf(0x0a);
      while (nl !== -1) {
        pending.push(chunk.subarray(0, nl));
        const line = Buffer.concat(pending).toString("utf8");
        pending = [];
        if (line.includes('"user"') || line.includes("queued_command")) {
          found = userTitleFromLine(line);
          if (found) break outer;
        }
        chunk = chunk.subarray(nl + 1);
        nl = chunk.indexOf(0x0a);
      }
      if (chunk.length) pending.push(chunk);
    }
    complete = !found && consumed >= Math.min(size, maxBytes);
  } finally {
    stream.destroy();
  }

  if (found) openingTitleCache.set(file, found);
  else if (complete) openingTitleCache.set(file, { missAtSize: size });
  while (openingTitleCache.size > OPENING_TITLE_CACHE_CAP) {
    const oldest = openingTitleCache.keys().next().value;
    if (oldest === undefined) break;
    openingTitleCache.delete(oldest);
  }
  return found;
}

/** Read a session file's lightweight summary fields without loading the whole file. */
export async function summarizeFile(
  file: string,
): Promise<ReturnType<typeof summarize>> {
  const { head, tail, clean, size } = await readHeadTail(file);
  const headLines = head.split("\n").filter((l) => l.trim());
  // Drop the last head line if it may be partial (file bigger than head window).
  if (tail) headLines.pop();
  const tailLines = tail ? linesFromTail(tail, clean) : [];
  let headSum = summarize(headLines);
  if (headSum.title === null && tail) {
    // The opening turn outgrew the head window. Without this the tail's first
    // user row named the session — tool output that changed on every scan.
    const opening = await findOpeningUserTitle(file, size).catch(() => null);
    if (opening) {
      headSum = { ...headSum, title: opening.title, titleSource: opening.source };
    }
  }
  const tailSum = tailLines.length ? summarize(tailLines) : headSum;
  return combineSummaries(headSum, tailSum);
}

// ---- Codex session scanner ----

/** Codex app-server `clientInfo.name` for every connection this bridge opens.
 * Codex records it as the rollout originator. It must differ from the official
 * Nexting bridge's name so neither product claims the other's threads. */
export const CODEX_CLIENT_NAME = "nexting-agent-control-codex";

/** Map a rollout session_meta.payload.originator to the wire `origin` field.
 * Unknown originators (including other products' bridges) map to null
 * (NOT undefined — "we looked, can't tell"). */
export function mapOriginator(
  raw: unknown,
): import("./types.js").SessionOrigin | null {
  switch (raw) {
    case "Codex Desktop":
      return "desktop";
    case CODEX_CLIENT_NAME:
      return "bridge";
    case "codex_cli_rs":
      return "cli";
    case "codex_vscode":
      return "vscode";
    default:
      return null;
  }
}

/**
 * Codex Desktop keeps spawned subagents inside the parent conversation.
 * The phone picker must mirror that catalog and never list those jsonl files
 * as independent sessions.
 */
export function isCodexDesktopSidebarThread(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return true;
  const record = payload as Record<string, unknown>;
  const parent =
    typeof record.parent_thread_id === "string"
      ? record.parent_thread_id.trim()
      : "";
  if (parent.length > 0) return false;
  const source = record.source;
  return !(
    source !== null &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    "subagent" in source
  );
}

/**
 * Parse the first line of a Codex rollout JSONL file into a SessionInfo.
 * Returns null if the line isn't a valid session_meta record.
 */
export function parseCodexMeta(
  firstLine: string,
  _fallbackId: string,
  mtimeIso: string,
): SessionInfo | null {
  try {
    const obj = JSON.parse(firstLine);
    if (obj?.type !== "session_meta") return null;
    const payload = obj?.payload;
    if (!payload?.id) return null;
    if (!isCodexDesktopSidebarThread(payload)) return null;
    return {
      sessionId: payload.id,
      origin: mapOriginator(payload.originator),
      projectPath: encodeProjectDir(payload.cwd ?? ""),
      cwd: payload.cwd ?? "",
      status: "idle",
      source: "codex",
      title: null,
      nameSource: null,
      summary: null,
      lastActiveAt: mtimeIso,
      firstMessageAt: payload.timestamp ?? null,
      lastAgentMessageAt: null,
      recentMessages: [],
      totalMessages: 0,
      controllable: false,
    };
  } catch {
    return null;
  }
}

const CODEX_HEAD_BYTES = 64 * 1024;
const CODEX_MAX_SESSIONS = 50;

/** Recursively collect all *.jsonl files under a directory. */
async function collectJsonlFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const dirents = await fsp.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        const sub = await collectJsonlFiles(full);
        results.push(...sub);
      } else if (d.isFile() && d.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  } catch {
    /* unreadable dir — skip */
  }
  return results;
}

/** Read just the first line of a file efficiently (up to CODEX_HEAD_BYTES).
 * Exported for codex-thread-source's per-(path,mtime) originator cache. */
export async function readFirstLine(filePath: string): Promise<string> {
  const fh = await fsp.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    const readLen = Math.min(CODEX_HEAD_BYTES, size);
    const buf = Buffer.alloc(readLen);
    await fh.read(buf, 0, readLen, 0);
    const text = buf.toString("utf8");
    const nl = text.indexOf("\n");
    return nl === -1 ? text : text.slice(0, nl);
  } finally {
    await fh.close();
  }
}

export type CodexDiscoveryOptions = {
  /** Keep pinned threads even when they are older than the recent-session cap. */
  includeSessionIds?: ReadonlySet<string>;
  /** Keep every session in a pinned project folder (including descendants). */
  includeCwds?: ReadonlySet<string>;
  /** Real-home override for embedded runtimes and filesystem tests. */
  home?: string;
};

const CODEX_ROLLOUT_ID_RE =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_FIRST_LINE_CACHE_LIMIT = 10_000;
const codexFirstLineCache = new Map<
  string,
  { mtime: number; firstLine: string }
>();

function rolloutSessionId(file: string): string | null {
  return (
    path.basename(file).match(CODEX_ROLLOUT_ID_RE)?.[1].toLowerCase() ?? null
  );
}

/**
 * Discover Codex sessions from ~/.codex/sessions/ and archived_sessions/.
 * Files are nested as YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl.
 * Returns at most 50 recent sessions per active/archive root, plus explicitly
 * requested pinned threads and sessions under pinned project roots. Active
 * rows always precede archived rows in the resulting sidebar snapshot.
 */
export async function discoverCodexSessions(
  options: CodexDiscoveryOptions = {},
): Promise<SessionInfo[]> {
  const home = options.home ?? os.homedir();
  const roots = [
    { path: path.join(home, ".codex", "sessions"), archived: false },
    {
      path: path.join(home, ".codex", "archived_sessions"),
      archived: true,
    },
  ] as const;
  type Candidate = {
    file: string;
    mtime: number;
    mtimeIso: string;
    archived: boolean;
  };
  const firstLineFor = async (entry: Candidate): Promise<string> => {
    const cached = codexFirstLineCache.get(entry.file);
    if (cached?.mtime === entry.mtime) return cached.firstLine;
    const firstLine = await readFirstLine(entry.file);
    codexFirstLineCache.delete(entry.file);
    codexFirstLineCache.set(entry.file, { mtime: entry.mtime, firstLine });
    while (codexFirstLineCache.size > CODEX_FIRST_LINE_CACHE_LIMIT) {
      const oldest = codexFirstLineCache.keys().next().value;
      if (typeof oldest !== "string") break;
      codexFirstLineCache.delete(oldest);
    }
    return firstLine;
  };
  const candidatesByRoot = await Promise.all(
    roots.map(async (root): Promise<Candidate[]> => {
      const files = await collectJsonlFiles(root.path);
      const candidates: Candidate[] = [];
      const STAT_CONCURRENCY = 32;
      for (let offset = 0; offset < files.length; offset += STAT_CONCURRENCY) {
        const batch = await Promise.all(
          files.slice(offset, offset + STAT_CONCURRENCY).map(async (file) => {
            try {
              const st = await fsp.stat(file);
              return {
                file,
                mtime: st.mtimeMs,
                mtimeIso: st.mtime.toISOString(),
                archived: root.archived,
              };
            } catch {
              return null;
            }
          }),
        );
        candidates.push(
          ...batch.filter((entry): entry is Candidate => entry !== null),
        );
      }
      return candidates.sort((a, b) => b.mtime - a.mtime);
    }),
  );

  const includeSessionIds = new Set(
    [...(options.includeSessionIds ?? [])].map((id) => id.toLowerCase()),
  );
  const includeRoots = [...(options.includeCwds ?? [])]
    .map((cwd) => path.resolve(cwd.trim()))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const isIncludedCwd = (cwd: string): boolean => {
    const normalized = path.resolve(cwd.trim() || path.sep);
    return includeRoots.some((root) => {
      const descendantPrefix = root.endsWith(path.sep)
        ? root
        : `${root}${path.sep}`;
      return normalized === root || normalized.startsWith(descendantPrefix);
    });
  };

  const selectedByRoot: Candidate[][] = candidatesByRoot.map((candidates) =>
    candidates.slice(0, CODEX_MAX_SESSIONS),
  );
  const selectedFiles = new Set(
    selectedByRoot.flatMap((candidates) => candidates.map(({ file }) => file)),
  );
  const firstLines = new Map<string, string>();
  const oldCandidatesByRoot = candidatesByRoot.map((candidates) =>
    candidates.slice(CODEX_MAX_SESSIONS),
  );
  const oldCandidates = oldCandidatesByRoot.flat();

  // IDs are encoded in filenames and cost no file opens. Project membership
  // requires the first metadata line, so inspect it with bounded concurrency
  // rather than Promise.all over an unbounded archive.
  for (const entry of oldCandidates) {
    if (includeSessionIds.has(rolloutSessionId(entry.file) ?? "")) {
      selectedByRoot[entry.archived ? 1 : 0]!.push(entry);
      selectedFiles.add(entry.file);
    }
  }
  const PROJECT_INSPECTION_CONCURRENCY = 8;
  const inspect: Candidate[] = [];
  if (includeRoots.length) {
    const eligibleByRoot = oldCandidatesByRoot.map((candidates) =>
      candidates.filter((entry) => !selectedFiles.has(entry.file)),
    );
    // Interleave active and archived roots so neither can starve the other, but
    // inspect every candidate: pinned-project completeness is part of the
    // degraded-sidebar contract. `firstLineFor` makes repeated sweeps incremental.
    for (let index = 0; ; index += 1) {
      let added = false;
      for (const candidates of eligibleByRoot) {
        const entry = candidates[index];
        if (!entry) continue;
        inspect.push(entry);
        added = true;
      }
      if (!added) break;
    }
  }
  for (
    let offset = 0;
    offset < inspect.length;
    offset += PROJECT_INSPECTION_CONCURRENCY
  ) {
    const matches = await Promise.all(
      inspect
        .slice(offset, offset + PROJECT_INSPECTION_CONCURRENCY)
        .map(async (entry) => {
          try {
            const firstLine = await firstLineFor(entry);
            const info = parseCodexMeta(firstLine, "", entry.mtimeIso);
            if (!info || !isIncludedCwd(info.cwd)) return null;
            firstLines.set(entry.file, firstLine);
            return entry;
          } catch {
            return null;
          }
        }),
    );
    for (const entry of matches) {
      if (!entry || selectedFiles.has(entry.file)) continue;
      selectedByRoot[entry.archived ? 1 : 0]!.push(entry);
      selectedFiles.add(entry.file);
    }
  }

  // Preserve official sidebar section semantics even if an archived file has a
  // newer mtime: all active rows precede all archived rows.
  const selected = [...selectedByRoot[0]!, ...selectedByRoot[1]!];
  const sessions: SessionInfo[] = [];
  const SESSION_ENRICHMENT_CONCURRENCY = 8;
  for (
    let offset = 0;
    offset < selected.length;
    offset += SESSION_ENRICHMENT_CONCURRENCY
  ) {
    const batch = await Promise.all(
      selected
        .slice(offset, offset + SESSION_ENRICHMENT_CONCURRENCY)
        .map(async (entry) => {
          const { file, mtimeIso, archived } = entry;
          try {
            const firstLine =
              firstLines.get(file) ?? (await firstLineFor(entry));
            // Extract uuid from filename as fallback id (rollout-<ts>-<uuid>.jsonl)
            const basename = path.basename(file, ".jsonl");
            const parts = basename.split("-");
            const fallbackId =
              parts.length >= 3 ? parts.slice(2).join("-") : basename;
            const info = parseCodexMeta(firstLine, fallbackId, mtimeIso);
            if (!info) return null;
            info.archived = archived;
            return info;
          } catch {
            return null;
          }
        }),
    );
    sessions.push(
      ...batch.filter((info): info is SessionInfo => info !== null),
    );
  }

  return sessions;
}

export type CCSessionDescriptor = SessionInfo & {
  parentHandle?: string;
  subagentLaneAvailable: boolean;
};

export type ClaudeDiscoveryOptions = {
  onProcessSample?: (observedAt: number) => void;
  subagentRegistry?: CCSubagentRegistry;
};

/** Full discovery pipeline: scan projects + processes, assign status, enrich with summaries. */
export async function discoverSessions(
  dir = projectsDir(),
  options: ClaudeDiscoveryOptions = {},
): Promise<CCSessionDescriptor[]> {
  let subagentRegistry: CCSubagentRegistry | null = options.subagentRegistry ?? null;
  if (!subagentRegistry) {
    try {
      subagentRegistry = defaultCCSubagentRegistry();
    } catch {
      // Registry corruption or local read/permission errors must not hide legacy
      // sessions. Without a durable registry, no descriptor may claim the lane.
      subagentRegistry = null;
    }
  }
  options.onProcessSample?.(Date.now());
  const { exactIds, byCwd: live } = await liveClaudeProcs();
  let projectDirs: string[] = [];
  try {
    projectDirs = await fsp.readdir(dir);
  } catch {
    return [];
  }

  // Reverse-map encoded project dir -> real cwd via the live process map.
  const encodedToCwd = new Map<string, string>();
  for (const cwd of live.keys()) encodedToCwd.set(encodeProjectDir(cwd), cwd);

  const all: CCSessionDescriptor[] = [];
  const parentRegistrations: Promise<void>[] = [];
  for (const proj of projectDirs) {
    const projPath = path.join(dir, proj);
    let files: string[] = [];
    try {
      files = (await fsp.readdir(projPath)).filter(isSessionFile);
    } catch {
      continue;
    }
    if (files.length === 0) continue;

    const jsonls = await Promise.all(
      files.map(async (f) => {
        const st = await fsp.stat(path.join(projPath, f));
        return {
          sessionId: f.replace(/\.jsonl$/, ""),
          mtime: st.mtimeMs,
          file: path.join(projPath, f),
        };
      }),
    );

    const cwd =
      encodedToCwd.get(proj) ?? "/" + proj.replace(/^-/, "").replace(/-/g, "/");
    const livePids = live.get(cwd) ?? [];
    const observedJsonls = [...jsonls].sort((a, b) => b.mtime - a.mtime);

    const sessions: CCSessionDescriptor[] = computeProjectStatuses({
      cwd,
      projectPath: proj,
      jsonls: observedJsonls.map((jsonl) => ({
        sessionId: jsonl.sessionId,
        mtime: jsonl.mtime,
      })),
      livePids,
    }).map((session) => ({ ...session, subagentLaneAvailable: false }));

    // Status computation preserves the sorted observed-file order. Pair each
    // real descriptor with that exact path instead of reconstructing by ID.
    for (let index = 0; index < observedJsonls.length; index += 1) {
      const session = sessions[index];
      const jsonl = observedJsonls[index];
      if (!session || !jsonl) continue;
      if (subagentRegistry) {
        // Registrations stage synchronously and share coalesced durable
        // writes; the handle is attached only once it survives a crash.
        parentRegistrations.push(
          subagentRegistry.registerParent({
            parentSessionId: jsonl.sessionId,
            parentPath: jsonl.file,
            allowedProjectRoot: dir,
            projectBucket: proj,
            observedCwd: cwd,
          }).then(
            (binding) => {
              session.parentHandle = binding.parentHandle;
              session.subagentLaneAvailable = true;
            },
            () => {
              // Legacy listing remains visible, but this exact descriptor
              // cannot claim the lane without a durable parent handle.
              session.subagentLaneAvailable = false;
            },
          ),
        );
      }
      try {
        const sum = await summarizeFile(jsonl.file);
        session.title = sum.title;
        session.nameSource = sum.titleSource;
        session.titleRevision = sum.titleRevision;
        session.titleUpdatedAt = sum.titleUpdatedAt;
        session.summary = sum.summary;
        session.firstMessageAt = sum.firstMessageAt;
        session.lastAgentMessageAt = sum.lastAgentMessageAt;
        session.recentMessages = sum.recentMessages;
        if (sum.cwd) session.cwd = sum.cwd; // authoritative cwd from file content
        // List and content are separate: never full-count every jsonl here.
        // The windowed head+tail approximation is enough for the row; click
        // uses readCcTranscriptWindow on that one file.
        session.totalMessages = sum.totalMessages;
      } catch {
        /* unreadable file — keep skeleton */
      }
    }
    all.push(...sessions);
  }
  await Promise.all(parentRegistrations);

  all.sort((a, b) =>
    (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""),
  );
  // Exact --session-id claims beat the heuristic: any session a live proc
  // explicitly named is running, wherever its jsonl sorted.
  const statusOnly = applyExactLiveIds(all, exactIds);
  return all.map((session, index) => ({
    ...session,
    status: statusOnly[index]?.status ?? session.status,
  }));
}

export type SessionFileLookupErrorCode = "ambiguous_session";

export class SessionFileLookupError extends Error {
  constructor(readonly code: SessionFileLookupErrorCode) {
    super(code);
    this.name = "SessionFileLookupError";
  }
}

const LEGACY_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LEGACY_PROJECT_BUCKET_RE = /^[A-Za-z0-9._-]{1,255}$/;

function legacyPathIsInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

type SessionFileIndex = Map<string, string | Error>;

function indexCandidate(index: SessionFileIndex, id: string, file: string) {
  index.set(id, index.has(id) ? new SessionFileLookupError("ambiguous_session") : file);
}

/** Resolve all requested ids in one traversal without trusting catalog path fields. */
export async function indexClaudeSessionFiles(
  ids: ReadonlySet<string>, dir: string,
): Promise<SessionFileIndex> {
  const index: SessionFileIndex = new Map();
  if (!ids.size) return index;
  let failure: Error | undefined;
  function noteFailure(error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      failure ??= error instanceof Error ? error : new Error("record_lookup_failed");
    }
  }
  function finish() {
    if (failure) for (const id of ids) if (!index.has(id)) index.set(id, failure);
    return index;
  }
  const invalidPath = (link: boolean) => Object.assign(new Error("unsafe_session_path"), {
    code: link ? "ELOOP" : "ENOTDIR",
  });
  let root: string;
  let projectDirs;
  try {
    const stat = await fsp.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw invalidPath(stat.isSymbolicLink());
    root = await fsp.realpath(dir);
    projectDirs = await fsp.readdir(root, { withFileTypes: true });
  } catch (error) {
    noteFailure(error);
    return finish();
  }
  for (const entry of projectDirs) {
    if (
      !LEGACY_PROJECT_BUCKET_RE.test(entry.name) ||
      entry.name === "." ||
      entry.name === ".."
    ) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      noteFailure(invalidPath(true));
      continue;
    }
    if (!entry.isDirectory()) continue;
    const bucket = path.join(root, entry.name);
    try {
      const bucketStat = await fsp.lstat(bucket);
      if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) throw invalidPath(bucketStat.isSymbolicLink());
      const canonicalBucket = await fsp.realpath(bucket);
      if (
        !legacyPathIsInside(root, canonicalBucket) ||
        path.dirname(canonicalBucket) !== root ||
        path.basename(canonicalBucket) !== entry.name
      ) {
        throw invalidPath(true);
      }

      const names = ids.size === 1 ? [`${ids.values().next().value}.jsonl`] : await fsp.readdir(canonicalBucket);
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -6);
        if (!ids.has(id) || !LEGACY_SESSION_ID_RE.test(id)) continue;
        try {
          const observed = path.join(canonicalBucket, name);
          const stat = await fsp.lstat(observed);
          if (stat.isSymbolicLink() || !stat.isFile()) throw invalidPath(stat.isSymbolicLink());
          const canonicalFile = await fsp.realpath(observed);
          if (legacyPathIsInside(root, canonicalFile) && legacyPathIsInside(canonicalBucket, canonicalFile) &&
              path.dirname(canonicalFile) === canonicalBucket) indexCandidate(index, id, canonicalFile);
          else throw invalidPath(true);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" && error instanceof Error) index.set(id, error);
        }
      }
    } catch (error) {
      noteFailure(error);
    }
  }
  return finish();
}

/** Locate a legacy session only when its strict ID has one safe disk candidate. */
export async function findSessionFile(sessionId: string, dir = projectsDir()): Promise<string | null> {
  if (!LEGACY_SESSION_ID_RE.test(sessionId)) return null;
  // Legacy viewers follow a configured root link only. Bucket and file checks stay strict.
  let root: string;
  try { root = await fsp.realpath(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const candidate = (await indexClaudeSessionFiles(new Set([sessionId]), root)).get(sessionId);
  if (candidate instanceof Error) throw candidate;
  return candidate ?? null;
}

/** Read one session's full transcript by sessionId (for on-demand viewer fetch). */
export async function readFullTranscript(
  sessionId: string,
  dir = projectsDir(),
): Promise<TranscriptEntry[] | null> {
  const file = await findSessionFile(sessionId, dir);
  if (!file) return null;
  const raw = await fsp.readFile(file, "utf8");
  return parseTranscript(raw.split("\n"));
}
